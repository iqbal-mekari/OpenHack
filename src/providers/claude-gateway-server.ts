import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { scanToolSet } from "../harnesses/code-scanning/tools";
import { runCli, subscriptionEnvironment, type CliRunner } from "./cli-process";
import { GATEWAY_BODY_LIMIT, GATEWAY_CHAT_PATH, GATEWAY_DEFAULT_MODELS, GATEWAY_STATUS_PATH, GATEWAY_TURN_PATH, TURNS_EXHAUSTED, gatewayModelAllowed, gatewayTurnProblem, gatewayTurnSchema, type GatewayFrame, type GatewayStatus, type GatewayTurn } from "./claude-gateway";
import { buildChatTurn, chatCompletion, chatError, parseChatRequest, readChatReply, type ChatPlan } from "./claude-gateway-chat";
import { claudeAuthStatusArgs, claudeTurnArgs } from "./subscription";

/**
 * The host half of the Claude gateway. It listens on 127.0.0.1 only, needs a bearer
 * token, takes typed turn fields, and runs the host's Claude Code with the same
 * isolation flags as a local turn. Clients never choose flags, paths or environment.
 * It is meant for one person using their own Claude login from their own sandbox.
 * Two routes run turns: /v1/turn streams a scanner turn's events, and /v1/chat/completions
 * answers an OpenAI-compatible chat request (for the pentest engine) once its turn ends.
 * Both share the token, the checks before a turn, the cap, the queue and shutdown.
 */
export interface GatewayOptions {
  token: string;
  port?: number;
  models?: readonly string[];
  /** Turns allowed for the life of this gateway process. Only turns whose claude process started count. */
  maxRequests?: number;
  /** Turns run at once; later ones wait in order. */
  concurrency?: number;
  /** Longest a single Claude Code turn may run. */
  timeoutMs?: number;
  heartbeatMs?: number;
  /** Seconds a connection may stay silent; Bun's idleTimeout. A chat completion lifts it while its turn runs. */
  idleTimeout?: number;
  runner?: CliRunner;
  log?: (line: string) => void;
}
export interface GatewayServer {
  port: number; url: string;
  /** Refuses new turns, stops every claude process and waits until each has exited and its temporary folder is gone. */
  stop(): Promise<void>;
  remaining(): number;
  /** Request bodies being read now; at most MAX_BODIES. */
  readingBodies(): number;
}

export const GATEWAY_DEFAULTS = {port: 7869, maxRequests: 100, concurrency: 4, timeoutMs: 300_000, heartbeatMs: 5_000, idleTimeout: 120} as const;
/** Bodies read at once, so unfinished uploads cannot hold memory for many turns. */
const MAX_BODIES = 2;
/** StructuredOutput, and the scanner's source operations, which the client may replay through its own snapshot. */
const ALLOWED_TOOLS: ReadonlySet<string> = new Set<string>(["StructuredOutput", ...scanToolSet.definitions.map(tool => tool.name)]);
/** A chat completion has no source operations: StructuredOutput is its only legitimate tool. */
const CHAT_TOOLS: ReadonlySet<string> = new Set<string>(["StructuredOutput"]);

/** The gateway refused what Claude Code did: the reason has already been sent, and nothing more is. */
class GatewayRefusal extends Error {
  /** tool: the name Claude Code called, when it was a plain tool use. */
  constructor(readonly tool?: string) { super(); }
}
/** The gateway stopped the process after sending on the event that requires it, as the local check would. */
class GatewayHalt extends Error {}
class Cancelled extends Error {}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
const word = (value: unknown): string | undefined => typeof value === "string" ? (/^[a-z_]{1,64}$/.test(value) ? value : "other") : undefined;
const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const contentOf = (event: Json): Json[] => { const content = record(event.message)?.content; return Array.isArray(content) ? content.map(item => record(item) ?? {}) : []; };
const EVENT_TYPES = new Set(["system", "assistant", "user", "result", "rate_limit_event"]);
const FAILED_RESULT = "Claude Code reported an error for this turn. The details stay on the host.";

/**
 * Keeps only the fields cli-protocol.ts reads. Session IDs, working directories, model
 * names, account details, text, tool results and the text of failed results stay on the host.
 */
export function sanitizeClaudeEvent(event: Json): Json {
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "system") {
    const subtype = word(event.subtype);
    if (subtype === "init") return {
      type, subtype,
      ...(Array.isArray(event.tools) ? {tools: event.tools.map(tool => tool === "StructuredOutput" ? tool : "other")} : {}),
      ...(Array.isArray(event.mcp_servers) ? {mcp_servers: event.mcp_servers.map(() => ({}))} : {}),
    };
    return {type, ...(subtype ? {subtype} : {})};
  }
  if (type === "assistant" || type === "user") {
    return {type, message: {content: contentOf(event).map(item => item.type === "tool_use" && typeof item.name === "string" && ALLOWED_TOOLS.has(item.name)
      ? {type: "tool_use", id: typeof item.id === "string" ? item.id.slice(0, 200) : null, name: item.name, input: item.input}
      : {type: word(item.type) ?? "other"})}};
  }
  if (type === "result") {
    const usage = record(event.usage), failed = event.is_error === true || event.subtype !== "success";
    return {
      type, subtype: word(event.subtype) ?? "other", is_error: event.is_error === true,
      ...(failed ? {result: FAILED_RESULT} : {
        ...(event.structured_output !== undefined ? {structured_output: event.structured_output} : {}),
        ...(typeof event.result === "string" ? {result: event.result} : {}),
      }),
      usage: {input_tokens: count(usage?.input_tokens), output_tokens: count(usage?.output_tokens), cache_creation_input_tokens: count(usage?.cache_creation_input_tokens), cache_read_input_tokens: count(usage?.cache_read_input_tokens)},
      permission_denials: Array.isArray(event.permission_denials) ? event.permission_denials.map(() => ({})) : [],
    };
  }
  if (type === "rate_limit_event") return {type};
  // The client refuses event types it does not know, which stops the turn.
  return {type: "unsupported"};
}

/** A tool use the gateway never sends on: any tool not in `tools`, and any server or MCP tool use. */
function forbiddenTool(event: Json, tools: ReadonlySet<string>): boolean {
  return contentOf(event).some(item => typeof item.type === "string" && item.type.endsWith("tool_use") && (item.type !== "tool_use" || typeof item.name !== "string" || !tools.has(item.name)));
}

/**
 * Checks each Claude Code event before anything is sent on, and stops the process on every
 * event the client's local check stops on: an unknown event, a hook, an init that shows any
 * tool but StructuredOutput or any MCP server, output before that init, a line that is not an
 * event, and a tool use other than StructuredOutput. Those events are sent on in sanitized form,
 * so the client reaches the same verdict as a local turn. A forbidden tool use is never sent on:
 * the gateway reports it as an error instead. After a stop, lines the process had already
 * written are still checked and sent, so a later conflict reaches the client.
 */
export function createGatewayMonitor(send: (frame: GatewayFrame) => void, tools: ReadonlySet<string> = ALLOWED_TOOLS): (line: string) => void {
  let confirmed = false, halted = false, refused = false;
  const halt = (error: Error) => { if (halted) return; halted = true; throw error; };
  return line => {
    if (refused || !line.trim()) return;
    let event: Json | undefined;
    try { event = record(JSON.parse(line)); } catch { event = undefined; }
    if (!event) { send({t: "invalid"}); halt(new GatewayHalt()); return; }
    if (forbiddenTool(event, tools)) {
      refused = true;
      send({t: "error", message: "Claude Code tried to use a tool other than StructuredOutput or a scanner source operation; the turn was stopped."});
      halt(new GatewayRefusal(contentOf(event).map(item => item.name).find((name): name is string => typeof name === "string" && !tools.has(name))));
      return;
    }
    send({t: "event", event: sanitizeClaudeEvent(event)});
    const type = String(event.type);
    let stop = !EVENT_TYPES.has(type) || (type === "system" && typeof event.subtype === "string" && event.subtype.includes("hook"));
    if (type === "system" && event.subtype === "init") {
      const tools = event.tools, servers = event.mcp_servers;
      if (Array.isArray(tools) && tools.length === 1 && tools[0] === "StructuredOutput" && Array.isArray(servers) && servers.length === 0) confirmed = true;
      else stop = true;
    }
    if ((type === "assistant" || type === "result") && !confirmed) stop = true;
    if (type === "assistant" && contentOf(event).some(item => item.type === "tool_use" && item.name !== "StructuredOutput")) stop = true;
    if (stop) halt(new GatewayHalt());
  };
}

/** Runs at most `limit` tasks at once, in arrival order. */
function slots(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return {
    async acquire(signal: AbortSignal): Promise<void> {
      signal.throwIfAborted();
      if (active < limit) { active++; return; }
      await new Promise<void>((resolve, reject) => {
        const ready = () => { signal.removeEventListener("abort", cancel); active++; resolve(); };
        const cancel = () => { const index = waiting.indexOf(ready); if (index >= 0) waiting.splice(index, 1); reject(new Cancelled()); };
        waiting.push(ready);
        signal.addEventListener("abort", cancel, {once: true});
      });
    },
    release(): void { active--; waiting.shift()?.(); },
  };
}

const digest = (value: string) => createHash("sha256").update(value).digest();
/** Marks every answer the gateway itself gives, so a client can tell it from a proxy's error page. */
export const GATEWAY_HEADER = "x-openhack-gateway";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json", "cache-control": "no-store", [GATEWAY_HEADER]: "1"}});
const refuse = (status: number, error: string) => json(status, {error});
const loginSchema = z.object({loggedIn: z.boolean().optional(), authMethod: z.string().optional(), apiProvider: z.string().optional()});
const unsupportedFlags = /unexpected argument|unrecognized option|unknown (?:option|feature)|invalid value.*(?:flag|argument)/i;
const CLAUDE_MISSING = "claude could not start. Install the official CLI and make it available on PATH.";
/** runCli's own failure messages carry no paths or output; anything else is replaced. */
const forwardable = new Map<string, {message: string; reason: "timeout" | "output" | "missing"}>([
  ["Subscription CLI request timed out.", {message: "The Claude Code turn timed out.", reason: "timeout"}],
  ["Subscription CLI output exceeded its limit.", {message: "Claude Code output exceeded its limit.", reason: "output"}],
  [CLAUDE_MISSING, {message: "Claude Code could not start on the host. Install it and make it available on PATH.", reason: "missing"}],
]);

async function readBody(request: Request): Promise<string | undefined> {
  if (!request.body) return "";
  const reader = request.body.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > GATEWAY_BODY_LIMIT) { await reader.cancel().catch(() => {}); return undefined; }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** A refusal before or instead of a result. code is the machine-readable reason; each route formats it. */
interface Refusal { status: number; message: string; code: string }
/** What differs between the routes before a turn runs: the wording of shared refusals, their format, and the field check. */
interface Route<T> {
  words: {media: string; tooLarge: string; json: string};
  refuse(refusal: Refusal): Response;
  validate(body: unknown): {ok: true; turn: GatewayTurn; extra: T} | {ok: false; refusal: Refusal};
}
/** A reserved turn whose login check passed. release gives back the reservation; forget also drops the run. */
interface Admitted<T> { turn: GatewayTurn; extra: T; run: AbortController; release(): void; forget(): void }
/** How a turn ended, for a route that answers once instead of streaming frames. */
type Outcome =
  | {kind: "exit"; code: number; unsupportedFlags: boolean}
  | {kind: "halt"}
  | {kind: "refused"}
  | {kind: "failed"; reason: "tempdir" | "timeout" | "output" | "missing" | "cancelled" | "other"};

export function startClaudeGateway(options: GatewayOptions): GatewayServer {
  const models = [...(options.models ?? GATEWAY_DEFAULT_MODELS)];
  if (!models.length || models.some(model => !/^[a-z][a-z0-9-]{0,30}$/.test(model))) throw new Error("Each allowed model must be a short lowercase name such as sonnet.");
  const maxRequests = options.maxRequests ?? GATEWAY_DEFAULTS.maxRequests, concurrency = options.concurrency ?? GATEWAY_DEFAULTS.concurrency;
  const timeoutMs = options.timeoutMs ?? GATEWAY_DEFAULTS.timeoutMs, heartbeatMs = options.heartbeatMs ?? GATEWAY_DEFAULTS.heartbeatMs;
  for (const [name, value] of [["maxRequests", maxRequests], ["concurrency", concurrency], ["timeoutMs", timeoutMs], ["heartbeatMs", heartbeatMs]] as const) if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number.`);
  const idleTimeout = options.idleTimeout ?? GATEWAY_DEFAULTS.idleTimeout;
  if (!Number.isInteger(idleTimeout) || idleTimeout < 1 || idleTimeout > 255) throw new Error("idleTimeout must be a whole number of seconds from 1 to 255.");
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(options.token)) throw new Error("The gateway token is not valid.");
  const runner = options.runner ?? runCli, log = options.log ?? (() => {});
  const expected = digest(options.token);
  const queue = slots(concurrency), bodies = slots(MAX_BODIES);
  const runs = new Set<AbortController>(), tasks = new Set<Promise<unknown>>();
  const shutdown = new AbortController();
  // used: turns whose claude process started. reserved: accepted turns that have not started yet.
  // A turn is accepted only while used + reserved < maxRequests, so the total can never be passed.
  let used = 0, reserved = 0, reading = 0, closing = false;
  let login: {expires: number; pending: Promise<{ready: boolean; message: string}>} | undefined;
  const track = <T>(promise: Promise<T>): Promise<T> => { tasks.add(promise); void promise.catch(() => {}).finally(() => tasks.delete(promise)); return promise; };
  const spent = () => used + reserved >= maxRequests;
  // Not phrased or typed as a rate limit: the scanner retries those, and this does not clear by waiting.
  const EXHAUSTED: Refusal = {status: 403, message: `This gateway has no turns left: it allows ${maxRequests} per run. Restart it on the host to allow more.`, code: TURNS_EXHAUSTED};
  const SHUTTING_DOWN: Refusal = {status: 503, message: "The gateway is shutting down.", code: "shutting_down"};

  const authorized = (request: Request) => {
    const header = request.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    // Both sides are hashed first, so the comparison takes the same time whatever the length.
    return timingSafeEqual(digest(token), expected) && token.length > 0;
  };

  /** The gateway decides readiness: a Claude account login on the host. A missing plan name is accepted. A failed check is not kept. */
  const readiness = () => {
    if (!login || login.expires < Date.now()) {
      // Always resolves: a failure of any kind is "not ready", which is never kept.
      const pending = track((async () => {
        let directory: string | undefined;
        try {
          try { directory = await mkdtemp(join(tmpdir(), "openhack-gateway-")); }
          catch { return {ready: false, message: "The gateway could not create a temporary folder on the host."}; }
          const result = await runner({command: "claude", args: [...claudeAuthStatusArgs], cwd: directory, env: subscriptionEnvironment(), signal: AbortSignal.any([AbortSignal.timeout(15_000), shutdown.signal]), timeoutMs: 15_000});
          let parsed: unknown;
          try { parsed = JSON.parse(result.stdout); } catch { parsed = {}; }
          const status = loginSchema.safeParse(parsed);
          const ready = result.exitCode === 0 && status.success && status.data.loggedIn === true && status.data.authMethod === "claude.ai" && status.data.apiProvider === "firstParty";
          return {ready, message: ready ? "Claude Code on the host is signed in with a Claude account." : "Claude Code on the host is not signed in with a Claude account. Run claude on the host and sign in."};
        } catch {
          return {ready: false, message: "Claude Code was not found or could not be reached on the host."};
        } finally { if (directory) await rm(directory, {recursive: true, force: true}).catch(() => {}); }
      })());
      const entry = {expires: Date.now() + 30_000, pending};
      login = entry;
      void pending.then(state => { if (!state.ready && login === entry) login = undefined; });
    }
    return login.pending;
  };

  /**
   * Everything both routes do before a turn runs, in this order: shutdown, content type, the
   * cap, the declared and actual body size (in a limited number of body-read slots), JSON, the
   * route's field check, the cap again, the reservation, then the login check. Nothing is
   * charged here. `prepare` runs once the reservation is held.
   */
  const admit = async <T>(request: Request, route: Route<T>, prepare?: () => void): Promise<Response | Admitted<T>> => {
    if (closing) return route.refuse(SHUTTING_DOWN);
    if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return route.refuse({status: 415, message: route.words.media, code: "unsupported_media_type"});
    if (spent()) return route.refuse(EXHAUSTED);
    if (Number(request.headers.get("content-length") ?? "0") > GATEWAY_BODY_LIMIT) return route.refuse({status: 413, message: route.words.tooLarge, code: "too_large"});
    let text: string | undefined;
    try { await bodies.acquire(request.signal); } catch { return route.refuse({status: 400, message: "The client went away.", code: "client_gone"}); }
    reading++;
    try { text = await readBody(request); } catch { text = ""; } finally { reading--; bodies.release(); }
    if (text === undefined) return route.refuse({status: 413, message: route.words.tooLarge, code: "too_large"});
    let body: unknown;
    try { body = JSON.parse(text); } catch { return route.refuse({status: 400, message: route.words.json, code: "invalid_json"}); }
    const checked = route.validate(body);
    if (!checked.ok) return route.refuse(checked.refusal);
    if (closing) return route.refuse(SHUTTING_DOWN);
    if (spent()) return route.refuse(EXHAUSTED);
    reserved++;
    let held = true;
    const release = () => { if (held) { held = false; reserved--; } };
    const run = new AbortController();
    runs.add(run);
    const abort = () => run.abort();
    request.signal.addEventListener("abort", abort, {once: true});
    if (request.signal.aborted || shutdown.signal.aborted) run.abort();
    const forget = () => { release(); runs.delete(run); request.signal.removeEventListener("abort", abort); };
    // Anything unexpected between reserving and running gives the reservation back.
    try {
      prepare?.();
      const state = await readiness();
      if (run.signal.aborted || closing) { forget(); return route.refuse(closing ? SHUTTING_DOWN : {status: 503, message: "The turn was cancelled.", code: "cancelled"}); }
      if (!state.ready) { forget(); return route.refuse({status: 503, message: state.message, code: "not_ready"}); }
      return {turn: checked.turn, extra: checked.extra, run, release, forget};
    } catch (error) { forget(); throw error; }
  };

  /**
   * Runs one admitted turn: a place in the queue, a temporary folder, the charge, then the
   * isolated claude process under the monitor. Every frame goes to `send`. Never rejects;
   * gives the reservation, the run and the queue place back, and removes the folder.
   */
  const execute = async (job: Admitted<unknown>, send: (frame: GatewayFrame) => void, how: {heartbeat: boolean; tools: ReadonlySet<string>; label: string; offered?: readonly string[]}): Promise<Outcome> => {
    const {turn: value, run, release, forget} = job;
    const heartbeat = how.heartbeat ? setInterval(() => send({t: "heartbeat"}), heartbeatMs) : undefined;
    if (how.heartbeat) send({t: "heartbeat"});
    let slot = false, charged = false, directory: string | undefined;
    try {
      await queue.acquire(run.signal);
      slot = true;
      run.signal.throwIfAborted();
      try { directory = await mkdtemp(join(tmpdir(), "openhack-gateway-")); }
      catch { send({t: "error", message: "The gateway could not create a temporary folder on the host."}); return {kind: "failed", reason: "tempdir"}; }
      run.signal.throwIfAborted();
      // Charged only now, as the claude process is about to start.
      release(); used++; charged = true;
      const number = used;
      log(`Turn ${number} of ${maxRequests} started (${value.model}${how.label}).`);
      const monitor = createGatewayMonitor(send, how.tools);
      const result = await runner({
        command: "claude", args: claudeTurnArgs({system: value.system, schema: value.schema, model: value.model, ...(value.effort ? {effort: value.effort} : {})}),
        cwd: directory, input: value.prompt, env: subscriptionEnvironment(), signal: run.signal, timeoutMs, onStdoutLine: monitor,
      });
      const unsupported = result.exitCode !== 0 && unsupportedFlags.test(result.stderr);
      send({t: "exit", code: result.exitCode, unsupportedFlags: unsupported});
      log(`Turn ${number} finished (exit ${result.exitCode}).`);
      return {kind: "exit", code: result.exitCode, unsupportedFlags: unsupported};
    } catch (error) {
      if (error instanceof GatewayHalt) { send({t: "stopped"}); log("A turn was stopped on an event the client checks."); return {kind: "halt"}; }
      if (error instanceof GatewayRefusal) {
        // The name itself comes from the model and stays out of the log; whether the request offered it tells the two causes apart.
        const offered = how.offered?.some(name => name.toLowerCase() === error.tool?.toLowerCase());
        log(`A turn was stopped: Claude Code used a tool that is not allowed${how.offered ? `, by the name of a tool the request ${offered ? "offers" : "does not offer"}` : ""}.`);
        return {kind: "refused"};
      }
      // A claude that could not start never ran, so the turn is not charged.
      if (charged && error instanceof Error && error.message === CLAUDE_MISSING) { used--; charged = false; }
      const known = error instanceof Error ? forwardable.get(error.message) : undefined;
      const message = known?.message ?? (run.signal.aborted ? "The turn was cancelled." : "Claude Code stopped unexpectedly.");
      send({t: "error", message});
      if (charged || !run.signal.aborted) log(`A turn stopped: ${message}`);
      return {kind: "failed", reason: known?.reason ?? (run.signal.aborted ? "cancelled" : "other")};
    } finally {
      clearInterval(heartbeat);
      forget();
      if (slot) queue.release();
      if (directory) await rm(directory, {recursive: true, force: true}).catch(() => {});
    }
  };

  const turnRoute: Route<undefined> = {
    words: {media: "Send the turn as application/json.", tooLarge: "The turn is larger than the gateway accepts.", json: "The turn is not valid JSON."},
    refuse: refusal => json(refusal.status, refusal.code === TURNS_EXHAUSTED ? {error: refusal.message, code: refusal.code} : {error: refusal.message}),
    validate(body) {
      const fail = (status: number, message: string) => ({ok: false as const, refusal: {status, message, code: "invalid_request"}});
      const parsed = gatewayTurnSchema.safeParse(body);
      if (!parsed.success) {
        const issues = parsed.error.issues;
        if (issues.some(issue => issue.code === "unrecognized_keys")) return fail(400, "The turn has fields the gateway does not accept. Allowed fields: system, schema, model, effort, prompt.");
        if (issues.some(issue => issue.code === "too_big")) return fail(413, "A turn field is larger than the gateway accepts.");
        return fail(400, `The turn is missing a field or has one of the wrong type (${[...new Set(issues.map(issue => String(issue.path[0] ?? "body")))].slice(0, 5).join(", ")}).`);
      }
      const value: GatewayTurn = parsed.data;
      const problem = gatewayTurnProblem(value);
      if (problem) return fail(problem.status, problem.message);
      if (value.system.startsWith("-")) return fail(400, "The system prompt may not start with a dash.");
      if (!gatewayModelAllowed(value.model, models)) return fail(400, `This gateway does not allow that model. Allowed: ${models.join(", ")}, or their claude-<name>-<version> IDs.`);
      try { if (!record(JSON.parse(value.schema))) throw new Error(); } catch { return fail(400, "The schema must be a JSON object."); }
      return {ok: true, turn: value, extra: undefined};
    },
  };

  /** The scanner route: the turn's sanitized events as server-sent events, as they happen. */
  const turn = async (request: Request): Promise<Response> => {
    const admitted = await admit(request, turnRoute);
    if (admitted instanceof Response) return admitted;
    try {
      let output: ReadableStreamDefaultController<Uint8Array> | undefined, closed = false;
      const encoder = new TextEncoder();
      // Server-sent events: proxies pass text/event-stream on at once, where they may hold other streams back.
      const send = (frame: GatewayFrame) => { if (closed || !output) return; try { output.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`)); } catch { closed = true; } };
      const finish = () => { if (closed) return; closed = true; try { output?.close(); } catch { /* Already closed by the client. */ } };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { output = controller; },
        // The client went away: stop the host process.
        cancel() { closed = true; admitted.run.abort(); },
      });
      track((async () => { try { await execute(admitted, send, {heartbeat: true, tools: ALLOWED_TOOLS, label: ""}); } finally { finish(); } })());
      return new Response(stream, {status: 200, headers: {"content-type": "text/event-stream", "cache-control": "no-cache, no-store, no-transform", "x-accel-buffering": "no", "x-content-type-options": "nosniff", [GATEWAY_HEADER]: "1"}});
    } catch (error) { admitted.forget(); throw error; }
  };

  /*
   * Chat statuses, chosen for the engine, which retries 408, 424, 429 and every 5xx, and whose
   * adapter resends once without response_format after a 400 or 422 to a request that had one.
   * Refusals before the claude process starts are never charged; the rest are.
   *   400 bad JSON, fields, references, model, schema   413 too large   415 content type
   *   401 token   403 browser, turns_exhausted, isolation_failed, claude_unsupported:
   *       final, because a retry cannot succeed and would spend another turn
   *   403 forbidden_tool: the engine asks again twice at most, as a new answer usually obeys
   *   502 claude_error, invalid_model_output, output_too_large: retried, as a new answer may differ
   *   503 not_ready, claude_unavailable, gateway_unavailable, shutting_down: retried, uncharged
   *   504 turn_timeout: retried, charged
   */
  const chatRefuse = (refusal: Refusal) => json(refusal.status, chatError(refusal.status, refusal.message, refusal.code));
  const chatRoute: Route<ChatPlan> = {
    words: {media: "Send the request as application/json.", tooLarge: "The request is larger than the gateway accepts.", json: "The request is not valid JSON."},
    refuse: chatRefuse,
    validate(body) {
      const parsed = parseChatRequest(body);
      if (!parsed.ok) return {ok: false, refusal: parsed.problem};
      if (!gatewayModelAllowed(parsed.request.model, models)) return {ok: false, refusal: {status: 400, message: `This gateway does not allow that model. Allowed: ${models.join(", ")}, or their claude-<name>-<version> IDs.`, code: "model_not_allowed"}};
      const built = buildChatTurn(parsed.request);
      if ("problem" in built) return {ok: false, refusal: built.problem};
      // The same final checks as a scanner turn; the mapping already keeps within them.
      const problem = gatewayTurnProblem(built.turn);
      if (problem) return {ok: false, refusal: {status: problem.status, message: problem.message, code: problem.status === 413 ? "too_large" : "invalid_request"}};
      if (built.turn.system.startsWith("-")) return {ok: false, refusal: {status: 400, message: "The system prompt may not start with a dash.", code: "invalid_request"}};
      return {ok: true, turn: built.turn, extra: built.plan};
    },
  };

  /**
   * OpenAI-compatible Chat Completions, not streamed: one isolated turn whose only tool is
   * StructuredOutput, answered once it ends. The connection may stay silent for the whole
   * turn, so its idle timeout is lifted once the request is reserved; a disconnect still
   * aborts the run through request.signal.
   */
  const chatCompletions = async (request: Request, server: Bun.Server<undefined>): Promise<Response> => {
    const admitted = await admit(request, chatRoute, () => server.timeout(request, 0));
    if (admitted instanceof Response) return admitted;
    try {
      const events: Json[] = [];
      const outcome = await track(execute(admitted, frame => { if (frame.t === "event") events.push(frame.event); }, {heartbeat: false, tools: CHAT_TOOLS, label: ", chat completion", offered: admitted.extra.tools}));
      return chatAnswer(admitted, outcome, events);
    } catch (error) { admitted.forget(); throw error; }
  };

  /** The completion, or the refusal that fits how the turn ended (see the statuses above chatRefuse). */
  const chatAnswer = (job: Admitted<ChatPlan>, outcome: Outcome, events: Json[]): Response => {
    const fail = (status: number, code: string, message: string) => chatRefuse({status, code, message});
    if (outcome.kind === "refused") return fail(403, "forbidden_tool", "Claude Code tried to use a tool other than StructuredOutput; the turn was stopped.");
    if (outcome.kind === "halt") return fail(403, "isolation_failed", "Claude Code on the host did not run with the isolation the gateway requires; the turn was stopped.");
    if (outcome.kind === "failed") {
      if (outcome.reason === "tempdir") return fail(503, "gateway_unavailable", "The gateway could not create a temporary folder on the host.");
      if (outcome.reason === "missing") return fail(503, "claude_unavailable", "Claude Code could not start on the host. Install it and make it available on PATH.");
      if (outcome.reason === "timeout") return fail(504, "turn_timeout", `The Claude Code turn timed out; the gateway allows ${Math.round(timeoutMs / 1000)} s per turn.`);
      if (outcome.reason === "output") return fail(502, "output_too_large", "Claude Code output exceeded its limit.");
      if (outcome.reason === "cancelled") return closing ? chatRefuse(SHUTTING_DOWN) : fail(503, "cancelled", "The turn was cancelled.");
      return fail(502, "claude_error", "Claude Code stopped unexpectedly.");
    }
    if (outcome.unsupportedFlags) return fail(403, "claude_unsupported", "Claude Code on the host does not support an option the gateway requires. Update Claude Code on the host.");
    const result = events.findLast(event => event.type === "result");
    if (!result) return fail(502, "claude_error", "Claude Code ended without a result.");
    if (result.is_error === true || result.subtype !== "success" || result.result === FAILED_RESULT) return fail(502, "claude_error", FAILED_RESULT);
    if (outcome.code !== 0) return fail(502, "claude_error", "Claude Code exited with an error.");
    if (Array.isArray(result.permission_denials) && result.permission_denials.length) return fail(502, "claude_error", "Claude Code asked for tools that are not available.");
    if (result.structured_output === undefined) return fail(502, "invalid_model_output", "Claude Code did not return a structured answer.");
    const reply = readChatReply(job.extra, result.structured_output);
    if (!reply.ok) return fail(502, "invalid_model_output", reply.message);
    return json(200, chatCompletion(job.turn.model, reply, result.usage));
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? GATEWAY_DEFAULTS.port,
    maxRequestBodySize: GATEWAY_BODY_LIMIT,
    idleTimeout,
    async fetch(request, server) {
      const path = new URL(request.url).pathname, chat = path === GATEWAY_CHAT_PATH;
      // Browsers send Origin; this gateway serves only OpenHack clients, never web pages.
      if (request.headers.has("origin")) return chat ? chatRefuse({status: 403, message: "Browser requests are not accepted.", code: "browser_request"}) : refuse(403, "Browser requests are not accepted.");
      if (!authorized(request)) return chat ? chatRefuse({status: 401, message: "Unauthorized.", code: "invalid_api_key"}) : refuse(401, "Unauthorized.");
      if (path === GATEWAY_STATUS_PATH && request.method === "GET") {
        const state = await readiness();
        const status: GatewayStatus = {ready: state.ready, message: state.message, models, remaining: Math.max(0, maxRequests - used - reserved)};
        return json(200, status);
      }
      if (path === GATEWAY_TURN_PATH && request.method === "POST") return turn(request);
      if (chat && request.method === "POST") return chatCompletions(request, server);
      return refuse(404, "Not found.");
    },
    error() { return refuse(500, "The gateway could not handle the request."); },
  });
  const port = server.port ?? options.port ?? GATEWAY_DEFAULTS.port;
  let stopping: Promise<void> | undefined;
  return {
    port, url: `http://127.0.0.1:${port}`,
    remaining: () => Math.max(0, maxRequests - used - reserved),
    readingBodies: () => reading,
    stop() {
      stopping ??= (async () => {
        closing = true;
        shutdown.abort();
        for (const run of runs) run.abort();
        // runCli settles only after the process group has exited, escalating to SIGKILL; each task then removes its folder.
        while (tasks.size) await Promise.allSettled([...tasks]);
        await server.stop(true);
      })();
      return stopping;
    },
  };
}

const TOKEN_BYTES = 32;
/**
 * Reads the gateway token from an owner-only file, creating it when missing or when
 * `rotate` is set. Refuses a file others can read or one that is a link. A missing folder
 * is created owner-only; an existing one is left as it is. The token is never printed.
 */
export async function gatewayToken(path: string, options: {rotate?: boolean} = {}): Promise<{token: string; created: boolean}> {
  const {token, created, save} = await prepareGatewayToken(path, options);
  await save();
  return {token, created};
}
/**
 * As gatewayToken, but a new token is written only when save() is called, so a gateway that
 * fails to start (the port is taken) never replaces the token a running gateway uses.
 */
export async function prepareGatewayToken(path: string, options: {rotate?: boolean} = {}): Promise<{token: string; created: boolean; save(): Promise<void>}> {
  const folder = dirname(path);
  const parent = await lstat(folder).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (!parent) await mkdir(folder, {recursive: true, mode: 0o700});
  else if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error(`The gateway token folder must be a real directory: ${folder}`);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (info && !options.rotate) {
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`The gateway token file must be a regular file: ${path}`);
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`The gateway token file belongs to another user: ${path}`);
      if (info.mode & 0o077) throw new Error(`The gateway token file can be read by other users. Run chmod 600 on it, or start the gateway with --new-token: ${path}`);
    }
    const token = (await readFile(path, "utf8")).trim();
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error(`The gateway token file does not hold a valid token. Start the gateway with --new-token: ${path}`);
    return {token, created: false, save: async () => {}};
  }
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  return {token, created: true, async save() {
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${token}\n`, {mode: 0o600, flag: "wx"});
    await rename(temporary, path);
  }};
}
