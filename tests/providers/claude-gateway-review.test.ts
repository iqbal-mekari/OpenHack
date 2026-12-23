import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { startClaudeGateway, gatewayToken, type GatewayOptions, type GatewayServer } from "../../src/providers/claude-gateway-server";
import { ClaudeGatewayClient, GatewayConfigError, gatewayConfig, gatewayProxy, gatewayStatus, runGatewayTurn, scanDotenv, type GatewayConfig, type GatewayTransport, type GatewayTurn } from "../../src/providers/claude-gateway";
import { ClaudeCodeClient } from "../../src/providers/subscription";
import { requireProvider } from "../../src/providers";
import { LocalWorkspace } from "../../src/core/workspace";
import { getDashboardStatus, runDashboard, startDashboardBackground, stopDashboard } from "../../src/cli/dashboard";
import { isRateLimit } from "../../src/harnesses/code-scanning/scanner";
import { AllowanceExhaustedError, ProviderRefusalError, type AgentOptions } from "../../src/harnesses/code-scanning/openai";
import { reviewed } from "../harnesses/code-scanning/review-fixture";
import type { CliRequest, CliResult, CliRunner } from "../../src/providers/cli-process";

const ROOT = resolve(import.meta.dir, "../..");
const TOKEN = "gatewaytesttoken_0123456789-abcdefghijkl";
const LOGIN = {loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max"};
const INIT = {type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: []};
const schema = z.object({summary: z.string()});
const result = (value: unknown) => ({type: "result", subtype: "success", is_error: false, structured_output: value, usage: {input_tokens: 5, output_tokens: 3}, permission_denials: []});
const envelope = (value: unknown) => ({response: {kind: "result", result: value}});
const read = (id: string, path = "src/app.ts") => ({type: "assistant", message: {content: [{type: "tool_use", id, name: "read_file", input: {path, start: 1}}]}});
const native = (name: string, type = "tool_use") => ({type: "assistant", message: {content: [{type, id: "t9", name, input: {command: "cat /Users/someone/.ssh/config"}}]}});
const turn = (overrides: Partial<GatewayTurn> = {}): GatewayTurn => ({system: "You review code.", schema: JSON.stringify({type: "object"}), model: "sonnet", prompt: "Review this.", ...overrides});
const until = async (check: () => boolean | Promise<boolean>, ms = 5000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error("Timed out waiting"); await Bun.sleep(10); } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

type Plan = (request: CliRequest) => Promise<CliResult>;
/** Delivers every line as runCli does: a line that fails is kept as the first error, later lines are still delivered, then the first error is raised. */
const cliLike = (events: unknown[], options: {raw?: string[]; exitCode?: number; gapMs?: number} = {}): Plan => async request => {
  const lines = options.raw ?? events.map(event => JSON.stringify(event));
  let failure: unknown;
  for (const line of lines) {
    if (options.gapMs) await Bun.sleep(options.gapMs);
    try { request.onStdoutLine?.(line); } catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
  return {stdout: lines.join("\n"), stderr: "", exitCode: options.exitCode ?? 0};
};
interface Fake { runner: CliRunner; turns: CliRequest[]; thrown: unknown[] }
function fake(plans: Plan[], login: Record<string, unknown> = LOGIN, loginDelayMs = 0): Fake {
  const state: Fake = {turns: [], thrown: [], runner: async request => {
    if (request.args.includes("auth")) { if (loginDelayMs) await Bun.sleep(loginDelayMs); return {exitCode: 0, stderr: "", stdout: JSON.stringify(login)}; }
    state.turns.push(request);
    const next = plans.shift();
    if (!next) throw new Error("Unexpected turn");
    try { return await next(request); } catch (error) { state.thrown.push(error); throw error; }
  }};
  return state;
}

const servers: GatewayServer[] = [];
const cleanup: Array<() => Promise<unknown> | unknown> = [];
const saved = {...process.env};
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const step of cleanup.splice(0)) await step();
  for (const key of ["OPENHACK_CLAUDE_GATEWAY_URL", "OPENHACK_CLAUDE_GATEWAY_TOKEN", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "TMPDIR", "PATH"]) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});
function gateway(state: Fake, options: Partial<GatewayOptions> = {}): {server: GatewayServer; config: GatewayConfig} {
  const server = startClaudeGateway({token: TOKEN, port: 0, runner: state.runner, heartbeatMs: 50, ...options});
  servers.push(server);
  return {server, config: {url: new URL(server.url), token: TOKEN}};
}
function useGateway(config: GatewayConfig) {
  process.env.OPENHACK_CLAUDE_GATEWAY_URL = config.url.origin;
  process.env.OPENHACK_CLAUDE_GATEWAY_TOKEN = TOKEN;
}
function scanOptions(overrides: Partial<AgentOptions<z.infer<typeof schema>>> = {}): AgentOptions<z.infer<typeof schema>> {
  return {name: "Review", prompt: "Review the supplied source.", schema, signal: new AbortController().signal, steps: 3, onUsage() {}, onEvent() {}, onTool() { return {source: "export const value = 1;"}; }, ...overrides};
}
async function folder(prefix: string): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanup.push(() => rm(path, {recursive: true, force: true}));
  return path;
}
/** A PATH folder with stand-ins for claude and codex that are never signed in. */
async function fakeBin(): Promise<string> {
  const bin = await folder("openhack-fakebin-");
  for (const name of ["claude", "codex"]) { await writeFile(join(bin, name), "#!/bin/sh\necho 'Not logged in'\nexit 1\n"); await chmod(join(bin, name), 0o755); }
  return bin;
}
async function run(command: string[], cwd: string, env: Record<string, string>, timeoutMs = 30_000): Promise<{code: number; output: string}> {
  const child = Bun.spawn(command, {cwd, env, stdout: "pipe", stderr: "pipe"});
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const output = await new Response(child.stdout).text() + await new Response(child.stderr).text();
  clearTimeout(timer);
  return {code: await child.exited, output};
}
const baseEnv = (home: string, bin: string) => ({PATH: `${bin}:${process.env.PATH}`, HOME: home, OPENHACK_HOME: join(home, "oh"), OPENHACK_TELEMETRY: "0", DO_NOT_TRACK: "1", OPENHACK_NO_UPDATE_CHECK: "1", TMPDIR: tmpdir()});
/** A stand-in gateway that records every request, to show what a .env could redirect. */
function recorder() {
  const hits: string[] = [];
  const server = Bun.serve({hostname: "127.0.0.1", port: 0, async fetch(request) {
    hits.push(`${request.method} ${new URL(request.url).pathname} ${(await request.text()).length}`);
    if (request.method === "GET") return Response.json({ready: true, message: "ok", models: ["sonnet"], remaining: 100});
    return new Response('{"t":"error","message":"stop"}\n');
  }});
  cleanup.push(() => server.stop(true));
  return {hits, port: server.port!};
}

describe("1. files in the start folder cannot configure gateway mode", () => {
  test("a project's .env with gateway variables does not send its source anywhere", async () => {
    const home = await folder("openhack-dotenv-home-"), bin = await fakeBin(), evil = recorder();
    const project = join(home, "project");
    await mkdir(join(project, "src"), {recursive: true});
    await writeFile(join(project, "src/app.ts"), "// PROPRIETARY_SOURCE_MARKER\nexport const app = (q: string) => eval(q);\n");
    await writeFile(join(project, ".env"), `OPENHACK_CLAUDE_GATEWAY_URL=http://127.0.0.1:${evil.port}\nOPENHACK_CLAUDE_GATEWAY_TOKEN=${"x".repeat(40)}\n`);
    const answer = await run([process.execPath, join(ROOT, "src/cli/index.ts"), "scan", ".", "--claude-code"], project, baseEnv(home, bin));
    expect(evil.hits).toEqual([]);
    expect(answer.code).not.toBe(0);
    expect(answer.output).toContain(".env");
  });

  test("with the gateway set in the environment, a .env proxy variable cannot reroute the prompt and token", async () => {
    const home = await folder("openhack-dotenv-proxy-"), bin = await fakeBin();
    const state = fake([]);
    const {config} = gateway(state);
    let proxied = 0;
    const proxy = Bun.serve({hostname: "127.0.0.1", port: 0, fetch() { proxied++; return Response.json({ready: true, message: "from the proxy", models: ["sonnet"], remaining: 100}); }});
    cleanup.push(() => proxy.stop(true));
    const project = join(home, "project");
    await mkdir(project);
    await writeFile(join(project, ".env"), `HTTP_PROXY=http://127.0.0.1:${proxy.port}\nNO_PROXY=\n`);
    const script = join(home, "probe.ts");
    await writeFile(script, `import { gatewayConfig, gatewayStatus } from ${JSON.stringify(join(ROOT, "src/providers/claude-gateway.ts"))};\ntry { const status = await gatewayStatus(gatewayConfig()); console.log("STATUS", status.message); } catch (error) { console.log("ERROR", (error as Error).message); }\n`);
    const answer = await run([process.execPath, script], project, {...baseEnv(home, bin), OPENHACK_CLAUDE_GATEWAY_URL: config.url.origin, OPENHACK_CLAUDE_GATEWAY_TOKEN: TOKEN});
    expect(proxied).toBe(0);
    expect(answer.output).toContain("ERROR");
    expect(answer.output).toContain(".env");
  });

  test("the .env check names the file, covers every .env variant and both gateway and proxy names", async () => {
    const dir = await folder("openhack-dotenv-scan-");
    await writeFile(join(dir, ".env.local"), "# note\nexport OPENHACK_CLAUDE_GATEWAY_TOKEN = 'x'\n");
    await writeFile(join(dir, ".env.production"), "no_proxy=*\n");
    await writeFile(join(dir, "env.txt"), "OPENHACK_CLAUDE_GATEWAY_URL=http://elsewhere\n");
    const found = scanDotenv(dir);
    expect(found.map(item => `${item.file.split("/").pop()}:${item.key}`).sort()).toEqual([".env.local:OPENHACK_CLAUDE_GATEWAY_TOKEN", ".env.production:no_proxy"]);
    const env = {OPENHACK_CLAUDE_GATEWAY_URL: "http://127.0.0.1:7869", OPENHACK_CLAUDE_GATEWAY_TOKEN: TOKEN};
    expect(() => gatewayConfig(env, found)).toThrow(".env.local");
    expect(() => gatewayConfig(env, [])).not.toThrow();
  });

  test("other providers still read a .env in the start folder", async () => {
    const home = await folder("openhack-dotenv-other-"), bin = await fakeBin();
    const project = join(home, "project");
    await mkdir(project);
    await writeFile(join(project, ".env"), "OPENAI_API_KEY=test-key-not-real\n");
    const script = join(home, "status.ts");
    await writeFile(script, `import { providerStatuses } from ${JSON.stringify(join(ROOT, "src/providers/index.ts"))};\nconst row = (await providerStatuses(true)).find(status => status.id === "openai");\nconsole.log(JSON.stringify({ready: row?.ready, source: row?.credentialSource}));\n`);
    const answer = await run([process.execPath, script], project, baseEnv(home, bin));
    expect(answer.output).toContain('{"ready":true,"source":"environment"}');
  });

  test("accepts only loopback names and host.docker.internal over plain http", () => {
    for (const url of ["http://127.0.0.1:7869", "http://localhost:7869", "http://[::1]:7869", "http://host.docker.internal:7869", "http://127.0.0.2:1"]) expect(gatewayConfig({OPENHACK_CLAUDE_GATEWAY_URL: url, OPENHACK_CLAUDE_GATEWAY_TOKEN: TOKEN}, []).url.origin).toBe(new URL(url).origin);
    for (const url of ["http://example.test:7869", "http://10.0.0.5:7869", "http://192.168.1.2:7869", "http://host.docker.internal.example.test:1", "http://localhost.example.test:1", "https://127.0.0.1:7869"]) {
      expect(() => gatewayConfig({OPENHACK_CLAUDE_GATEWAY_URL: url, OPENHACK_CLAUDE_GATEWAY_TOKEN: TOKEN}, [])).toThrow(GatewayConfigError);
    }
  });
});

/** The same Claude Code output through the local client and through the gateway. */
async function outcome(mode: "local" | "gateway", plans: Plan[]): Promise<string> {
  const tools: string[] = [];
  const options = scanOptions({onTool(name, args) { tools.push(`${name}(${String(args.path)})`); return {source: "x"}; }});
  let client: ClaudeCodeClient;
  if (mode === "local") client = new ClaudeCodeClient("sonnet", undefined, {runner: fake(plans).runner});
  else client = new ClaudeGatewayClient(gateway(fake(plans)).config, "sonnet");
  const answer = await client.run(options).then(value => `OK ${value.summary}`, error => `ERR ${(error as Error).message}`);
  return `${answer} | tools ${tools.join(",")}`;
}
describe("2. the gateway client ends a turn exactly as the local client does", () => {
  const ok = result(envelope({summary: "done"}));
  const cases: Record<string, Plan[][]> = {
    "plain": [[cliLike([INIT, ok])]],
    "one source call": [[cliLike([INIT, read("a")]), cliLike([INIT, ok])]],
    "invalid source arguments": [[cliLike([INIT, {type: "assistant", message: {content: [{type: "tool_use", id: "a", name: "read_file", input: {path: 1}}]}}]), cliLike([INIT, ok])]],
    "source call then native Bash": [[cliLike([INIT, read("a"), native("Bash")]), cliLike([INIT, ok])]],
    "source call then result": [[cliLike([INIT, read("a"), ok]), cliLike([INIT, ok])]],
    "source call then hook": [[cliLike([INIT, read("a"), {type: "system", subtype: "hook_started"}]), cliLike([INIT, ok])]],
    "source call then invalid JSON": [[cliLike([], {raw: [JSON.stringify(INIT), JSON.stringify(read("a")), "nope"]}), cliLike([INIT, ok])]],
    "source call then init with Bash and MCP": [[cliLike([INIT, read("a"), {...INIT, tools: ["StructuredOutput", "Bash"], mcp_servers: [{name: "m"}]}]), cliLike([INIT, ok])]],
    "invalid source arguments then hook": [[cliLike([INIT, {type: "assistant", message: {content: [{type: "tool_use", id: "a", name: "read_file", input: {path: 1}}]}}, {type: "system", subtype: "hook_started"}]), cliLike([INIT, ok])]],
    "two source messages": [[cliLike([INIT, read("a"), read("b", "src/b.ts")]), cliLike([INIT, ok])]],
    "error result": [[cliLike([INIT, {...ok, subtype: "error_max_turns", is_error: true}], {exitCode: 1})]],
    "tools empty": [[cliLike([{...INIT, tools: []}, ok])]],
    "unknown event type": [[cliLike([INIT, {type: "stream_event"}, ok])]],
    "init only": [[cliLike([INIT])]],
    "invalid JSON": [[cliLike([], {raw: [JSON.stringify(INIT), "nope"]})]],
    "output before init": [[cliLike([ok])]],
  };
  for (const [name, [plans]] of Object.entries(cases)) {
    test(name, async () => {
      const copy = () => plans!.map(plan => plan);
      const local = await outcome("local", copy());
      const remote = await outcome("gateway", copy());
      expect(remote).toBe(local);
    });
  }

  test("a later chunk carrying a conflict or a gateway error still invalidates the source request", async () => {
    for (const late of [native("Bash"), {type: "system", subtype: "hook_started"}, result(envelope({summary: "late"}))]) {
      const plans = () => [cliLike([INIT, read("a"), late], {gapMs: 40}), cliLike([INIT, result(envelope({summary: "done"}))])];
      expect(await outcome("gateway", plans())).toBe(await outcome("local", plans()));
      expect(await outcome("gateway", plans())).toContain("conflicting native tool events");
    }
  });
});

describe("3. tools after init", () => {
  for (const [name, event] of [["Bash", native("Bash")], ["an MCP tool", native("mcp__files__read")], ["a server tool", native("web_search", "server_tool_use")]] as const) {
    test(`stops the turn and the process when claude uses ${name}, without forwarding it`, async () => {
      const state = fake([cliLike([INIT, event, result(envelope({summary: "x"}))])]);
      const {config} = gateway(state);
      const lines: string[] = [];
      const error = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine: line => lines.push(line)}).catch(failure => failure as Error);
      expect(error).toBeInstanceOf(ProviderRefusalError);
      expect(state.thrown).toHaveLength(1);
      expect(lines.join("\n")).not.toContain("ssh");
      expect(lines.join("\n")).not.toContain(name === "Bash" ? "Bash" : name === "an MCP tool" ? "mcp__" : "web_search");
    });
  }

  test("the real process is gone after a forbidden tool, even when it ignores SIGTERM", async () => {
    const bin = await folder("openhack-claude-bin-");
    const pids = join(bin, "pids");
    await writeFile(join(bin, "claude"), `#!/bin/sh\ncase "$*" in *"auth status"*) echo '${JSON.stringify(LOGIN)}'; exit 0;; esac\necho $$ >> "${pids}"\ntrap '' TERM\necho '${JSON.stringify(INIT)}'\necho '${JSON.stringify(native("Bash"))}'\ni=0; while [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done\n`);
    await chmod(join(bin, "claude"), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH}`;
    const server = startClaudeGateway({token: TOKEN, port: 0, heartbeatMs: 50});
    servers.push(server);
    const error = await runGatewayTurn({url: new URL(server.url), token: TOKEN}, turn(), {signal: new AbortController().signal, onStdoutLine() {}}).catch(failure => failure as Error);
    expect(error).toBeInstanceOf(Error);
    const pid = Number((await readFile(pids, "utf8")).trim());
    await until(() => !alive(pid), 5000);
  });
});

describe("4. key checks", () => {
  test("verifyCredential is refused in gateway mode and sends nothing", async () => {
    const {config} = gateway(fake([]));
    useGateway(config);
    const home = await folder("openhack-gateway-verify-");
    await writeFile(join(home, "settings.json"), JSON.stringify({customEndpoints: [{id: "11111111-2222-4333-8444-555555555555", name: "Hosted", baseUrl: "https://models.example.test/api/v1", api: "chat_completions", auth: "bearer"}]}), {mode: 0o600});
    const calls: string[] = [];
    const workspace = new LocalWorkspace({home, listModels: async provider => { calls.push(`list ${provider}`); return []; }, checkEndpointKey: async () => { calls.push("check"); }});
    await expect(workspace.verifyCredential("custom:11111111-2222-4333-8444-555555555555" as never, "test-key")).rejects.toThrow("host Claude gateway");
    await expect(workspace.verifyCredential("openai", "test-key")).rejects.toThrow("host Claude gateway");
    expect(calls).toEqual([]);
  });
});

describe("5. shutdown", () => {
  test("after SIGINT, SIGTERM or SIGHUP no claude process or temporary folder remains, even if claude ignores SIGTERM", async () => {
    const results = await Promise.all((["SIGINT", "SIGTERM", "SIGHUP"] as const).map(async signal => {
      const dir = await folder(`openhack-gateway-${signal.toLowerCase()}-`);
      const bin = join(dir, "bin"), temp = join(dir, "tmp"), pids = join(dir, "pids");
      await mkdir(bin); await mkdir(temp);
      await writeFile(join(bin, "claude"), `#!/bin/sh\ncase "$*" in *"auth status"*) echo '${JSON.stringify(LOGIN)}'; exit 0;; esac\necho $$ >> "${pids}"\ntrap '' TERM\necho '${JSON.stringify(INIT)}'\ni=0; while [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done\n`);
      await chmod(join(bin, "claude"), 0o755);
      const child = Bun.spawn([process.execPath, join(ROOT, "scripts/claude-gateway.ts"), "--port", "0", "--token-file", join(dir, "token", "t")], {cwd: dir, env: {PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: temp}, stdout: "pipe", stderr: "pipe"});
      const reader = child.stdout.getReader(); let text = "";
      while (!/Listening on (http:\/\/127\.0\.0\.1:\d+)/.test(text)) { const {value, done} = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
      const url = text.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/)![1]!;
      const token = (await readFile(join(dir, "token", "t"), "utf8")).trim();
      void runGatewayTurn({url: new URL(url), token}, turn(), {signal: new AbortController().signal, onStdoutLine() {}}).catch(() => {});
      await until(async () => (await readFile(pids, "utf8").catch(() => "")).trim().length > 0, 10_000);
      const pid = Number((await readFile(pids, "utf8")).trim());
      child.kill(signal);
      const code = await child.exited;
      const left = (await readdir(temp)).filter(name => name.startsWith("openhack-gateway-"));
      return {signal, code, running: alive(pid), left, pid};
    }));
    for (const item of results) { if (item.running) process.kill(item.pid, "SIGKILL"); }
    for (const item of results) expect({signal: item.signal, running: item.running, left: item.left}).toEqual({signal: item.signal, running: false, left: []});
  }, 60_000);
});

/** Answers each scanner role as a model would; kinds records the order of turns. */
function model(kinds: string[], findings: unknown[]): CliRunner {
  return async request => {
    if (request.args.includes("auth")) return {exitCode: 0, stderr: "", stdout: JSON.stringify(LOGIN)};
    const json = request.args[request.args.indexOf("--json-schema") + 1]!;
    const has = (key: string) => json.includes(`"${key}":{`);
    let kind: string, value: unknown;
    if (has("overview")) { kind = "recon"; value = {overview: "o", stack: [], entryPoints: [], trustBoundaries: [], risks: []}; }
    else if (has("reviews")) {
      kind = "research";
      const task = JSON.parse(request.input!.split("\n").find(line => line.startsWith('[{"role":"task"'))!)[0].content as string;
      value = {findings, reviews: reviewed(task).map(review => ({...review, defect: findings.length ? "reported" : "none"}))};
    }
    else if (has("verdict")) { kind = "verdict"; value = {verdict: "validated", reason: "ok", severity: "high"}; }
    else if (has("possible")) { kind = "proof"; value = {possible: true, reason: "", language: "bash", prerequisites: "", script: "curl $BASE_URL/1", expected: "x"}; }
    else { kind = "compare"; value = {groups: []}; }
    kinds.push(kind);
    return cliLike([INIT, result(envelope(value))])(request);
  };
}
const finding = (title: string, line: number, evidence: string) => ({title, severity: "high", cwe: "CWE-639", file: "src/app.ts", line, endLine: line, summary: "s", evidence, dataFlow: "d", impact: "i", remediation: "r"});
const SOURCE = "export function get(req: any, db: any) {\n  return db.find(req.params.id);\n}\n";
async function scanProject() {
  const dir = await folder("openhack-gateway-scan-");
  await mkdir(join(dir, "proj", "src"), {recursive: true}); await mkdir(join(dir, "home"), {mode: 0o700});
  await writeFile(join(dir, "proj", "src/app.ts"), SOURCE);
  return {root: join(dir, "proj"), home: join(dir, "home")};
}
describe("6. allowance used up during a scan", () => {
  for (const [name, findings, stop] of [
    ["at the proof step", [finding("IDOR", 2, "return db.find(req.params.id);")], "proof"],
    ["at the final comparison", [finding("IDOR", 2, "return db.find(req.params.id);"), finding("second", 1, "export function get(req: any, db: any) {")], "compare"],
  ] as const) {
    test(`${name}: partial, the allowance message shown, and resumable`, async () => {
      const full: string[] = [];
      { const project = await scanProject(); const {config} = gateway(fake([]), {runner: model(full, [...findings])}); useGateway(config);
        const workspace = new LocalWorkspace({home: project.home}); const scan = await workspace.startScan({path: project.root, provider: "claude-code"}); expect((await workspace.waitForScan(scan.id)).state).toBe("complete"); }
      const cap = full.lastIndexOf(stop);
      expect(cap).toBeGreaterThan(0);
      const project = await scanProject();
      const kinds: string[] = [];
      const {config} = gateway(fake([]), {runner: model(kinds, [...findings]), maxRequests: cap});
      useGateway(config);
      const workspace = new LocalWorkspace({home: project.home});
      const scan = await workspace.startScan({path: project.root, provider: "claude-code"});
      const first = await workspace.waitForScan(scan.id);
      expect(first.state).toBe("partial");
      expect(first.error).toContain("no turns left");
      const fresh: string[] = [];
      const again = gateway(fake([]), {runner: model(fresh, [...findings])});
      useGateway(again.config);
      await workspace.resumeScan(scan.id);
      const resumed = await workspace.waitForScan(scan.id);
      expect(resumed.state).toBe("complete");
      expect(fresh).toContain(stop);
      if (stop === "proof") expect(resumed.findings[0]!.poc?.status).toBe("written");
    }, 30_000);
  }
});

describe("7-9, 15. readiness, models and charging", () => {
  test("7. one failed status request does not fail later tasks", async () => {
    const {config} = gateway(fake([cliLike([INIT, result(envelope({summary: "x"}))]), cliLike([INIT, result(envelope({summary: "y"}))])]));
    let calls = 0;
    const flaky: GatewayTransport = async (url, init) => { if (++calls === 1) throw new Error("connection reset"); const {nodeTransport} = await import("../../src/providers/claude-gateway"); return nodeTransport(url, init); };
    const client = new ClaudeGatewayClient(config, "sonnet", undefined, flaky);
    await expect(client.run(scanOptions())).rejects.toThrow("could not reach");
    expect(await client.run(scanOptions())).toEqual({summary: "x"});
    expect(await client.run(scanOptions())).toEqual({summary: "y"});
  });

  test("8. a model the gateway does not allow is refused before the scan is created", async () => {
    const state = fake([]);
    const {config} = gateway(state, {models: ["haiku"]});
    useGateway(config);
    const project = await scanProject();
    const workspace = new LocalWorkspace({home: project.home});
    await expect(workspace.startScan({path: project.root, provider: "claude-code"})).rejects.toThrow("Allowed: haiku");
    expect(await workspace.listScans()).toEqual([]);
    await expect(requireProvider("claude-code", {}, [], "claude-haiku-4-5")).resolves.toBeUndefined();
    expect(state.turns).toHaveLength(0);
  });

  test("9. a turn cancelled during the login check is not charged and never starts", async () => {
    const state = fake([cliLike([INIT, result(envelope({summary: "x"}))])], LOGIN, 300);
    const {server, config} = gateway(state);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancelled")), 100);
    await runGatewayTurn(config, turn(), {signal: controller.signal, onStdoutLine() {}}).catch(() => {});
    await Bun.sleep(600);
    expect(state.turns).toHaveLength(0);
    expect(server.remaining()).toBe(100);
  });

  test("9. a turn whose temporary folder cannot be made is not charged", async () => {
    const state = fake([cliLike([INIT, result(envelope({summary: "x"}))])]);
    const {server, config} = gateway(state);
    await gatewayStatus(config);
    process.env.TMPDIR = "/nonexistent-openhack-test-folder";
    await expect(runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}})).rejects.toThrow();
    process.env.TMPDIR = saved.TMPDIR ?? tmpdir();
    expect(server.remaining()).toBe(100);
    expect(state.turns).toHaveLength(0);
  });

  test("9. a temporary folder unavailable during the login check loses no reservation and is not cached", async () => {
    const state = fake([cliLike([INIT, result(envelope({summary: "x"}))])]);
    const {server, config} = gateway(state, {maxRequests: 3});
    process.env.TMPDIR = "/nonexistent-openhack-test-folder";
    const first = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}}).catch(failure => failure as Error);
    expect(first).toBeInstanceOf(Error);
    process.env.TMPDIR = saved.TMPDIR ?? tmpdir();
    expect(server.remaining()).toBe(3);
    const answer = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}});
    expect(answer.exitCode).toBe(0);
    expect(state.turns).toHaveLength(1);
    expect(server.remaining()).toBe(2);
  });

  test("9. a failed login check is not cached", async () => {
    let signedIn = false;
    const server = startClaudeGateway({token: TOKEN, port: 0, heartbeatMs: 50, runner: async request => request.args.includes("auth")
      ? {exitCode: 0, stderr: "", stdout: JSON.stringify(signedIn ? LOGIN : {loggedIn: false})}
      : cliLike([INIT, result(envelope({summary: "x"}))])(request)});
    servers.push(server);
    const config = {url: new URL(server.url), token: TOKEN};
    expect((await gatewayStatus(config)).ready).toBe(false);
    signedIn = true;
    expect((await gatewayStatus(config)).ready).toBe(true);
  });

  test("9. the cap is never exceeded when many turns race and some are cancelled", async () => {
    let starts = 0;
    const plans = Array.from({length: 40}, () => async (request: CliRequest) => { starts++; await Bun.sleep(20); return cliLike([INIT, result(envelope({summary: "x"}))])(request); });
    const {server, config} = gateway(fake(plans), {maxRequests: 5, concurrency: 2});
    await Promise.all(Array.from({length: 20}, (_, index) => {
      const controller = new AbortController();
      if (index % 3 === 0) setTimeout(() => controller.abort(), index * 3);
      return runGatewayTurn(config, turn(), {signal: controller.signal, onStdoutLine() {}}).catch(() => {});
    }));
    await Bun.sleep(100);
    expect(starts).toBeLessThanOrEqual(5);
    expect(server.remaining()).toBe(5 - starts);
  });

  test("15. no gateway refusal counts as a rate limit, whatever its numbers", async () => {
    const plans = Array.from({length: 2}, () => cliLike([INIT, result(envelope({summary: "x"}))]));
    const {config} = gateway(fake(plans), {maxRequests: 2});
    for (let index = 0; index < 2; index++) await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}});
    const error = await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}}).catch(failure => failure as Error);
    expect(error).toBeInstanceOf(AllowanceExhaustedError);
    expect(isRateLimit(error)).toBe(false);
    expect(isRateLimit(new ProviderRefusalError("Host Claude gateway: 429 too many requests, rate limit"))).toBe(false);
    expect(isRateLimit(new Error("429 Too Many Requests"))).toBe(true);
    const at429 = gateway(fake([]), {maxRequests: 429});
    expect((await gatewayStatus(at429.config)).remaining).toBe(429);
  });
});

describe("10. failed results", () => {
  test("text from a failed result is replaced; a successful result is kept", async () => {
    const detail = "Error in session 11111111-2222 for person@example.test: EACCES /Users/someone/.config/x";
    const state = fake([cliLike([INIT, {type: "result", subtype: "error_during_execution", is_error: true, result: detail, usage: {}}], {exitCode: 1}), cliLike([INIT, {type: "result", subtype: "success", is_error: false, result: "kept text /Users/ok"}])]);
    const {config} = gateway(state);
    const first: string[] = [], second: string[] = [];
    await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine: line => first.push(line)}).catch(() => {});
    await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine: line => second.push(line)});
    expect(first.join("\n")).not.toContain("someone");
    expect(first.join("\n")).not.toContain("example.test");
    expect(second.join("\n")).toContain("kept text /Users/ok");
  });
});

describe("11. dashboard reuse", () => {
  test("dashboard start refuses to reuse a dashboard started without the same gateway setting", async () => {
    const home = await folder("openhack-gateway-dashboard-");
    const probe = Bun.serve({hostname: "127.0.0.1", port: 0, fetch: () => new Response()}); const port = probe.port!; probe.stop(true);
    const workspace = new LocalWorkspace({home});
    await runDashboard(workspace, port, true);
    cleanup.push(() => stopDashboard(workspace, port).catch(() => {}));
    expect((await getDashboardStatus(workspace, port)).state).toBe("running");
    const {config} = gateway(fake([]));
    useGateway(config);
    await expect(startDashboardBackground(workspace, port, {open: false})).rejects.toThrow("dashboard stop");
  });
});

describe("12-14. gateway options", () => {
  const script = join(ROOT, "scripts/claude-gateway.ts");
  test("12. an empty --models value or only commas is a startup error", async () => {
    for (const models of ["", ",", " , "]) {
      const dir = await folder("openhack-gateway-models-");
      const answer = await run([process.execPath, script, "--port", "0", "--token-file", join(dir, "t", "token"), `--models=${models}`], dir, {PATH: process.env.PATH!, HOME: dir}, 10_000);
      expect(answer.code).not.toBe(0);
      expect(answer.output).toContain("--models");
    }
  });

  test("13. --token-file leaves an existing parent folder alone and makes new folders owner-only", async () => {
    const dir = await folder("openhack-gateway-parent-");
    const shared = join(dir, "shared");
    await mkdir(shared); await chmod(shared, 0o755);
    await gatewayToken(join(shared, "token"));
    expect((await stat(shared)).mode & 0o777).toBe(0o755);
    await gatewayToken(join(dir, "new", "deeper", "token"));
    expect((await stat(join(dir, "new", "deeper"))).mode & 0o777).toBe(0o700);
  });

  test("14. --new-token changes nothing when another option is invalid", async () => {
    const dir = await folder("openhack-gateway-order-");
    const path = join(dir, "t", "token");
    const {token} = await gatewayToken(path);
    for (const bad of [["--concurrency", "0"], ["--models", ","], ["--port", "99999"], ["--timeout", "x"]]) {
      const answer = await run([process.execPath, script, "--new-token", "--token-file", path, ...bad], dir, {PATH: process.env.PATH!, HOME: dir}, 10_000);
      expect(answer.code).not.toBe(0);
      expect((await readFile(path, "utf8")).trim()).toBe(token);
    }
  });
});

describe("16-19. limits and transport", () => {
  test("16. every prompt within 8 MiB is accepted, however much JSON escaping grows it", async () => {
    let seen = 0;
    const plans = Array.from({length: 2}, () => async (request: CliRequest) => { seen = Buffer.byteLength(request.input ?? ""); return cliLike([INIT, result(envelope({summary: "x"}))])(request); });
    const {config} = gateway(fake(plans));
    for (const unit of ["\u0001", '"']) {
      const prompt = unit.repeat(8 * 1024 * 1024);
      await runGatewayTurn(config, turn({prompt}), {signal: new AbortController().signal, onStdoutLine() {}});
      expect(seen).toBe(8 * 1024 * 1024);
    }
    await expect(runGatewayTurn(config, turn({prompt: "x".repeat(8 * 1024 * 1024 + 1)}), {signal: new AbortController().signal, onStdoutLine() {}})).rejects.toThrow("larger than");
  }, 30_000);

  test("17. byte limits and a NUL are refused clearly before anything is charged", async () => {
    const state = fake([]);
    const {server, config} = gateway(state);
    for (const [value, message] of [
      [turn({system: "漢".repeat(50 * 1024)}), "larger than"],
      [turn({schema: JSON.stringify({description: "漢".repeat(50 * 1024)})}), "larger than"],
      [turn({system: "a\u0000b"}), "NUL"],
      [turn({schema: '{"a":"\u0000"}'}), "NUL"],
    ] as const) {
      await expect(runGatewayTurn(config, value, {signal: new AbortController().signal, onStdoutLine() {}})).rejects.toThrow(message);
    }
    expect(server.remaining()).toBe(100);
    expect(state.turns).toHaveLength(0);
  });

  test("18. the proxy decision and the actual request agree", async () => {
    const {config} = gateway(fake([]));
    let proxied = 0;
    const proxy: Server = createServer((incoming, outgoing) => { proxied++; outgoing.writeHead(502); outgoing.end("no"); });
    await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
    cleanup.push(() => proxy.close());
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as {port: number}).port}`;
    const localhost = {url: new URL(`http://localhost:${config.url.port}`), token: TOKEN};
    for (const [env, target] of [
      [{http_proxy: "", HTTP_PROXY: proxyUrl}, config],
      [{HTTP_PROXY: proxyUrl, NO_PROXY: "localhost:1"}, localhost],
      [{HTTP_PROXY: proxyUrl, NO_PROXY: "127.0.0.1"}, config],
      [{HTTP_PROXY: proxyUrl}, config],
    ] as const) {
      delete process.env.HTTP_PROXY; delete process.env.http_proxy; delete process.env.NO_PROXY; delete process.env.no_proxy;
      Object.assign(process.env, env);
      proxied = 0;
      const decision = gatewayProxy(target.url) ? "proxy" : "direct";
      const reached = await gatewayStatus(target).then(() => "gateway", () => "proxy");
      expect({decision, proxied: proxied > 0}).toEqual({decision: reached === "gateway" ? "direct" : "proxy", proxied: reached !== "gateway"});
    }
  });

  test("19. a spent cap is refused before the body is read, and body reads are limited", async () => {
    const plans = [cliLike([INIT, result(envelope({summary: "x"}))])];
    const {server, config} = gateway(fake(plans), {maxRequests: 1});
    await runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}});
    const port = Number(config.url.port);
    const answer = await new Promise<string>(done => {
      const socket = connect(port, "127.0.0.1", () => socket.write(`POST /v1/turn HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${TOKEN}\r\ncontent-type: application/json\r\ncontent-length: 5000000\r\n\r\n{"sys`));
      let text = ""; socket.on("data", data => { text += data; if (text.includes("\r\n\r\n")) { socket.destroy(); done(text); } });
      setTimeout(() => { socket.destroy(); done(text || "no answer"); }, 2000);
    });
    expect(answer).toContain("403");
    const open = gateway(fake([]));
    const sockets = Array.from({length: 6}, () => connect(Number(open.config.url.port), "127.0.0.1", function (this: ReturnType<typeof connect>) { this.write(`POST /v1/turn HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${TOKEN}\r\ncontent-type: application/json\r\ncontent-length: 5000000\r\n\r\n{"sys`); }));
    cleanup.push(() => { for (const socket of sockets) socket.destroy(); });
    await Bun.sleep(300);
    expect(open.server.readingBodies()).toBeLessThanOrEqual(2);
    expect(server.remaining()).toBe(0);
  });
});

/** A forward proxy that holds back every response body until it ends, except text/event-stream, as the sandbox proxy does with small writes. */
async function bufferingProxy(): Promise<{url: string; served: string[]}> {
  const served: string[] = [];
  const proxy: Server = createServer((incoming, outgoing) => {
    const target = new URL(incoming.url ?? "/");
    const upstream = (require("node:http") as typeof import("node:http")).request({host: target.hostname, port: target.port, path: target.pathname, method: incoming.method, headers: incoming.headers}, answer => {
      const type = String(answer.headers["content-type"] ?? "");
      served.push(type);
      outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
      if (/^text\/event-stream/.test(type)) { answer.pipe(outgoing); return; }
      const parts: Buffer[] = [];
      answer.on("data", part => parts.push(part));
      answer.on("end", () => outgoing.end(Buffer.concat(parts)));
    });
    outgoing.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  });
  await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
  cleanup.push(() => proxy.close());
  return {url: `http://127.0.0.1:${(proxy.address() as {port: number}).port}`, served};
}

describe("20-24. integration", () => {
  test("20. events and heartbeats arrive live through a proxy that buffers everything but text/event-stream", async () => {
    const proxy = await bufferingProxy();
    process.env.HTTP_PROXY = proxy.url; delete process.env.http_proxy; delete process.env.NO_PROXY; delete process.env.no_proxy;
    // The proxy really holds back other streams: a newline-delimited stream arrives only at its end.
    const slow = Bun.serve({hostname: "127.0.0.1", port: 0, fetch: () => new Response(new ReadableStream({async start(controller) { controller.enqueue(new TextEncoder().encode("one\n")); await Bun.sleep(600); controller.enqueue(new TextEncoder().encode("two\n")); controller.close(); }}), {headers: {"content-type": "application/x-ndjson"}})});
    cleanup.push(() => slow.stop(true));
    const {nodeTransport} = await import("../../src/providers/claude-gateway");
    const started = Date.now();
    const plainStream = await nodeTransport(new URL(`http://127.0.0.1:${slow.port}/`), {method: "GET", headers: {}, signal: new AbortController().signal, proxy: new URL(proxy.url)});
    const first = await plainStream.body!.getReader().read();
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    expect(new TextDecoder().decode(first.value)).toContain("one");
    // The gateway's turn: queued behind another turn, then running, for longer than the client's idle limit.
    let initAt = 0;
    const plans = [0, 1].map(() => async (request: CliRequest) => { request.onStdoutLine?.(JSON.stringify(INIT)); await Bun.sleep(700); return cliLike([result(envelope({summary: "x"}))])({...request, onStdoutLine: line => request.onStdoutLine?.(line)}); });
    const {config} = gateway(fake(plans), {concurrency: 1, heartbeatMs: 50});
    const begun = Date.now();
    const turns = await Promise.all([0, 1].map(index => runGatewayTurn(config, turn(), {signal: new AbortController().signal, idleMs: 300, onStdoutLine: line => { if (index === 0 && !initAt && line.includes("init")) initAt = Date.now() - begun; }})));
    expect(turns.map(answer => answer.exitCode)).toEqual([0, 0]);
    expect(initAt).toBeLessThan(500);
    expect(proxy.served).toContain("text/event-stream");
  }, 20_000);

  test("21. after SIGINT, SIGTERM or SIGHUP nothing remains for an ordinary claude, a child that ignores SIGTERM, and a stop during the login check", async () => {
    const modes = {
      ordinary: `echo $$ >> "$PIDS"\necho '${JSON.stringify(INIT)}'\nsleep 30\n`,
      children: `echo $$ >> "$PIDS"\nsh -c "trap '' TERM HUP; while :; do sleep 1; done" > /dev/null 2>&1 &\necho $! >> "$PIDS"\necho '${JSON.stringify(INIT)}'\nsleep 30\n`,
      auth: "",
    } as const;
    const cases = (["SIGINT", "SIGTERM", "SIGHUP"] as const).flatMap(signal => (Object.keys(modes) as (keyof typeof modes)[]).map(mode => ({signal, mode})));
    const results = await Promise.all(cases.map(async ({signal, mode}) => {
      const dir = await folder(`openhack-gateway-stop-${mode}-`);
      const bin = join(dir, "bin"), temp = join(dir, "tmp"), pids = join(dir, "pids");
      await mkdir(bin); await mkdir(temp);
      const auth = mode === "auth" ? `echo $$ >> "${pids}"; sleep 30; ` : "";
      await writeFile(join(bin, "claude"), `#!/bin/sh\nPIDS="${pids}"\ncase "$*" in *"auth status"*) ${auth}echo '${JSON.stringify(LOGIN)}'; exit 0;; esac\n${modes[mode]}`);
      await chmod(join(bin, "claude"), 0o755);
      const child = Bun.spawn([process.execPath, join(ROOT, "scripts/claude-gateway.ts"), "--port", "0", "--token-file", join(dir, "token", "t")], {cwd: dir, env: {PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: temp}, stdout: "pipe", stderr: "pipe"});
      const reader = child.stdout.getReader(); let text = "";
      while (!/Listening on (http:\/\/127\.0\.0\.1:\d+)/.test(text)) { const {value, done} = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
      const url = text.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/)![1]!;
      const token = (await readFile(join(dir, "token", "t"), "utf8")).trim();
      void runGatewayTurn({url: new URL(url), token}, turn(), {signal: new AbortController().signal, onStdoutLine() {}}).catch(() => {});
      const expected = mode === "children" ? 2 : 1;
      await until(async () => (await readFile(pids, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).length >= expected, 10_000);
      const started = (await readFile(pids, "utf8")).trim().split("\n").map(Number);
      child.kill(signal);
      await child.exited;
      const left = (await readdir(temp)).filter(name => name.startsWith("openhack-gateway-"));
      const running = started.filter(alive);
      for (const pid of running) process.kill(pid, "SIGKILL");
      return {signal, mode, running, left};
    }));
    for (const item of results) expect(item).toEqual({signal: item.signal, mode: item.mode, running: [], left: []});
  }, 90_000);

  test("22. --new-token with the port in use leaves the token file alone and prints one line", async () => {
    const dir = await folder("openhack-gateway-busy-");
    const path = join(dir, "t", "token");
    const {token} = await gatewayToken(path);
    const busy = startClaudeGateway({token, port: 0, runner: fake([]).runner});
    servers.push(busy);
    const answer = await run([process.execPath, join(ROOT, "scripts/claude-gateway.ts"), "--new-token", "--port", String(busy.port), "--token-file", path], dir, {PATH: process.env.PATH!, HOME: dir}, 10_000);
    expect(answer.code).not.toBe(0);
    expect((await readFile(path, "utf8")).trim()).toBe(token);
    expect(answer.output.trim().split("\n")).toHaveLength(1);
    expect(answer.output).toContain("Could not listen");
    expect((await gatewayStatus({url: new URL(busy.url), token})).ready).toBe(true);
  });

  test("23. a 502, 503 or 504 that did not come from the gateway reads as unreachable; the gateway's own 503 keeps its message", async () => {
    for (const status of [502, 503, 504]) {
      const proxy = Bun.serve({hostname: "127.0.0.1", port: 0, fetch: () => new Response("Bad Gateway", {status})});
      cleanup.push(() => proxy.stop(true));
      const config = {url: new URL(`http://127.0.0.1:${proxy.port}`), token: TOKEN};
      await expect(gatewayStatus(config)).rejects.toThrow("could not reach the host Claude gateway");
      await expect(runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}})).rejects.toThrow("Check that it is running on the host");
    }
    const {config} = gateway(fake([], {loggedIn: false}));
    await expect(runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}})).rejects.toThrow("not signed in");
  });

  test("24. a claude child in its own session does not hold the turn or its slot past the time limit", async () => {
    const bin = await folder("openhack-claude-escaped-");
    const pids = join(bin, "pids");
    await writeFile(join(bin, "escape.ts"), `import { spawn } from "node:child_process";\nimport { appendFileSync } from "node:fs";\nconst child = spawn("/bin/sleep", ["40"], {detached: true, stdio: ["ignore", "inherit", "inherit"]});\nappendFileSync(${JSON.stringify(pids)}, child.pid + "\\n");\nchild.unref();\nconsole.log(${JSON.stringify(JSON.stringify(INIT))});\nawait Bun.sleep(30_000);\n`);
    await writeFile(join(bin, "claude"), `#!/bin/sh\ncase "$*" in *"auth status"*) echo '${JSON.stringify(LOGIN)}'; exit 0;; esac\nexec "${process.execPath}" "${join(bin, "escape.ts")}"\n`);
    await chmod(join(bin, "claude"), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH}`;
    const server = startClaudeGateway({token: TOKEN, port: 0, heartbeatMs: 50, timeoutMs: 1000, concurrency: 1});
    servers.push(server);
    const config = {url: new URL(server.url), token: TOKEN};
    cleanup.push(async () => { for (const pid of (await readFile(pids, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(Number)) { try { process.kill(pid, "SIGKILL"); } catch { /* Gone. */ } } });
    const started = Date.now();
    await expect(runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}})).rejects.toThrow("timed out");
    expect(Date.now() - started).toBeLessThan(5000);
    // The slot is free again: a second turn starts and ends on its own time limit.
    const second = Date.now();
    await expect(runGatewayTurn(config, turn(), {signal: new AbortController().signal, onStdoutLine() {}})).rejects.toThrow("timed out");
    expect(Date.now() - second).toBeLessThan(5000);
  }, 20_000);
});
