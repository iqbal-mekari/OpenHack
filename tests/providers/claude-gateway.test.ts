import { afterEach, describe, expect, test } from "bun:test";
import { createServer, request as httpRequest, type Server } from "node:http";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { startClaudeGateway, gatewayToken, sanitizeClaudeEvent, type GatewayOptions, type GatewayServer } from "../../src/providers/claude-gateway-server";
import { ClaudeGatewayClient, GatewayConfigError, gatewayConfig, gatewayModelAllowed, gatewayProxy, gatewayStatus, runGatewayTurn, type GatewayConfig, type GatewayTurn } from "../../src/providers/claude-gateway";
import { claudeTurnArgs, ClaudeCodeClient } from "../../src/providers/subscription";
import { createClaudeProtocolMonitor } from "../../src/providers/cli-protocol";
import { createClient, providerStatuses, requireProvider, defaultModel } from "../../src/providers";
import { listProviderModels } from "../../src/providers/models";
import { LocalWorkspace } from "../../src/core/workspace";
import type { CliRequest, CliResult, CliRunner } from "../../src/providers/cli-process";
import type { AgentOptions } from "../../src/harnesses/code-scanning/openai";
import type { Settings } from "../../src/shared/contracts";

const TOKEN = "gatewaytesttoken_0123456789-abcdefghijkl";
const LOGIN = {loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: null};
const INIT = {type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: []};
const schema = z.object({summary: z.string()});
const isRateLimit = (message: string) => /rate.?limit|too many requests|\b429\b|quota exceeded/i.test(message);

type Turn = (request: CliRequest) => Promise<CliResult>;
interface Fake { runner: CliRunner; turns: CliRequest[]; aborted: CliRequest[]; logins: number }
function fake(turns: Turn[], login: Record<string, unknown> = LOGIN): Fake {
  const state: Fake = {turns: [], aborted: [], logins: 0, runner: async request => {
    request.signal.addEventListener("abort", () => state.aborted.push(request), {once: true});
    if (request.args.includes("auth")) { state.logins++; return {exitCode: 0, stderr: "", stdout: JSON.stringify(login)}; }
    state.turns.push(request);
    const next = turns.shift();
    if (!next) throw new Error("Unexpected turn");
    return next(request);
  }};
  return state;
}
/** Feeds events to the gateway's monitor as runCli would, then exits. */
const emit = (events: unknown[], exitCode = 0): Turn => async request => {
  const lines = events.map(event => JSON.stringify(event));
  for (const line of lines) request.onStdoutLine?.(line);
  return {stdout: lines.join("\n"), stderr: "", exitCode};
};
/** Emits events, then runs until the gateway aborts it, as a real process killed by runCli. */
const emitThenHang = (events: unknown[]): Turn => request => new Promise((_resolve, reject) => {
  for (const event of events) {
    try { request.onStdoutLine?.(JSON.stringify(event)); } catch (error) { reject(error); return; }
  }
  request.signal.addEventListener("abort", () => reject(new Error("Subscription CLI request cancelled.")), {once: true});
});
const result = (value: unknown) => ({type: "result", subtype: "success", is_error: false, structured_output: value, usage: {input_tokens: 5, output_tokens: 3}, permission_denials: []});
const envelope = (value: unknown) => ({response: {kind: "result", result: value}});

let servers: GatewayServer[] = [];
const saved = {...process.env};
afterEach(async () => {
  for (const server of servers) await server.stop();
  servers = [];
  for (const key of ["OPENHACK_CLAUDE_GATEWAY_URL", "OPENHACK_CLAUDE_GATEWAY_TOKEN", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"]) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});
function gateway(state: Fake, options: Partial<GatewayOptions> = {}): {server: GatewayServer; config: GatewayConfig} {
  const server = startClaudeGateway({token: TOKEN, port: 0, runner: state.runner, heartbeatMs: 50, ...options});
  servers.push(server);
  return {server, config: {url: new URL(server.url), token: TOKEN}};
}
const turn = (overrides: Partial<GatewayTurn> = {}): GatewayTurn => ({system: "You review code.", schema: JSON.stringify({type: "object"}), model: "sonnet", prompt: "Review this.", ...overrides});
const post = (server: GatewayServer, body: unknown, headers: Record<string, string> = {authorization: `Bearer ${TOKEN}`}) =>
  fetch(`${server.url}/v1/turn`, {method: "POST", headers: {"content-type": "application/json", ...headers}, body: typeof body === "string" ? body : JSON.stringify(body)});
function scanOptions(overrides: Partial<AgentOptions<z.infer<typeof schema>>> = {}): AgentOptions<z.infer<typeof schema>> {
  return {name: "Review", prompt: "Review the supplied source.", schema, signal: new AbortController().signal, steps: 3, onUsage() {}, onEvent() {}, onTool() { return {source: "export const value = 1;"}; }, ...overrides};
}
const settings = (provider: Settings["provider"], model = "sonnet") => ({provider, model, workers: 4, maxScanUsd: 10, steps: 5, context: "", port: 6969} as Settings);
const until = async (check: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error("Timed out waiting"); await Bun.sleep(10); } };

describe("host Claude gateway: requests", () => {
  test("refuses a missing or wrong token, and browser requests, before doing any work", async () => {
    const state = fake([emit([INIT, result(envelope({summary: "x"}))])]);
    const {server} = gateway(state);
    expect((await post(server, turn(), {})).status).toBe(401);
    expect((await post(server, turn(), {authorization: "Bearer wrong-token-of-a-different-length"})).status).toBe(401);
    expect((await post(server, turn(), {authorization: `Bearer ${TOKEN.slice(0, -1)}x`})).status).toBe(401);
    expect((await fetch(`${server.url}/v1/status`)).status).toBe(401);
    expect((await post(server, turn(), {authorization: `Bearer ${TOKEN}`, origin: "http://example.test"})).status).toBe(403);
    expect(state.turns).toHaveLength(0);
    expect(state.logins).toBe(0);
    expect(server.remaining()).toBe(100);
  });

  test("refuses unknown fields, a leading-dash system prompt, bad effort, a non-object schema and oversized bodies", async () => {
    const state = fake([]);
    const {server} = gateway(state);
    for (const [body, status] of [
      [{...turn(), args: ["--dangerously-skip-permissions"]}, 400],
      [{...turn(), env: {ANTHROPIC_BASE_URL: "http://elsewhere"}}, 400],
      [{...turn(), cwd: "/"}, 400],
      [turn({system: "--append-system-prompt"}), 400],
      [{...turn(), effort: "max"}, 400],
      [turn({schema: "[1]"}), 400],
      [{system: "x", model: "sonnet", prompt: "y"}, 400],
      [turn({prompt: "x".repeat(9 * 1024 * 1024 + 10)}), 413],
    ] as const) {
      const response = await post(server, body);
      expect(response.status).toBe(status);
    }
    const unknown = await (await post(server, {...turn(), flags: []})).json() as {error: string};
    expect(unknown.error).toContain("fields the gateway does not accept");
    expect(state.turns).toHaveLength(0);
    expect(server.remaining()).toBe(100);
  });

  test("allows only the configured model families", async () => {
    expect(gatewayModelAllowed("sonnet", ["sonnet", "opus", "haiku"])).toBe(true);
    expect(gatewayModelAllowed("claude-opus-4-8", ["sonnet", "opus", "haiku"])).toBe(true);
    expect(gatewayModelAllowed("claude-opus-4-8", ["sonnet"])).toBe(false);
    for (const model of ["gpt-5", "--model", "-p", "claude-sonnet", "claude-sonnet-4 --tools Bash", "sonnet[1m]", "../sonnet"]) expect(gatewayModelAllowed(model, ["sonnet", "opus", "haiku"])).toBe(false);
    const state = fake([emit([INIT, result(envelope({summary: "ok"}))])]);
    const {server} = gateway(state, {models: ["haiku"]});
    const refused = await post(server, turn({model: "opus"}));
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as {error: string}).error).toContain("Allowed: haiku");
    expect((await post(server, turn({model: "claude-haiku-4-5"}))).status).toBe(200);
  });

  test("builds the isolated claude command itself from the typed fields only", async () => {
    const state = fake([emit([INIT, result(envelope({summary: "ok"}))])]);
    const {config} = gateway(state);
    const value = turn({effort: "high", model: "opus"});
    const lines: string[] = [];
    const answer = await runGatewayTurn(config, value, {signal: new AbortController().signal, onStdoutLine: line => lines.push(line)});
    expect(answer.exitCode).toBe(0);
    const request = state.turns[0]!;
    expect(request.command).toBe("claude");
    expect(request.args).toEqual(claudeTurnArgs({system: value.system, schema: value.schema, model: "opus", effort: "high"}));
    expect(request.args).toContain("--safe-mode");
    expect(request.args[request.args.indexOf("--tools") + 1]).toBe("");
    expect(request.input).toBe(value.prompt);
    expect(request.cwd.startsWith(tmpdir())).toBe(true);
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENHACK_CLAUDE_GATEWAY_TOKEN"]) expect(request.env[key]).toBeUndefined();
    expect(request.env.CLAUDE_CODE_SAFE_MODE).toBe("1");
  });

  test("stops at the per-run total with a message the scanner does not treat as a rate limit", async () => {
    const state = fake([emit([INIT, result(envelope({summary: "1"}))]), emit([INIT, result(envelope({summary: "2"}))])]);
    const {server, config} = gateway(state, {maxRequests: 2});
    for (let index = 0; index < 2; index++) await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}});
    const third = await post(server, turn());
    expect(third.status).toBe(403);
    const message = ((await third.json()) as {error: string}).error;
    expect(message).toContain("no turns left");
    expect(isRateLimit(message)).toBe(false);
    const error = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}}).catch(failure => failure as Error);
    expect(error).toBeInstanceOf(Error);
    expect(isRateLimit((error as Error).message)).toBe(false);
    expect(state.turns).toHaveLength(2);
  });

  test("runs at most the configured number of turns at once and queues the rest", async () => {
    let active = 0, peak = 0;
    const slow: Turn = async request => { active++; peak = Math.max(peak, active); await Bun.sleep(60); active--; return emit([INIT, result(envelope({summary: "ok"}))])(request); };
    const state = fake([slow, slow, slow]);
    const {config} = gateway(state, {concurrency: 1});
    await Promise.all([0, 1, 2].map(() => runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}})));
    expect(peak).toBe(1);
    expect(state.turns).toHaveLength(3);
  });

  test("accepts a Claude account login without a plan name, and refuses other logins without spending a turn", async () => {
    const ready = gateway(fake([])).config;
    expect((await gatewayStatus(ready)).ready).toBe(true);
    const state = fake([], {loggedIn: true, authMethod: "console", apiProvider: "firstParty"});
    const {server, config} = gateway(state);
    const status = await gatewayStatus(config);
    expect(status.ready).toBe(false);
    expect(status.models).toEqual(["sonnet", "opus", "haiku"]);
    expect((await post(server, turn())).status).toBe(503);
    expect(server.remaining()).toBe(100);
    expect(state.turns).toHaveLength(0);
  });
});

describe("host Claude gateway: the turn stream", () => {
  test("sends on only the event fields the protocol check needs", async () => {
    const hostDetails = ["/Users/someone/project", "session-1234", "person@example.test", "claude-opus-4-8-internal", "apiKeySource"];
    const state = fake([emit([
      {...INIT, cwd: hostDetails[0], session_id: hostDetails[1], model: hostDetails[3], apiKeySource: "none", account: {email: hostDetails[2]}, slash_commands: ["x"], plugins: [{path: hostDetails[0]}]},
      {type: "assistant", session_id: hostDetails[1], message: {id: "m", model: hostDetails[3], content: [{type: "text", text: `I see ${hostDetails[0]}`}, {type: "thinking", thinking: hostDetails[2]}]}},
      {type: "user", message: {content: [{type: "tool_result", content: `error at ${hostDetails[0]}`}]}},
      {type: "rate_limit_event", rate_limit_info: {resetsAt: 1, account: hostDetails[2]}},
      {...result(envelope({summary: "done"})), session_id: hostDetails[1], total_cost_usd: 1, modelUsage: {[hostDetails[3]!]: {}}, uuid: "u", usage: {input_tokens: 5, output_tokens: 3, service_tier: hostDetails[2]}},
    ])]);
    const {config} = gateway(state);
    const lines: string[] = [];
    const answer = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine: line => lines.push(line)});
    const text = lines.join("\n") + answer.stdout;
    for (const detail of hostDetails) expect(text).not.toContain(detail);
    expect(JSON.parse(lines[0]!)).toEqual(INIT);
    expect(JSON.parse(lines[1]!)).toEqual({type: "assistant", message: {content: [{type: "text"}, {type: "thinking"}]}});
    expect(JSON.parse(lines.at(-1)!)).toEqual({type: "result", subtype: "success", is_error: false, structured_output: envelope({summary: "done"}), usage: {input_tokens: 5, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0}, permission_denials: []});
    expect(sanitizeClaudeEvent({type: "something_new", path: hostDetails[0]})).toEqual({type: "unsupported"});
  });

  for (const [name, init] of [
    ["a native tool", {...INIT, tools: ["StructuredOutput", "Bash"]}],
    ["an MCP server", {...INIT, mcp_servers: [{name: "files", status: "connected"}]}],
    ["no MCP server list", {type: "system", subtype: "init", tools: ["StructuredOutput"]}],
  ] as const) {
    test(`stops the host process when init shows ${name}`, async () => {
      let stopped = false;
      const state = fake([request => emitThenHang([init, {type: "assistant", message: {content: [{type: "text", text: "x"}]}}])(request).catch(error => { stopped = true; throw error; })]);
      const {config} = gateway(state);
      const lines: string[] = [], monitor = createClaudeProtocolMonitor();
      const error = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine: line => { lines.push(line); monitor(line); }}).catch(failure => failure as Error);
      expect(error).toBeInstanceOf(Error);
      // The client reaches the same verdict as a local turn; the gateway has already stopped the process.
      expect((error as Error).message).toMatch(/despite scanner restrictions|did not confirm/);
      expect(stopped).toBe(true);
      expect(lines.join("\n")).not.toContain("Bash");
      expect(lines.join("\n")).not.toContain("files");
      expect(state.turns).toHaveLength(1);
    });
  }

  test("stops output that arrives before the isolation is confirmed, and hook events", async () => {
    for (const events of [[result(envelope({summary: "x"}))], [{type: "system", subtype: "hook_started"}, INIT]]) {
      const {config} = gateway(fake([emit(events)]));
      const error = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine: createClaudeProtocolMonitor()}).catch(failure => failure as Error);
      expect((error as Error).message).toMatch(/did not confirm|ran a hook/);
    }
  });

  test("terminates the host process when the client cancels", async () => {
    const state = fake([emitThenHang([INIT])]);
    const {config} = gateway(state);
    const controller = new AbortController();
    const pending = runGatewayTurn(config, turn(), {signal: controller.signal, onStdoutLine() {}}).catch(failure => failure);
    await until(() => state.turns.length === 1);
    controller.abort(new Error("Scan cancelled."));
    expect(await pending).toEqual(new Error("Scan cancelled."));
    await until(() => state.aborted.includes(state.turns[0]!));
  });

  test("stops the host process on a source request, as the local check does", async () => {
    const native = {type: "assistant", message: {content: [{type: "tool_use", id: "toolu_1", name: "read_file", input: {path: "src/app.ts", start: 1}}]}};
    let stopped = false;
    const state = fake([request => emitThenHang([INIT, native])(request).catch(error => { stopped = true; throw error; })]);
    const {config} = gateway(state);
    const error = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine: createClaudeProtocolMonitor()}).catch(failure => failure as Error);
    expect((error as Error).name).toBe("ClaudeSourceRequest");
    expect(stopped).toBe(true);
  });

  test("a queued turn that is cancelled never starts and gives its place back", async () => {
    const state = fake([emitThenHang([INIT])]);
    const {server, config} = gateway(state, {concurrency: 1});
    const first = new AbortController(), second = new AbortController();
    const one = runGatewayTurn(config, turn(), {signal: first.signal, onStdoutLine() {}}).catch(() => {});
    await until(() => state.turns.length === 1);
    const two = runGatewayTurn(config, turn(), {signal: second.signal, onStdoutLine() {}}).catch(() => {});
    await Bun.sleep(100);
    second.abort(); await two;
    first.abort(); await one;
    await until(() => server.remaining() === 99);
    expect(state.turns).toHaveLength(1);
  });

  test("works through an HTTP proxy", async () => {
    const state = fake([emit([INIT, result(envelope({summary: "via proxy"}))])]);
    const {config} = gateway(state);
    const seen: string[] = [];
    const proxy: Server = createServer((incoming, outgoing) => {
      seen.push(incoming.url ?? "");
      const target = new URL(incoming.url ?? "/");
      const upstream = httpRequest({host: target.hostname, port: target.port, path: target.pathname, method: incoming.method, headers: incoming.headers}, answer => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      });
      outgoing.on("close", () => upstream.destroy());
      incoming.pipe(upstream);
    });
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const address = proxy.address() as {port: number};
      process.env.HTTP_PROXY = `http://127.0.0.1:${address.port}`;
      delete process.env.http_proxy; delete process.env.NO_PROXY; delete process.env.no_proxy;
      expect(gatewayProxy(config.url)).toBe(process.env.HTTP_PROXY);
      expect((await gatewayStatus(config)).ready).toBe(true);
      const answer = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}});
      expect(answer.stdout).toContain("via proxy");
      expect(seen.some(url => url.endsWith("/v1/status"))).toBe(true);
      expect(seen.some(url => url.endsWith("/v1/turn"))).toBe(true);
      process.env.NO_PROXY = "localhost,127.0.0.1";
      expect(gatewayProxy(config.url)).toBeUndefined();
    } finally { proxy.close(); }
  });
});

describe("Claude gateway client", () => {
  test("a full source-request round trip through the gateway", async () => {
    const native = {type: "assistant", message: {content: [{type: "tool_use", id: "toolu_1", name: "read_file", input: {path: "src/app.ts", start: 1}}]}};
    const state = fake([
      emit([INIT, result({response: {kind: "tools", toolCalls: [{name: "list_files", args: {contains: "src", offset: 0}}]}})]),
      emitThenHang([INIT, native]),
      emit([INIT, result(envelope({summary: "Reviewed src/app.ts"}))]),
    ]);
    const {config} = gateway(state);
    const tools: Array<[string, unknown]> = [], events: string[] = [];
    const client = new ClaudeGatewayClient(config, "sonnet", "medium");
    expect(client).toBeInstanceOf(ClaudeCodeClient);
    const answer = await client.run(scanOptions({onTool(name, args) { tools.push([name, args]); return name === "read_file" ? {source: "export const value = 1;"} : {files: ["src/app.ts"]}; }, onEvent: event => events.push(event)}));
    expect(answer).toEqual({summary: "Reviewed src/app.ts"});
    expect(tools).toEqual([["list_files", {contains: "src", offset: 0}], ["read_file", {path: "src/app.ts", start: 1}]]);
    expect(state.turns).toHaveLength(3);
    expect(state.turns[2]!.input).toContain("export const value = 1;");
    expect(state.turns[0]!.args).toContain("--effort");
    expect(events.some(event => event.includes("route typed source requests"))).toBe(true);
  });

  test("shows the gateway's own refusal and the token rejection in plain words", async () => {
    const {config} = gateway(fake([]), {models: ["haiku"]});
    const client = new ClaudeGatewayClient(config, "opus");
    await expect(client.run(scanOptions())).rejects.toThrow("Host Claude gateway: This gateway does not allow that model");
    const wrong = new ClaudeGatewayClient({...config, token: "x".repeat(40)}, "haiku");
    await expect(wrong.run(scanOptions())).rejects.toThrow("refused the token");
  });
});

describe("gateway mode", () => {
  test("invalid or incomplete configuration fails closed", async () => {
    for (const [url, token] of [
      [undefined, TOKEN], ["", TOKEN], ["http://127.0.0.1:7869", undefined], ["http://127.0.0.1:7869", "short"], ["not a url", TOKEN],
      ["ftp://127.0.0.1:7869", TOKEN], ["http://127.0.0.1:7869/v1", TOKEN], ["http://user:pass@127.0.0.1:7869", TOKEN], ["http://127.0.0.1:7869/?x=1", TOKEN],
    ] as const) {
      delete process.env.OPENHACK_CLAUDE_GATEWAY_URL; delete process.env.OPENHACK_CLAUDE_GATEWAY_TOKEN;
      if (url !== undefined) process.env.OPENHACK_CLAUDE_GATEWAY_URL = url;
      if (token !== undefined) process.env.OPENHACK_CLAUDE_GATEWAY_TOKEN = token;
      expect(() => gatewayConfig()).toThrow(GatewayConfigError);
      expect(() => createClient(settings("claude-code"))).toThrow(GatewayConfigError);
      await expect(requireProvider("claude-code")).rejects.toThrow(GatewayConfigError);
      await expect(listProviderModels("claude-code")).rejects.toThrow(GatewayConfigError);
      const statuses = await providerStatuses(true);
      expect(statuses.every(status => !status.ready)).toBe(true);
    }
    process.env.OPENHACK_CLAUDE_GATEWAY_URL = "http://127.0.0.1:7869";
    process.env.OPENHACK_CLAUDE_GATEWAY_TOKEN = "short";
    try { gatewayConfig(); } catch (error) { expect((error as Error).message).not.toContain("short"); }
  });

  test("refuses every other provider, including for pentests, and lists the gateway's models", async () => {
    const state = fake([]);
    const {config} = gateway(state);
    process.env.OPENHACK_CLAUDE_GATEWAY_URL = config.url.origin;
    process.env.OPENHACK_CLAUDE_GATEWAY_TOKEN = TOKEN;
    for (const provider of ["openai", "anthropic", "morph", "codex", "custom:local"] as const) {
      expect(() => createClient(settings(provider, "model"), {openai: "sk-test", anthropic: "test", morph: "test"})).toThrow("host Claude gateway");
      await expect(requireProvider(provider, {openai: "sk-test"})).rejects.toThrow("host Claude gateway");
      await expect(listProviderModels(provider, {key: "sk-test", request: async () => { throw new Error("must not be called"); }})).rejects.toThrow("host Claude gateway");
    }
    expect(createClient(settings("claude-code"))).toBeInstanceOf(ClaudeGatewayClient);
    await requireProvider("claude-code");
    expect(defaultModel("claude-code")).toBe("sonnet");
    expect((await listProviderModels("claude-code")).map(model => model.id)).toEqual(["sonnet", "opus", "haiku"]);
    const statuses = await providerStatuses(true, {openai: "sk-test"}, [{id: "local", name: "Local", baseUrl: "http://127.0.0.1:1/v1", api: "chat_completions", auth: "none"} as never]);
    expect(statuses.filter(status => status.ready).map(status => status.id)).toEqual(["claude-code"]);
    expect(statuses.find(status => status.id === "openai")?.detail).toContain("host Claude gateway");

    const home = await mkdtemp(join(tmpdir(), "openhack-gateway-home-"));
    try {
      const workspace = new LocalWorkspace({home, listModels: async () => []});
      const pentest = await (workspace as unknown as {pentestModel(): Promise<{ok: boolean; gateway?: boolean; baseUrl?: string}>}).pentestModel();
      expect(pentest).toMatchObject({ok: true, gateway: true, baseUrl: `${config.url.origin}/v1`});
      const view = await workspace.getSettings();
      expect(view.provider).toBe("claude-code");
      expect(view.model).toBe("sonnet");
    } finally { await rm(home, {recursive: true, force: true}); }
    expect(state.turns).toHaveLength(0);
  });
});

describe("gateway token file", () => {
  test("is created owner-only, reused, rotated on request, and refused when others can read it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openhack-gateway-token-"));
    try {
      const path = join(directory, "gateway", "token");
      const first = await gatewayToken(path);
      expect(first.created).toBe(true);
      expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect(await gatewayToken(path)).toEqual({token: first.token, created: false});
      const rotated = await gatewayToken(path, {rotate: true});
      expect(rotated.token).not.toBe(first.token);
      expect((await readFile(path, "utf8")).trim()).toBe(rotated.token);
      if (process.platform !== "win32") {
        await chmod(path, 0o644);
        await expect(gatewayToken(path)).rejects.toThrow("can be read by other users");
        await chmod(path, 0o600);
        await writeFile(path, "not a token");
        await expect(gatewayToken(path)).rejects.toThrow("does not hold a valid token");
      }
    } finally { await rm(directory, {recursive: true, force: true}); }
  });
});
