import { join } from "node:path";
import { parseArgs } from "node:util";
import { dataHome } from "../src/core/files";
import { GATEWAY_DEFAULT_MODELS } from "../src/providers/claude-gateway";
import { GATEWAY_DEFAULTS, gatewayToken, startClaudeGateway } from "../src/providers/claude-gateway-server";

// Starts the host Claude gateway: bun run claude-gateway [options]. For one person's own
// use with their own Claude login, from their own sandbox. It must not serve other people.
const usage = `Usage: bun run claude-gateway [options]

Runs this machine's Claude Code for an OpenHack that runs in a sandbox without its own login.
Listens on 127.0.0.1 only and needs the token from the token file.

Options:
  --port N            Port to listen on (default ${GATEWAY_DEFAULTS.port})
  --max-requests N    Turns allowed before the gateway must be restarted (default ${GATEWAY_DEFAULTS.maxRequests})
  --concurrency N     Turns run at once; the rest wait (default ${GATEWAY_DEFAULTS.concurrency})
  --timeout SECONDS   Longest one turn may run (default ${GATEWAY_DEFAULTS.timeoutMs / 1000})
  --models LIST       Allowed model names, comma-separated (default ${GATEWAY_DEFAULT_MODELS.join(",")})
  --token-file PATH   Owner-only token file (default <OpenHack data folder>/claude-gateway/token)
  --new-token         Replace the token before starting
  --help              Show this help`;

const {values} = parseArgs({options: {
  port: {type: "string"}, "max-requests": {type: "string"}, concurrency: {type: "string"}, timeout: {type: "string"},
  models: {type: "string"}, "token-file": {type: "string"}, "new-token": {type: "boolean"}, help: {type: "boolean"},
}, strict: true, allowPositionals: false});
if (values.help) { console.log(usage); process.exit(0); }

const whole = (name: string, raw: string | undefined, fallback: number, max: number): number => {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max) throw new Error(`--${name} must be a whole number from 1 to ${max}.`);
  return Number(raw);
};
const tokenFile = values["token-file"] ?? join(dataHome(), "claude-gateway", "token");
const {token, created} = await gatewayToken(tokenFile, {rotate: values["new-token"]});
const models = values.models?.split(",").map(model => model.trim()).filter(Boolean);
const maxRequests = whole("max-requests", values["max-requests"], GATEWAY_DEFAULTS.maxRequests, 100_000);
const concurrency = whole("concurrency", values.concurrency, GATEWAY_DEFAULTS.concurrency, 32);
const timeoutMs = whole("timeout", values.timeout, GATEWAY_DEFAULTS.timeoutMs / 1000, 3600) * 1000;
const gateway = startClaudeGateway({
  token, port: whole("port", values.port, GATEWAY_DEFAULTS.port, 65_535), maxRequests, concurrency, timeoutMs,
  ...(models?.length ? {models} : {}),
  log: line => console.log(`[claude-gateway] ${line}`),
});
console.log(`[claude-gateway] Listening on ${gateway.url} (loopback only).`);
console.log(`[claude-gateway] Token file: ${tokenFile}${created ? " (new token)" : ""}. Give its contents to the sandbox as OPENHACK_CLAUDE_GATEWAY_TOKEN; the token is not printed.`);
console.log(`[claude-gateway] Limits: ${maxRequests} turns per run, ${concurrency} at once, ${timeoutMs / 1000} s per turn. Models: ${(models?.length ? models : GATEWAY_DEFAULT_MODELS).join(", ")}.`);
const shutdown = () => { void gateway.stop().finally(() => process.exit(0)); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
