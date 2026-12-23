import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { privateDirectory } from "../core/files";
import { runCli, subscriptionEnvironment, type CliRunner } from "./cli-process";
import { GATEWAY_DEFAULT_MODELS, GATEWAY_LIMITS, GATEWAY_STATUS_PATH, GATEWAY_TURN_PATH, gatewayModelAllowed, gatewayTurnSchema, type GatewayFrame, type GatewayStatus, type GatewayTurn } from "./claude-gateway";
import { claudeAuthStatusArgs, claudeTurnArgs } from "./subscription";

/**
 * The host half of the Claude gateway. It listens on 127.0.0.1 only, needs a bearer
 * token, takes typed turn fields, and runs the host's Claude Code with the same
 * isolation flags as a local turn. Clients never choose flags, paths or environment.
 * It is meant for one person using their own Claude login from their own sandbox.
 */
export interface GatewayOptions {
  token: string;
  port?: number;
  models?: readonly string[];
  /** Turns allowed for the life of this gateway process. */
  maxRequests?: number;
  /** Turns run at once; later ones wait in order. */
  concurrency?: number;
  /** Longest a single Claude Code turn may run. */
  timeoutMs?: number;
  heartbeatMs?: number;
  runner?: CliRunner;
  log?: (line: string) => void;
}
export interface GatewayServer { port: number; url: string; stop(): Promise<void>; remaining(): number }

export const GATEWAY_DEFAULTS = {port: 7869, maxRequests: 100, concurrency: 4, timeoutMs: 300_000, heartbeatMs: 5_000} as const;

/** Reasons the gateway itself stopped a turn. Only these messages, and fixed ones, reach the client. */
class GatewayStop extends Error {}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
const word = (value: unknown): string | undefined => typeof value === "string" ? (/^[a-z_]{1,64}$/.test(value) ? value : "other") : undefined;
const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/**
 * Keeps only the fields cli-protocol.ts reads. Session IDs, working directories,
 * model names, account details, text and tool results stay on the host.
 */
export function sanitizeClaudeEvent(event: Json): Json {
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "system") {
    const subtype = word(event.subtype);
    if (subtype === "init") return {type, subtype, tools: Array.isArray(event.tools) ? event.tools.filter(tool => tool === "StructuredOutput") : [], mcp_servers: []};
    return {type, ...(subtype ? {subtype} : {})};
  }
  if (type === "assistant" || type === "user") {
    const content = record(event.message)?.content;
    return {type, message: {content: Array.isArray(content) ? content.map(value => {
      const item = record(value);
      if (item?.type === "tool_use") return {type: "tool_use", id: typeof item.id === "string" ? item.id.slice(0, 200) : null, name: typeof item.name === "string" ? item.name.slice(0, 200) : null, input: item.input};
      return {type: word(item?.type) ?? "other"};
    }) : []}};
  }
  if (type === "result") {
    const usage = record(event.usage);
    return {
      type, subtype: word(event.subtype) ?? "other", is_error: event.is_error === true,
      ...(event.structured_output !== undefined ? {structured_output: event.structured_output} : {}),
      ...(typeof event.result === "string" ? {result: event.result} : {}),
      usage: {input_tokens: count(usage?.input_tokens), output_tokens: count(usage?.output_tokens), cache_creation_input_tokens: count(usage?.cache_creation_input_tokens), cache_read_input_tokens: count(usage?.cache_read_input_tokens)},
      permission_denials: Array.isArray(event.permission_denials) ? event.permission_denials.map(() => ({})) : [],
    };
  }
  if (type === "rate_limit_event") return {type};
  // The client refuses event types it does not know, which stops the turn.
  return {type: "unsupported"};
}

/**
 * Checks each Claude Code event before anything is sent on. Stops the turn when the
 * process reports a tool other than StructuredOutput, any MCP server, a hook, or output
 * before it has confirmed that configuration.
 */
export function createGatewayMonitor(emit: (event: Json) => void): (line: string) => void {
  let confirmed = false;
  return line => {
    if (!line.trim()) return;
    let event: Json | undefined;
    try { event = record(JSON.parse(line)); } catch { event = undefined; }
    if (!event) throw new GatewayStop("Claude Code returned output that is not an event; the turn was stopped.");
    if (event.type === "system" && typeof event.subtype === "string" && event.subtype.includes("hook")) throw new GatewayStop("Claude Code ran a hook; the turn was stopped.");
    if (event.type === "system" && event.subtype === "init") {
      const tools = event.tools, servers = event.mcp_servers;
      if (!Array.isArray(tools) || tools.some(tool => tool !== "StructuredOutput")) throw new GatewayStop("Claude Code exposed a tool other than StructuredOutput; the turn was stopped.");
      if (!Array.isArray(servers) || servers.length) throw new GatewayStop("Claude Code exposed an MCP server; the turn was stopped.");
      confirmed = true;
    } else if ((event.type === "assistant" || event.type === "result") && !confirmed) {
      throw new GatewayStop("Claude Code did not confirm its isolated tool configuration; the turn was stopped.");
    }
    emit(sanitizeClaudeEvent(event));
  };
}

/** Runs at most `limit` tasks at once, in arrival order. */
function slots(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return {
    async acquire(signal: AbortSignal): Promise<void> {
      if (active < limit) { active++; return; }
      await new Promise<void>((resolve, reject) => {
        const ready = () => { signal.removeEventListener("abort", cancel); active++; resolve(); };
        const cancel = () => { const index = waiting.indexOf(ready); if (index >= 0) waiting.splice(index, 1); reject(new GatewayStop("cancelled")); };
        waiting.push(ready);
        signal.addEventListener("abort", cancel, {once: true});
      });
    },
    release(): void { active--; waiting.shift()?.(); },
  };
}

const digest = (value: string) => createHash("sha256").update(value).digest();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json", "cache-control": "no-store"}});
const refuse = (status: number, error: string) => json(status, {error});
const loginSchema = z.object({loggedIn: z.boolean().optional(), authMethod: z.string().optional(), apiProvider: z.string().optional()});
const unsupportedFlags = /unexpected argument|unrecognized option|unknown (?:option|feature)|invalid value.*(?:flag|argument)/i;
/** runCli's own failure messages carry no paths or output; anything else is replaced. */
const forwardable = new Set(["Subscription CLI request timed out.", "Subscription CLI output exceeded its limit.", "claude could not start. Install the official CLI and make it available on PATH."]);

async function readBody(request: Request): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > GATEWAY_LIMITS.body) return undefined;
  if (!request.body) return "";
  const reader = request.body.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > GATEWAY_LIMITS.body) { await reader.cancel().catch(() => {}); return undefined; }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

export function startClaudeGateway(options: GatewayOptions): GatewayServer {
  const models = [...(options.models ?? GATEWAY_DEFAULT_MODELS)];
  if (!models.length || models.some(model => !/^[a-z][a-z0-9-]{0,30}$/.test(model))) throw new Error("Each allowed model must be a short lowercase name such as sonnet.");
  const maxRequests = options.maxRequests ?? GATEWAY_DEFAULTS.maxRequests, concurrency = options.concurrency ?? GATEWAY_DEFAULTS.concurrency;
  const timeoutMs = options.timeoutMs ?? GATEWAY_DEFAULTS.timeoutMs, heartbeatMs = options.heartbeatMs ?? GATEWAY_DEFAULTS.heartbeatMs;
  for (const [name, value] of [["maxRequests", maxRequests], ["concurrency", concurrency], ["timeoutMs", timeoutMs], ["heartbeatMs", heartbeatMs]] as const) if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number.`);
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(options.token)) throw new Error("The gateway token is not valid.");
  const runner = options.runner ?? runCli, log = options.log ?? (() => {});
  const expected = digest(options.token);
  const queue = slots(concurrency);
  const running = new Set<AbortController>();
  let used = 0;
  let login: {expires: number; pending: Promise<{ready: boolean; message: string}>} | undefined;

  const authorized = (request: Request) => {
    const header = request.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    // Both sides are hashed first, so the comparison takes the same time whatever the length.
    return timingSafeEqual(digest(token), expected) && token.length > 0;
  };

  /** The gateway decides readiness: a Claude account login on the host. A missing plan name is accepted. */
  const readiness = () => {
    if (!login || login.expires < Date.now()) {
      const pending = (async () => {
        const directory = await mkdtemp(join(tmpdir(), "openhack-gateway-"));
        try {
          const result = await runner({command: "claude", args: [...claudeAuthStatusArgs], cwd: directory, env: subscriptionEnvironment(), signal: AbortSignal.timeout(15_000), timeoutMs: 15_000});
          let parsed: unknown;
          try { parsed = JSON.parse(result.stdout); } catch { parsed = {}; }
          const status = loginSchema.safeParse(parsed);
          const ready = result.exitCode === 0 && status.success && status.data.loggedIn === true && status.data.authMethod === "claude.ai" && status.data.apiProvider === "firstParty";
          return {ready, message: ready ? "Claude Code on the host is signed in with a Claude account." : "Claude Code on the host is not signed in with a Claude account. Run claude on the host and sign in."};
        } catch {
          return {ready: false, message: "Claude Code was not found or could not be reached on the host."};
        } finally { await rm(directory, {recursive: true, force: true}); }
      })();
      login = {expires: Date.now() + 30_000, pending};
    }
    return login.pending;
  };

  /** A failed login check is not kept, so signing in on the host takes effect at once. */
  const forgetLogin = () => { login = undefined; };

  const turn = async (request: Request): Promise<Response> => {
    const type = request.headers.get("content-type") ?? "";
    if (!/^application\/json\b/i.test(type)) return refuse(415, "Send the turn as application/json.");
    const text = await readBody(request);
    if (text === undefined) return refuse(413, "The turn is larger than the gateway accepts.");
    let body: unknown;
    try { body = JSON.parse(text); } catch { return refuse(400, "The turn is not valid JSON."); }
    const parsed = gatewayTurnSchema.safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues;
      if (issues.some(issue => issue.code === "unrecognized_keys")) return refuse(400, "The turn has fields the gateway does not accept. Allowed fields: system, schema, model, effort, prompt.");
      if (issues.some(issue => issue.code === "too_big")) return refuse(413, "A turn field is larger than the gateway accepts.");
      return refuse(400, `The turn is missing a field or has one of the wrong type (${[...new Set(issues.map(issue => String(issue.path[0] ?? "body")))].slice(0, 5).join(", ")}).`);
    }
    const value: GatewayTurn = parsed.data;
    if (value.system.startsWith("-")) return refuse(400, "The system prompt may not start with a dash.");
    if (!gatewayModelAllowed(value.model, models)) return refuse(400, `This gateway does not allow that model. Allowed: ${models.join(", ")}, or their claude-<name>-<version> IDs.`);
    try { if (!record(JSON.parse(value.schema))) throw new Error(); } catch { return refuse(400, "The schema must be a JSON object."); }
    // Not phrased as a rate limit: the scanner retries those, and this does not clear by waiting.
    if (used >= maxRequests) return refuse(403, `This gateway has used all ${maxRequests} turns it allows per run. Restart it on the host to allow more.`);
    used++;
    const number = used;
    const state = await readiness();
    if (!state.ready) { used--; forgetLogin(); return refuse(503, state.message); }

    const run = new AbortController();
    const abort = () => run.abort();
    request.signal.addEventListener("abort", abort, {once: true});
    let output: ReadableStreamDefaultController<Uint8Array> | undefined, closed = false;
    const encoder = new TextEncoder();
    const send = (frame: GatewayFrame) => { if (closed || !output) return; try { output.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`)); } catch { closed = true; } };
    const finish = () => { if (closed) return; closed = true; try { output?.close(); } catch { /* Already closed by the client. */ } };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { output = controller; },
      // The client went away: stop the host process.
      cancel() { closed = true; run.abort(); },
    });
    void (async () => {
      const heartbeat = setInterval(() => send({t: "heartbeat"}), heartbeatMs);
      send({t: "heartbeat"});
      let started = false, directory: string | undefined, stopped = false;
      try {
        await queue.acquire(run.signal);
        started = true;
        running.add(run);
        log(`Turn ${number} of ${maxRequests} started (${value.model}).`);
        directory = await mkdtemp(join(tmpdir(), "openhack-gateway-"));
        const monitor = createGatewayMonitor(event => send({t: "event", event}));
        const result = await runner({
          command: "claude", args: claudeTurnArgs({system: value.system, schema: value.schema, model: value.model, ...(value.effort ? {effort: value.effort} : {})}),
          cwd: directory, input: value.prompt, env: subscriptionEnvironment(), signal: run.signal, timeoutMs,
          onStdoutLine: line => { if (stopped) return; try { monitor(line); } catch (error) { stopped = true; throw error; } },
        });
        send({t: "exit", code: result.exitCode, unsupportedFlags: result.exitCode !== 0 && unsupportedFlags.test(result.stderr)});
        log(`Turn ${number} finished (exit ${result.exitCode}).`);
      } catch (error) {
        if (!started) { used--; return; }
        const message = error instanceof GatewayStop ? error.message
          : error instanceof Error && forwardable.has(error.message) ? error.message.replace("Subscription CLI request", "The Claude Code turn").replace("Subscription CLI output", "Claude Code output")
          : run.signal.aborted ? "The turn was cancelled." : "Claude Code stopped unexpectedly.";
        send({t: "error", message});
        log(`Turn ${number} stopped: ${message}`);
      } finally {
        clearInterval(heartbeat);
        request.signal.removeEventListener("abort", abort);
        running.delete(run);
        if (started) queue.release();
        if (directory) await rm(directory, {recursive: true, force: true}).catch(() => {});
        finish();
      }
    })();
    return new Response(stream, {status: 200, headers: {"content-type": "application/x-ndjson", "cache-control": "no-store", "x-content-type-options": "nosniff"}});
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? GATEWAY_DEFAULTS.port,
    maxRequestBodySize: GATEWAY_LIMITS.body,
    idleTimeout: 120,
    async fetch(request) {
      // Browsers send Origin; this gateway serves only OpenHack clients, never web pages.
      if (request.headers.has("origin")) return refuse(403, "Browser requests are not accepted.");
      if (!authorized(request)) return refuse(401, "Unauthorized.");
      const path = new URL(request.url).pathname;
      if (path === GATEWAY_STATUS_PATH && request.method === "GET") {
        const state = await readiness();
        if (!state.ready) forgetLogin();
        const status: GatewayStatus = {ready: state.ready, message: state.message, models, remaining: Math.max(0, maxRequests - used)};
        return json(200, status);
      }
      if (path === GATEWAY_TURN_PATH && request.method === "POST") return turn(request);
      return refuse(404, "Not found.");
    },
    error() { return refuse(500, "The gateway could not handle the request."); },
  });
  const port = server.port ?? options.port ?? GATEWAY_DEFAULTS.port;
  return {
    port, url: `http://127.0.0.1:${port}`,
    remaining: () => Math.max(0, maxRequests - used),
    async stop() { for (const run of running) run.abort(); await server.stop(true); },
  };
}

const TOKEN_BYTES = 32;
/**
 * Reads the gateway token from an owner-only file, creating it when missing or when
 * `rotate` is set. Refuses a file others can read or one that is a link. The token is
 * returned to the caller and never printed.
 */
export async function gatewayToken(path: string, options: {rotate?: boolean} = {}): Promise<{token: string; created: boolean}> {
  await privateDirectory(dirname(path));
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (info && !options.rotate) {
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`The gateway token file must be a regular file: ${path}`);
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`The gateway token file belongs to another user: ${path}`);
      if (info.mode & 0o077) throw new Error(`The gateway token file can be read by other users. Run chmod 600 on it, or start the gateway with --new-token: ${path}`);
    }
    const token = (await readFile(path, "utf8")).trim();
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error(`The gateway token file does not hold a valid token. Start the gateway with --new-token: ${path}`);
    return {token, created: false};
  }
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${token}\n`, {mode: 0o600, flag: "wx"});
  await rename(temporary, path);
  return {token, created: true};
}
