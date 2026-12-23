import { z } from "zod";
import type { ReasoningEffort } from "../harnesses/code-scanning/openai";
import type { CliResult } from "./cli-process";
import { ClaudeCodeClient, type SubscriptionReadiness, type SubscriptionTurn } from "./subscription";

/**
 * The client half of the host Claude gateway. When OpenHack runs somewhere without
 * its own Claude login (a microVM, a container), it can send each Claude Code turn
 * to a gateway on the host, which runs the host's Claude Code under the same
 * isolation as a local turn. While the gateway is configured it is the only provider.
 */
export const GATEWAY_URL_VARIABLE = "OPENHACK_CLAUDE_GATEWAY_URL";
export const GATEWAY_TOKEN_VARIABLE = "OPENHACK_CLAUDE_GATEWAY_TOKEN";
export const GATEWAY_TURN_PATH = "/v1/turn";
export const GATEWAY_STATUS_PATH = "/v1/status";
export const GATEWAY_EFFORTS = ["low", "medium", "high", "xhigh"] as const satisfies readonly ReasoningEffort[];
export const GATEWAY_DEFAULT_MODELS = ["sonnet", "opus", "haiku"] as const;
export const GATEWAY_LIMITS = {system: 256 * 1024, schema: 512 * 1024, prompt: 8 * 1024 * 1024, body: 9 * 1024 * 1024, model: 100} as const;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

/** The only fields a client may send for a turn. The gateway builds the command itself. */
export const gatewayTurnSchema = z.object({
  system: z.string().min(1).max(GATEWAY_LIMITS.system),
  schema: z.string().min(2).max(GATEWAY_LIMITS.schema),
  model: z.string().min(1).max(GATEWAY_LIMITS.model),
  effort: z.enum(GATEWAY_EFFORTS).optional(),
  prompt: z.string().min(1).max(GATEWAY_LIMITS.prompt),
}).strict();
export type GatewayTurn = z.infer<typeof gatewayTurnSchema>;

/** One line of the turn stream: a sanitized Claude Code event, a heartbeat, the exit, or a stop reason. */
export const gatewayFrameSchema = z.discriminatedUnion("t", [
  z.object({t: z.literal("heartbeat")}),
  z.object({t: z.literal("event"), event: z.record(z.string(), z.unknown())}),
  z.object({t: z.literal("exit"), code: z.number().int(), unsupportedFlags: z.boolean()}),
  z.object({t: z.literal("error"), message: z.string().max(500)}),
]);
export type GatewayFrame = z.infer<typeof gatewayFrameSchema>;

export const gatewayStatusSchema = z.object({ready: z.boolean(), message: z.string().max(500), models: z.array(z.string().max(GATEWAY_LIMITS.model)).max(50), remaining: z.number().int().min(0)}).strict();
export type GatewayStatus = z.infer<typeof gatewayStatusSchema>;

/** A model family entry ("sonnet") allows the alias itself and its dated IDs ("claude-sonnet-4-6"). */
export function gatewayModelAllowed(model: string, families: readonly string[]): boolean {
  return families.some(family => model === family || (model.startsWith(`claude-${family}-`) && /^claude-[a-z]+-[0-9][a-z0-9.-]{0,60}$/.test(model)));
}

export class GatewayConfigError extends Error {
  constructor(message: string) { super(message); this.name = "GatewayConfigError"; }
}
export interface GatewayConfig { url: URL; token: string }

/** Gateway mode starts as soon as either variable is set, so a half-finished setup fails instead of using another provider. */
export function gatewayMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GATEWAY_URL_VARIABLE] !== undefined || env[GATEWAY_TOKEN_VARIABLE] !== undefined;
}

/** Validates the gateway variables. Throws GatewayConfigError; the token never appears in a message. */
export function gatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const raw = env[GATEWAY_URL_VARIABLE]?.trim(), token = env[GATEWAY_TOKEN_VARIABLE]?.trim();
  if (!raw) throw new GatewayConfigError(`${GATEWAY_URL_VARIABLE} is not set. Set it to the host Claude gateway's address, or unset ${GATEWAY_TOKEN_VARIABLE} to use other providers.`);
  let url: URL;
  try { url = new URL(raw); } catch { throw new GatewayConfigError(`${GATEWAY_URL_VARIABLE} is not a valid URL.`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new GatewayConfigError(`${GATEWAY_URL_VARIABLE} must start with http:// or https://.`);
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) throw new GatewayConfigError(`${GATEWAY_URL_VARIABLE} must be a bare address such as http://host.docker.internal:7869, with no path, query or credentials.`);
  if (!token) throw new GatewayConfigError(`${GATEWAY_TOKEN_VARIABLE} is not set. Copy the token from the gateway's token file on the host.`);
  if (!TOKEN_PATTERN.test(token)) throw new GatewayConfigError(`${GATEWAY_TOKEN_VARIABLE} is not a valid gateway token.`);
  return {url, token};
}

/** The message every other provider gets while the gateway is configured. */
export function gatewayOnlyMessage(what = "This provider"): string {
  return `${what} is turned off: OpenHack is set to use only Claude Code through the host Claude gateway (${GATEWAY_URL_VARIABLE}). Choose Claude Code, or unset the gateway variables.`;
}

export type GatewayRequest = (url: string, init: RequestInit & {proxy?: string}) => Promise<Response>;

/** The HTTP proxy for the gateway address, from the usual variables. NO_PROXY entries are honoured. */
export function gatewayProxy(url: URL, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const proxy = url.protocol === "https:" ? env.https_proxy ?? env.HTTPS_PROXY : env.http_proxy ?? env.HTTP_PROXY;
  if (!proxy?.trim()) return undefined;
  const host = url.hostname.toLowerCase();
  const bypass = (env.no_proxy ?? env.NO_PROXY ?? "").split(",").map(entry => entry.trim().toLowerCase().replace(/:\d+$/, "")).filter(Boolean);
  if (bypass.some(entry => entry === "*" || entry === host || (entry.startsWith(".") ? host.endsWith(entry) : host.endsWith(`.${entry}`)))) return undefined;
  return proxy.trim();
}

function requestInit(config: GatewayConfig, init: RequestInit): RequestInit & {proxy?: string} {
  const proxy = gatewayProxy(config.url);
  return {...init, redirect: "error", headers: {...init.headers as Record<string, string>, authorization: `Bearer ${config.token}`}, ...(proxy ? {proxy} : {})};
}

/** Printable text only, bounded; gateway messages are shown to the user. */
function plain(text: string, limit = 300): string {
  return text.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

async function failure(response: Response): Promise<Error> {
  if (response.status === 401) { await response.body?.cancel().catch(() => {}); return new Error(`The host Claude gateway refused the token. Check ${GATEWAY_TOKEN_VARIABLE}.`); }
  const text = await response.text().catch(() => "");
  let message: string | undefined;
  try { const body = z.object({error: z.string()}).safeParse(JSON.parse(text.slice(0, 4096))); if (body.success) message = plain(body.data.error); } catch { /* Not a gateway answer. */ }
  return new Error(message ? `Host Claude gateway: ${message}` : `The host Claude gateway answered with HTTP ${response.status}.`);
}

function unreachable(config: GatewayConfig): Error {
  return new Error(`OpenHack could not reach the host Claude gateway at ${config.url.origin}. Check that it is running on the host and that this machine can reach it.`);
}

/** Readiness and allowed models, as the gateway reports them. The gateway alone decides login readiness. */
export async function gatewayStatus(config: GatewayConfig, options: {request?: GatewayRequest; signal?: AbortSignal} = {}): Promise<GatewayStatus> {
  const request = options.request ?? fetch;
  const signal = AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(30_000)]);
  let response: Response;
  try { response = await request(new URL(GATEWAY_STATUS_PATH, config.url).href, requestInit(config, {method: "GET", signal})); }
  catch { signal.throwIfAborted(); throw unreachable(config); }
  if (!response.ok) throw await failure(response);
  const parsed = gatewayStatusSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new Error("The host Claude gateway sent a status OpenHack could not read.");
  return {...parsed.data, message: plain(parsed.data.message)};
}

export interface GatewayTurnOptions {
  request?: GatewayRequest;
  signal: AbortSignal;
  onStdoutLine: (line: string) => void;
  /** Longest wait for any line, heartbeats included, before the gateway counts as gone. */
  idleMs?: number;
}
const MAX_STREAM_BYTES = 12 * 1024 * 1024;

/**
 * Sends one turn and replays the gateway's events to onStdoutLine, as runCli does with
 * the local process. The first error onStdoutLine raises is kept; lines already received
 * are still checked, then the connection is closed, which makes the gateway stop the
 * host process. The result has no stderr text, only a marker for unsupported flags.
 */
export async function runGatewayTurn(config: GatewayConfig, turn: GatewayTurn, options: GatewayTurnOptions): Promise<CliResult> {
  options.signal.throwIfAborted();
  const request = options.request ?? fetch;
  const controller = new AbortController();
  const relay = () => controller.abort(options.signal.reason);
  options.signal.addEventListener("abort", relay, {once: true});
  let idle: ReturnType<typeof setTimeout> | undefined, stalled = false;
  const touch = () => { clearTimeout(idle); idle = setTimeout(() => { stalled = true; controller.abort(); }, options.idleMs ?? 60_000); };
  let reader: ReadableStreamDefaultReader<string> | undefined;
  try {
    touch();
    let response: Response;
    try {
      response = await request(new URL(GATEWAY_TURN_PATH, config.url).href, requestInit(config, {method: "POST", headers: {"content-type": "application/json", accept: "application/x-ndjson"}, body: JSON.stringify(turn), signal: controller.signal}));
    } catch {
      options.signal.throwIfAborted();
      throw stalled ? new Error("The host Claude gateway stopped responding.") : unreachable(config);
    }
    if (!response.ok) throw await failure(response);
    if (!response.body) throw new Error("The host Claude gateway sent no turn stream.");
    reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "", stdout = "", bytes = 0, stop: Error | undefined, exit: {code: number; unsupportedFlags: boolean} | undefined;
    const receive = (line: string) => {
      if (!line.trim() || exit) return;
      let frame: GatewayFrame;
      try { frame = gatewayFrameSchema.parse(JSON.parse(line)); }
      catch { stop ??= new Error("The host Claude gateway sent an invalid message."); return; }
      if (frame.t === "heartbeat") return;
      if (frame.t === "exit") { if (!stop) exit = frame; return; }
      if (frame.t === "error") { stop ??= new Error(`Host Claude gateway: ${plain(frame.message)}`); return; }
      const text = JSON.stringify(frame.event);
      stdout += `${text}\n`;
      try { options.onStdoutLine(text); }
      catch (error) { stop ??= error instanceof Error ? error : new Error("Claude Code emitted an invalid event."); }
    };
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try { chunk = await reader.read(); }
      catch {
        options.signal.throwIfAborted();
        throw stalled ? new Error("The host Claude gateway stopped responding.") : new Error("The connection to the host Claude gateway was lost during the turn.");
      }
      if (chunk.done) break;
      touch();
      bytes += chunk.value.length;
      if (bytes > MAX_STREAM_BYTES) { stop ??= new Error("The host Claude gateway sent more output than OpenHack accepts."); break; }
      buffer += chunk.value;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) { receive(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
      if (stop || exit) break;
    }
    if (!stop && !exit && buffer.trim()) receive(buffer);
    if (stop) throw stop;
    options.signal.throwIfAborted();
    if (!exit) throw new Error("The connection to the host Claude gateway closed before the turn finished.");
    return {stdout, stderr: exit.unsupportedFlags ? "unrecognized option" : "", exitCode: exit.code};
  } finally {
    clearTimeout(idle);
    options.signal.removeEventListener("abort", relay);
    // Closing the connection is what tells the gateway to stop the host process.
    controller.abort();
    await reader?.cancel().catch(() => {});
  }
}

/** Claude Code through the host gateway: the same prompts, envelope and checks as a local turn. */
export class ClaudeGatewayClient extends ClaudeCodeClient {
  constructor(private gateway: GatewayConfig, model: string, reasoning?: ReasoningEffort, private request?: GatewayRequest) {
    super(model, reasoning);
  }
  protected override async probe(signal: AbortSignal): Promise<SubscriptionReadiness> {
    const status = await gatewayStatus(this.gateway, {request: this.request, signal});
    return {installed: true, authenticated: status.ready, subscription: status.ready, ready: status.ready, ...(status.ready ? {authentication: "claude-subscription" as const} : {}), message: status.message};
  }
  protected override execute(turn: SubscriptionTurn): Promise<CliResult> {
    return runGatewayTurn(this.gateway, {system: turn.instructions, schema: turn.schema, model: this.model, ...(this.reasoning ? {effort: this.reasoning as GatewayTurn["effort"]} : {}), prompt: turn.prompt}, {request: this.request, signal: turn.signal, onStdoutLine: turn.onStdoutLine});
  }
}
