import { readdirSync, readFileSync, statSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import { AllowanceExhaustedError, ProviderRefusalError, type ReasoningEffort } from "../harnesses/code-scanning/openai";
import type { CliResult } from "./cli-process";
import { ClaudeProtocolInterruption } from "./cli-protocol";
import { ClaudeCodeClient, type SubscriptionReadiness, type SubscriptionTurn } from "./subscription";

/**
 * The client half of the host Claude gateway. When OpenHack runs somewhere without
 * its own Claude login (a microVM, a container), it can send each Claude Code turn
 * to a gateway on the host, which runs the host's Claude Code under the same
 * isolation as a local turn. While the gateway is configured it is the only provider.
 */
export const GATEWAY_URL_VARIABLE = "OPENHACK_CLAUDE_GATEWAY_URL";
export const GATEWAY_TOKEN_VARIABLE = "OPENHACK_CLAUDE_GATEWAY_TOKEN";
/** The proxy variables the client reads. Only plain-http gateway addresses are allowed, so the HTTPS ones play no part. */
export const GATEWAY_PROXY_VARIABLES = ["http_proxy", "HTTP_PROXY", "no_proxy", "NO_PROXY"] as const;
export const GATEWAY_TURN_PATH = "/v1/turn";
export const GATEWAY_STATUS_PATH = "/v1/status";
/** OpenAI-compatible Chat Completions on the same process, port and token, for the pentest engine. */
export const GATEWAY_CHAT_PATH = "/v1/chat/completions";
export const GATEWAY_EFFORTS = ["low", "medium", "high", "xhigh"] as const satisfies readonly ReasoningEffort[];
export const GATEWAY_DEFAULT_MODELS = ["sonnet", "opus", "haiku"] as const;
/**
 * Field limits in bytes. The system prompt and schema become command arguments, so each stays
 * under the 128 KiB a single argument may hold on Linux; the prompt goes to standard input.
 */
export const GATEWAY_LIMITS = {system: 120 * 1024, schema: 120 * 1024, prompt: 8 * 1024 * 1024, model: 100} as const;
/** JSON can write one byte as six (\u0001), so the body may be six times the fields' total, plus room for the field names. */
export const GATEWAY_BODY_LIMIT = 6 * (GATEWAY_LIMITS.system + GATEWAY_LIMITS.schema + GATEWAY_LIMITS.prompt + GATEWAY_LIMITS.model) + 4096;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

/** The only fields a client may send for a turn. The gateway builds the command itself. */
export const gatewayTurnSchema = z.object({
  // Characters never outnumber bytes, so these bounds only drop what is surely too large; the byte check follows.
  system: z.string().min(1).max(GATEWAY_LIMITS.system),
  schema: z.string().min(2).max(GATEWAY_LIMITS.schema),
  model: z.string().min(1).max(GATEWAY_LIMITS.model),
  effort: z.enum(GATEWAY_EFFORTS).optional(),
  prompt: z.string().min(1).max(GATEWAY_LIMITS.prompt),
}).strict();
export type GatewayTurn = z.infer<typeof gatewayTurnSchema>;

/** Why a turn with valid field types still cannot run, checked before anything is charged. */
export function gatewayTurnProblem(turn: GatewayTurn): {status: 400 | 413; message: string} | undefined {
  for (const field of ["system", "schema", "model", "prompt"] as const) {
    const bytes = Buffer.byteLength(turn[field]);
    if (bytes > GATEWAY_LIMITS[field]) return {status: 413, message: `The ${field} is larger than the gateway accepts (${bytes} bytes; the limit is ${GATEWAY_LIMITS[field]}).`};
  }
  for (const field of ["system", "schema", "model"] as const) if (turn[field].includes("\u0000")) return {status: 400, message: `The ${field} contains a NUL character, which a command argument cannot hold.`};
  return undefined;
}

/**
 * One line of the turn stream: a sanitized Claude Code event, a line that was not an event,
 * a heartbeat, the exit, the end of a turn the gateway stopped after an event it sent on,
 * or a reason the gateway itself stopped the turn.
 */
export const gatewayFrameSchema = z.discriminatedUnion("t", [
  z.object({t: z.literal("heartbeat")}),
  z.object({t: z.literal("event"), event: z.record(z.string(), z.unknown())}),
  z.object({t: z.literal("invalid")}),
  z.object({t: z.literal("stopped")}),
  z.object({t: z.literal("exit"), code: z.number().int(), unsupportedFlags: z.boolean()}),
  z.object({t: z.literal("error"), message: z.string().max(500)}),
]);
export type GatewayFrame = z.infer<typeof gatewayFrameSchema>;
/** The line handed to the event check for an output line that was not an event; it fails there as the original would. */
const NOT_AN_EVENT = "<not an event>";

export const gatewayStatusSchema = z.object({ready: z.boolean(), message: z.string().max(500), models: z.array(z.string().max(GATEWAY_LIMITS.model)).max(50), remaining: z.number().int().min(0)}).strict();
export type GatewayStatus = z.infer<typeof gatewayStatusSchema>;
/** The code a refusal carries when the gateway's allowance for this run is spent. */
export const TURNS_EXHAUSTED = "turns_exhausted";

/** A model family entry ("sonnet") allows the alias itself and its dated IDs ("claude-sonnet-4-6"). */
export function gatewayModelAllowed(model: string, families: readonly string[]): boolean {
  return families.some(family => model === family || (model.startsWith(`claude-${family}-`) && /^claude-[a-z]+-[0-9][a-z0-9.-]{0,60}$/.test(model)));
}

export class GatewayConfigError extends Error {
  constructor(message: string) { super(message); this.name = "GatewayConfigError"; }
}
export interface GatewayConfig { url: URL; token: string }

export interface DotenvEntry { file: string; key: string }
const DOTENV_KEYS = new Set<string>([GATEWAY_URL_VARIABLE, GATEWAY_TOKEN_VARIABLE, ...GATEWAY_PROXY_VARIABLES]);
const DOTENV_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Gateway and proxy names set in the .env files of a folder. Bun loads .env files from the
 * folder a process starts in, so a scanned project could otherwise choose where source goes.
 * Every .env variant is read, whatever NODE_ENV says; a file too large to read counts as a match.
 */
export function scanDotenv(folder: string): DotenvEntry[] {
  let names: string[];
  try { names = readdirSync(folder); } catch { return []; }
  const found: DotenvEntry[] = [];
  for (const name of names.filter(entry => entry === ".env" || entry.startsWith(".env.")).sort()) {
    const file = join(folder, name);
    let text: string;
    try {
      const info = statSync(file);
      if (!info.isFile()) continue;
      if (info.size > DOTENV_MAX_BYTES) { found.push({file, key: GATEWAY_URL_VARIABLE}); continue; }
      text = readFileSync(file, "utf8");
    } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]/)?.[1];
      if (key && DOTENV_KEYS.has(key) && !found.some(entry => entry.file === file && entry.key === key)) found.push({file, key});
    }
  }
  return found;
}
/** Taken once, when OpenHack starts, from the folder Bun loaded .env files from. */
const startupDotenv = scanDotenv(process.cwd());

/** Gateway mode starts as soon as either variable is set, so a half-finished setup fails instead of using another provider. */
export function gatewayMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GATEWAY_URL_VARIABLE] !== undefined || env[GATEWAY_TOKEN_VARIABLE] !== undefined;
}

/** Loopback names, and the name a container or microVM uses for its host. */
function allowedHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "host.docker.internal" || hostname === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/** Validates the gateway variables. Throws GatewayConfigError; the token never appears in a message. */
export function gatewayConfig(env: NodeJS.ProcessEnv = process.env, dotenv: readonly DotenvEntry[] = startupDotenv): GatewayConfig {
  const conflict = dotenv[0];
  if (conflict) throw new GatewayConfigError(`${conflict.key} is set in ${conflict.file}. Bun loads .env files from the folder OpenHack starts in, so OpenHack cannot tell whether the host Claude gateway or proxy settings came from you. Start OpenHack from a folder whose .env files do not set gateway or proxy variables.`);
  const raw = env[GATEWAY_URL_VARIABLE]?.trim(), token = env[GATEWAY_TOKEN_VARIABLE]?.trim();
  if (!raw) throw new GatewayConfigError(`${GATEWAY_URL_VARIABLE} is not set. Set it to the host Claude gateway's address, or unset ${GATEWAY_TOKEN_VARIABLE} to use other providers.`);
  let url: URL;
  try { url = new URL(raw); } catch { throw new GatewayConfigError(`${GATEWAY_URL_VARIABLE} is not a valid URL.`); }
  if (url.protocol !== "http:") throw new GatewayConfigError(`${GATEWAY_URL_VARIABLE} must start with http://.`);
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) throw new GatewayConfigError(`${GATEWAY_URL_VARIABLE} must be a bare address such as http://host.docker.internal:7869, with no path, query or credentials.`);
  if (!allowedHost(url.hostname)) throw new GatewayConfigError(`${GATEWAY_URL_VARIABLE} must point at this machine (localhost, 127.0.0.1 or [::1]) or at host.docker.internal.`);
  if (!token) throw new GatewayConfigError(`${GATEWAY_TOKEN_VARIABLE} is not set. Copy the token from the gateway's token file on the host.`);
  if (!TOKEN_PATTERN.test(token)) throw new GatewayConfigError(`${GATEWAY_TOKEN_VARIABLE} is not a valid gateway token.`);
  return {url, token};
}

/** What a dashboard runs with: "off", the gateway's address, or "invalid". Compared before an existing dashboard is reused. */
export function gatewaySetting(env: NodeJS.ProcessEnv = process.env): string {
  if (!gatewayMode(env)) return "off";
  try { return gatewayConfig(env).url.origin; } catch { return "invalid"; }
}

/** The message every other provider gets while the gateway is configured. */
export function gatewayOnlyMessage(what = "This provider"): string {
  return `${what} is turned off: OpenHack is set to use only Claude Code through the host Claude gateway (${GATEWAY_URL_VARIABLE}). Choose Claude Code, or unset the gateway variables.`;
}

/**
 * The HTTP proxy for the gateway address. The lower-case variable wins when both are set, even
 * when empty. NO_PROXY entries match the host or a parent domain; a port in an entry is ignored.
 * OpenHack's own transport follows this decision exactly.
 */
export function gatewayProxy(url: URL, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const proxy = env.http_proxy !== undefined ? env.http_proxy : env.HTTP_PROXY;
  if (!proxy?.trim()) return undefined;
  const bare = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, "");
  const host = bare(url.hostname);
  const bypass = (env.no_proxy !== undefined ? env.no_proxy : env.NO_PROXY ?? "").split(",").map(entry => bare(entry.trim().replace(/^(\[[^\]]*\]|[^:]*)(:\d+)?$/, "$1"))).filter(Boolean);
  if (bypass.some(entry => entry === "*" || entry === host || (entry.startsWith(".") ? host.endsWith(entry) : host.endsWith(`.${entry}`)))) return undefined;
  return proxy.trim();
}

export interface GatewayHttpRequest { method: "GET" | "POST"; headers: Record<string, string>; body?: string; signal: AbortSignal; proxy?: URL }
export type GatewayTransport = (url: URL, init: GatewayHttpRequest) => Promise<Response>;

/**
 * Plain HTTP through node:http, which never reads proxy variables itself: the request goes
 * direct, or to init.proxy as an absolute-form request, exactly as gatewayProxy decided.
 * Each request uses its own connection, so closing it reaches the gateway at once.
 */
export const nodeTransport: GatewayTransport = (url, init) => new Promise((resolve, reject) => {
  init.signal.throwIfAborted();
  const via = init.proxy;
  const headers: Record<string, string> = {...init.headers, host: url.host};
  if (init.body !== undefined) headers["content-length"] = String(Buffer.byteLength(init.body));
  if (via && (via.username || via.password)) headers["proxy-authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(via.username)}:${decodeURIComponent(via.password)}`).toString("base64")}`;
  const target = via ?? url;
  const outgoing = httpRequest({host: target.hostname.replace(/^\[|\]$/g, ""), port: Number(target.port || 80), method: init.method, path: via ? url.href : `${url.pathname}${url.search}`, headers, agent: false});
  let incoming: IncomingMessage | undefined;
  const abort = () => { outgoing.destroy(); incoming?.destroy(); };
  init.signal.addEventListener("abort", abort, {once: true});
  outgoing.on("error", error => { init.signal.removeEventListener("abort", abort); reject(error); });
  outgoing.on("response", response => {
    incoming = response;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        response.on("data", (chunk: Buffer) => { try { controller.enqueue(new Uint8Array(chunk)); } catch { /* Cancelled. */ } });
        response.on("end", () => { init.signal.removeEventListener("abort", abort); try { controller.close(); } catch { /* Cancelled. */ } });
        response.on("close", () => { if (!response.complete) try { controller.error(new Error("The connection closed.")); } catch { /* Already closed. */ } });
      },
      cancel() { abort(); },
    });
    const status = response.statusCode && response.statusCode >= 200 && response.statusCode <= 599 ? response.statusCode : 502;
    resolve(new Response(body, {status, headers: {"content-type": String(response.headers["content-type"] ?? ""), ...(response.headers[GATEWAY_HEADER] ? {[GATEWAY_HEADER]: String(response.headers[GATEWAY_HEADER])} : {})}}));
  });
  outgoing.end(init.body);
});

function proxyFor(url: URL): URL | undefined {
  const raw = gatewayProxy(url);
  if (!raw) return undefined;
  let proxy: URL;
  try { proxy = new URL(raw); } catch { throw new GatewayConfigError("HTTP_PROXY is not a valid URL."); }
  if (proxy.protocol !== "http:") throw new GatewayConfigError("HTTP_PROXY must start with http:// to reach the host Claude gateway.");
  return proxy;
}

/** Printable text only, bounded; gateway messages are shown to the user. */
function plain(text: string, limit = 300): string {
  return text.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

/** Set on every answer the gateway itself gives; a proxy's own error page lacks it. */
const GATEWAY_HEADER = "x-openhack-gateway";
/** Every refusal from the gateway is final for its request; one for a spent allowance says so by type. */
async function failure(response: Response, config: GatewayConfig): Promise<Error> {
  // A proxy answers 502, 503 or 504 when it cannot reach the gateway: say so, not the status.
  if ([502, 503, 504].includes(response.status) && !response.headers.get(GATEWAY_HEADER)) { await response.body?.cancel().catch(() => {}); return unreachable(config); }
  if (response.status === 401) { await response.body?.cancel().catch(() => {}); return new ProviderRefusalError(`The host Claude gateway refused the token. Check ${GATEWAY_TOKEN_VARIABLE}.`); }
  const text = await response.text().catch(() => "");
  let message: string | undefined, code: string | undefined;
  try {
    const body = z.object({error: z.string(), code: z.string().optional()}).safeParse(JSON.parse(text.slice(0, 4096)));
    if (body.success) { message = plain(body.data.error); code = body.data.code; }
  } catch { /* Not a gateway answer. */ }
  if (message && code === TURNS_EXHAUSTED) return new AllowanceExhaustedError(`Host Claude gateway: ${message}`);
  return new ProviderRefusalError(message ? `Host Claude gateway: ${message}` : `The host Claude gateway answered with HTTP ${response.status}.`);
}

function unreachable(config: GatewayConfig): Error {
  return new Error(`OpenHack could not reach the host Claude gateway at ${config.url.origin}. Check that it is running on the host and that this machine can reach it.`);
}

const authorization = (config: GatewayConfig) => ({authorization: `Bearer ${config.token}`});

/** Readiness and allowed models, as the gateway reports them. The gateway alone decides login readiness. */
export async function gatewayStatus(config: GatewayConfig, options: {transport?: GatewayTransport; signal?: AbortSignal} = {}): Promise<GatewayStatus> {
  const transport = options.transport ?? nodeTransport;
  const signal = AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(30_000)]);
  let response: Response;
  try { response = await transport(new URL(GATEWAY_STATUS_PATH, config.url), {method: "GET", headers: authorization(config), signal, proxy: proxyFor(config.url)}); }
  catch (error) { if (error instanceof GatewayConfigError) throw error; options.signal?.throwIfAborted(); throw unreachable(config); }
  if (!response.ok) throw await failure(response, config);
  const parsed = gatewayStatusSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new Error("The host Claude gateway sent a status OpenHack could not read.");
  return {...parsed.data, message: plain(parsed.data.message), models: parsed.data.models.map(model => plain(model, 100))};
}

export interface GatewayTurnOptions {
  transport?: GatewayTransport;
  signal: AbortSignal;
  onStdoutLine: (line: string) => void;
  /** Longest wait for any line, heartbeats included, before the gateway counts as gone. */
  idleMs?: number;
}
const MAX_STREAM_BYTES = 12 * 1024 * 1024;
/** After its own check stopped a turn, how long the client waits for the gateway's last lines. */
const DRAIN_MS = 5_000;

/**
 * Sends one turn and replays the gateway's events to onStdoutLine, as runCli does with the
 * local process. The gateway stops the host process on the same events the local check
 * stops on, then sends the lines that process had already written and ends the stream; the
 * client checks every one of them, so a later conflict invalidates a source request just as
 * it does locally. The first error is kept and raised once the stream ends. The result has
 * no stderr text, only a marker for unsupported flags.
 */
export async function runGatewayTurn(config: GatewayConfig, turn: GatewayTurn, options: GatewayTurnOptions): Promise<CliResult> {
  options.signal.throwIfAborted();
  const transport = options.transport ?? nodeTransport;
  const controller = new AbortController();
  const relay = () => controller.abort(options.signal.reason);
  options.signal.addEventListener("abort", relay, {once: true});
  let idle: ReturnType<typeof setTimeout> | undefined, drain: ReturnType<typeof setTimeout> | undefined, stalled = false;
  const touch = () => { clearTimeout(idle); idle = setTimeout(() => { stalled = true; controller.abort(); }, options.idleMs ?? 60_000); };
  let reader: ReadableStreamDefaultReader<string> | undefined;
  try {
    touch();
    let response: Response;
    try {
      response = await transport(new URL(GATEWAY_TURN_PATH, config.url), {method: "POST", headers: {...authorization(config), "content-type": "application/json", accept: "text/event-stream"}, body: JSON.stringify(turn), signal: controller.signal, proxy: proxyFor(config.url)});
    } catch (error) {
      if (error instanceof GatewayConfigError) throw error;
      options.signal.throwIfAborted();
      throw stalled ? new Error("The host Claude gateway stopped responding.") : unreachable(config);
    }
    if (!response.ok) throw await failure(response, config);
    if (!response.body || !/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) throw new Error("The host Claude gateway sent no turn stream.");
    reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "", stdout = "", bytes = 0, stop: Error | undefined, exit: {code: number; unsupportedFlags: boolean} | undefined;
    const fail = (error: Error) => {
      // A later failure, including one the gateway reports, means the earlier source request cannot be trusted.
      if (stop instanceof ClaudeProtocolInterruption && error !== stop) stop.invalidate();
      stop ??= error;
      drain ??= setTimeout(() => controller.abort(), DRAIN_MS);
    };
    const check = (line: string) => {
      stdout += `${line}\n`;
      try { options.onStdoutLine(line); } catch (error) { fail(error instanceof Error ? error : new Error("Claude Code emitted an invalid event.")); }
    };
    const receive = (line: string) => {
      if (!line.trim() || exit) return;
      let frame: GatewayFrame;
      try { frame = gatewayFrameSchema.parse(JSON.parse(line)); }
      catch { fail(new ProviderRefusalError("The host Claude gateway sent an invalid message.")); return; }
      if (frame.t === "heartbeat") return;
      if (frame.t === "event") check(JSON.stringify(frame.event));
      else if (frame.t === "invalid") check(NOT_AN_EVENT);
      else if (frame.t === "error") fail(new ProviderRefusalError(`Host Claude gateway: ${plain(frame.message)}`));
      else if (frame.t === "stopped") { if (!stop) fail(new ProviderRefusalError("The host Claude gateway stopped the turn.")); }
      else if (!stop) exit = frame;
    };
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try { chunk = await reader.read(); }
      catch {
        if (stop) break;
        options.signal.throwIfAborted();
        throw stalled ? new Error("The host Claude gateway stopped responding.") : new Error("The connection to the host Claude gateway was lost during the turn.");
      }
      if (chunk.done) break;
      touch();
      bytes += chunk.value.length;
      if (bytes > MAX_STREAM_BYTES) { fail(new ProviderRefusalError("The host Claude gateway sent more output than OpenHack accepts.")); break; }
      buffer += chunk.value.replace(/\r\n?/g, "\n");
      // Server-sent events end at a blank line; each carries one frame in its data lines. Comments and other fields are skipped.
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const data = buffer.slice(0, end).split("\n").filter(field => field.startsWith("data:")).map(field => field.slice(field.startsWith("data: ") ? 6 : 5));
        buffer = buffer.slice(end + 2);
        if (data.length) receive(data.join("\n"));
      }
      if (exit) break;
    }
    if (stop) throw stop;
    options.signal.throwIfAborted();
    if (!exit) throw new Error("The connection to the host Claude gateway closed before the turn finished.");
    return {stdout, stderr: exit.unsupportedFlags ? "unrecognized option" : "", exitCode: exit.code};
  } finally {
    clearTimeout(idle); clearTimeout(drain);
    options.signal.removeEventListener("abort", relay);
    // Closing the connection is what tells the gateway to stop the host process.
    controller.abort();
    await reader?.cancel().catch(() => {});
  }
}

/** Claude Code through the host gateway: the same prompts, envelope and checks as a local turn. */
export class ClaudeGatewayClient extends ClaudeCodeClient {
  constructor(private gateway: GatewayConfig, model: string, reasoning?: ReasoningEffort, private transport?: GatewayTransport) {
    super(model, reasoning);
  }
  protected override async probe(signal: AbortSignal): Promise<SubscriptionReadiness> {
    const status = await gatewayStatus(this.gateway, {transport: this.transport, signal});
    return {installed: true, authenticated: status.ready, subscription: status.ready, ready: status.ready, ...(status.ready ? {authentication: "claude-subscription" as const} : {}), message: status.message};
  }
  protected override execute(turn: SubscriptionTurn): Promise<CliResult> {
    return runGatewayTurn(this.gateway, {system: turn.instructions, schema: turn.schema, model: this.model, ...(this.reasoning ? {effort: this.reasoning as GatewayTurn["effort"]} : {}), prompt: turn.prompt}, {transport: this.transport, signal: turn.signal, onStdoutLine: turn.onStdoutLine});
  }
}
