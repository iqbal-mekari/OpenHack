import { join } from "node:path";
import { parseArgs } from "node:util";
import { dataHome } from "../src/core/files";
import { GATEWAY_DEFAULT_MODELS } from "../src/providers/claude-gateway";
import { GATEWAY_DEFAULTS, prepareGatewayToken, startClaudeGateway, type GatewayServer } from "../src/providers/claude-gateway-server";

// Starts the host Claude gateway: bun run claude-gateway [options]. For one person's own
// use with their own Claude login, from their own sandbox. It must not serve other people.
const usage = `Usage: bun run claude-gateway [options]

Runs this machine's Claude Code for an OpenHack that runs in a sandbox without its own login.
Listens on 127.0.0.1 only and needs the token from the token file.

Options:
  --port N            Port to listen on, or 0 for any free port (default ${GATEWAY_DEFAULTS.port})
  --max-requests N    Turns allowed before the gateway must be restarted (default ${GATEWAY_DEFAULTS.maxRequests})
  --concurrency N     Turns run at once; the rest wait (default ${GATEWAY_DEFAULTS.concurrency})
  --timeout SECONDS   Longest one turn may run (default ${GATEWAY_DEFAULTS.timeoutMs / 1000})
  --models LIST       Allowed model names, comma-separated (default ${GATEWAY_DEFAULT_MODELS.join(",")})
  --token-file PATH   Owner-only token file (default <OpenHack data folder>/claude-gateway/token)
  --new-token         Replace the token before starting
  --help              Show this help`;

/** Startup problems are reported in one line, without a stack trace. */
function fail(error: unknown): never {
  console.error(`[claude-gateway] ${error instanceof Error ? error.message : "The gateway could not start."}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const {values} = parseArgs({options: {
    port: {type: "string"}, "max-requests": {type: "string"}, concurrency: {type: "string"}, timeout: {type: "string"},
    models: {type: "string"}, "token-file": {type: "string"}, "new-token": {type: "boolean"}, help: {type: "boolean"},
  }, strict: true, allowPositionals: false});
  if (values.help) { console.log(usage); return; }
  const whole = (name: string, raw: string | undefined, fallback: number, min: number, max: number): number => {
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`--${name} must be a whole number from ${min} to ${max}.`);
    return Number(raw);
  };
  // Every option is checked before the token file is touched, so a bad option never replaces the token.
  const port = whole("port", values.port, GATEWAY_DEFAULTS.port, 0, 65_535);
  const maxRequests = whole("max-requests", values["max-requests"], GATEWAY_DEFAULTS.maxRequests, 1, 100_000);
  const concurrency = whole("concurrency", values.concurrency, GATEWAY_DEFAULTS.concurrency, 1, 32);
  const timeoutMs = whole("timeout", values.timeout, GATEWAY_DEFAULTS.timeoutMs / 1000, 1, 3600) * 1000;
  const models = values.models === undefined ? [...GATEWAY_DEFAULT_MODELS] : values.models.split(",").map(model => model.trim()).filter(Boolean);
  if (!models.length) throw new Error("--models needs at least one model name, such as sonnet.");
  if (models.some(model => !/^[a-z][a-z0-9-]{0,30}$/.test(model))) throw new Error("--models takes short lowercase names such as sonnet,opus.");
  const tokenFile = values["token-file"] ?? join(dataHome(), "claude-gateway", "token");
  const {token, created, save} = await prepareGatewayToken(tokenFile, {rotate: values["new-token"]});
  let gateway: GatewayServer;
  try { gateway = startClaudeGateway({token, port, maxRequests, concurrency, timeoutMs, models, log: line => console.log(`[claude-gateway] ${line}`)}); }
  catch { throw new Error(`Could not listen on 127.0.0.1:${port}. Is another gateway already running there? The token file was not changed.`); }
  // A new token is written only now that the port is ours, so a failed start never locks out a running gateway.
  try { await save(); } catch (error) { await gateway.stop(); throw error; }
  console.log(`[claude-gateway] Listening on ${gateway.url} (loopback only).`);
  console.log(`[claude-gateway] Token file: ${tokenFile}${created ? " (new token)" : ""}. Give its contents to the sandbox as OPENHACK_CLAUDE_GATEWAY_TOKEN; the token is not printed.`);
  console.log(`[claude-gateway] Limits: ${maxRequests} turns per run, ${concurrency} at once, ${timeoutMs / 1000} s per turn. Models: ${models.join(", ")}.`);

  // Exit only once every claude process has exited (runCli escalates to SIGKILL) and its temporary folder is gone, within a bounded wait.
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[claude-gateway] ${signal}: stopping running turns.`);
    setTimeout(() => { console.error("[claude-gateway] Running turns did not stop in time."); process.exit(1); }, 20_000).unref();
    void gateway.stop().then(() => process.exit(0), () => process.exit(1));
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => shutdown(signal));
}

await main().catch(fail);
