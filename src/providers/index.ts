import { credentialVariables, effectiveCredentials, type ApiCredentials } from "../core/credentials";
import { OpenAIClient, type AgentClient } from "../harnesses/code-scanning/openai";
import type { Settings } from "../shared/contracts";
import { MORPH_BASE_URL, customKeyName, customRef, isCustomRef, customRefId, providerDefinitions, type CustomEndpoint, type ProviderId, type ProviderRef, type ProviderStatus } from "../shared/providers";
import { AnthropicClient } from "./anthropic";
import { ChatCompletionsClient, endpointRequest } from "./chat-completions";
import { ClaudeCodeClient, CodexClient, probeSubscriptionLogin } from "./subscription";
import { ClaudeGatewayClient, gatewayConfig, gatewayMode, gatewayModelAllowed, gatewayOnlyMessage, gatewayStatus } from "./claude-gateway";

export function defaultModel(provider: ProviderId): string {
  // The gateway allows model families; its first default is the one it is sure to accept.
  if (provider === "claude-code" && gatewayMode()) return "sonnet";
  if (provider === "openai") return process.env.OPENAI_MODEL || providerDefinitions.openai.defaultModel;
  if (provider === "anthropic") return process.env.ANTHROPIC_MODEL || providerDefinitions.anthropic.defaultModel;
  if (provider === "morph") return process.env.MORPH_MODEL || providerDefinitions.morph.defaultModel;
  return providerDefinitions[provider].defaultModel;
}

export function createClient(settings: Settings, saved: ApiCredentials = {}): AgentClient {
  if (gatewayMode()) {
    // Fails closed: an invalid gateway setup throws here and never falls back to a local CLI or API.
    const gateway = gatewayConfig();
    if (settings.provider !== "claude-code") throw new Error(gatewayOnlyMessage());
    return new ClaudeGatewayClient(gateway, settings.model, settings.reasoning);
  }
  const credentials = effectiveCredentials(saved);
  switch (settings.provider) {
    case "openai": return new OpenAIClient(credentials.openai ?? "", settings.model, undefined, undefined, settings.reasoning);
    case "anthropic": return new AnthropicClient(credentials.anthropic ?? "", settings.model, undefined, settings.reasoning);
    case "morph": {
      if (!credentials.morph) throw new Error("Connect a Morph API key in Settings or set MORPH_API_KEY.");
      return new ChatCompletionsClient(credentials.morph, settings.model, MORPH_BASE_URL, "Morph");
    }
    case "codex": return new CodexClient(settings.model, settings.reasoning);
    case "claude-code": return new ClaudeCodeClient(settings.model, settings.reasoning);
    default: {
      if (!isCustomRef(settings.provider)) throw new Error("Unknown provider.");
      const endpoint = (settings.customEndpoints ?? []).find(e => e.id === customRefId(settings.provider));
      if (!endpoint) throw new Error("Set up the custom endpoint in Settings.");
      const key = endpoint.auth === "none" ? "unused" : credentials[customKeyName(endpoint.id)] ?? "";
      if (!key) throw new Error(`Add the API key for ${endpoint.name} in Settings.`);
      const request = endpointRequest(endpoint);
      return endpoint.api === "responses"
        ? new OpenAIClient(key, settings.model, endpoint.baseUrl.replace(/\/$/, ""), request, settings.reasoning, endpoint.name)
        : new ChatCompletionsClient(key, settings.model, endpoint.baseUrl, endpoint.name, request);
    }
  }
}

/** One status row per saved custom endpoint. */
function customStatuses(endpoints: CustomEndpoint[], saved: ApiCredentials): ProviderStatus[] {
  return endpoints.map(endpoint => {
    const slot = customKeyName(endpoint.id);
    const ready = endpoint.auth === "none" || !!saved[slot];
    return {
      id: customRef(endpoint.id), ready, savedKeyConfigured: !!saved[slot], ...(saved[slot] ? { credentialSource: "saved" as const } : {}),
      detail: ready ? `${endpoint.name} at ${endpoint.baseUrl}` : `Add the API key for ${endpoint.name}.`,
    };
  });
}

let loginCache: {expires: number; pending: Promise<ProviderStatus[]>} | undefined;
async function subscriptionStatuses(refresh: boolean): Promise<ProviderStatus[]> {
  if (refresh || !loginCache || loginCache.expires < Date.now()) {
    const pending = Promise.all((["codex", "claude-code"] as const).map(async id => {
      const probe = await probeSubscriptionLogin(id === "codex" ? "codex" : "claude");
      return {id, ready: probe.ready, detail: probe.message};
    }));
    loginCache = {expires: Date.now() + 15_000, pending};
    pending.catch(() => { if (loginCache?.pending === pending) loginCache = undefined; });
  }
  return loginCache.pending;
}

let gatewayCache: {expires: number; pending: Promise<ProviderStatus>} | undefined;
/** Claude Code's row in gateway mode: what the gateway reports, or why the setup is invalid. */
async function gatewayRow(refresh: boolean): Promise<ProviderStatus> {
  if (refresh || !gatewayCache || gatewayCache.expires < Date.now()) {
    const pending = (async (): Promise<ProviderStatus> => {
      try {
        const status = await gatewayStatus(gatewayConfig());
        return {id: "claude-code", ready: status.ready, detail: status.ready ? `Through the host Claude gateway. ${status.message} ${status.remaining} turns remain in this gateway run.` : status.message};
      } catch (error) {
        return {id: "claude-code", ready: false, detail: error instanceof Error ? error.message : "The host Claude gateway could not be reached."};
      }
    })();
    gatewayCache = {expires: Date.now() + 15_000, pending};
  }
  return gatewayCache.pending;
}

/** In gateway mode every provider but Claude Code is shown as turned off. */
async function gatewayStatuses(refresh: boolean, customEndpoints: CustomEndpoint[]): Promise<ProviderStatus[]> {
  const off = (id: ProviderRef): ProviderStatus => ({id, ready: false, detail: gatewayOnlyMessage()});
  return [off("openai"), off("anthropic"), off("morph"), ...customEndpoints.map(endpoint => off(customRef(endpoint.id))), off("codex"), await gatewayRow(refresh)];
}

export async function providerStatuses(refresh = false, saved: ApiCredentials = {}, customEndpoints: CustomEndpoint[] = []): Promise<ProviderStatus[]> {
  if (gatewayMode()) return gatewayStatuses(refresh, customEndpoints);
  const credentials = effectiveCredentials(saved);
  const apiStatus = (id: "openai" | "anthropic" | "morph"): ProviderStatus => {
    const variable = credentialVariables[id]!;
    const credentialSource = process.env[variable]?.trim() ? "environment" : saved[id] ? "saved" : undefined;
    const detail = credentialSource === "environment" ? `${variable} is configured in the environment.`
      : credentials[id] ? "An API key is saved in this OpenHack workspace." : "Connect an API key in OpenHack setup or set the provider environment variable.";
    return { id, ready: !!credentials[id], detail, savedKeyConfigured: !!saved[id], ...(credentialSource ? { credentialSource } : {}) };
  };
  return [
    apiStatus("openai"),
    apiStatus("anthropic"),
    apiStatus("morph"),
    ...customStatuses(customEndpoints, credentials),
    ...await subscriptionStatuses(refresh),
  ];
}

const API_NAMES: Record<"openai" | "anthropic" | "morph", string> = { openai: "an OpenAI", anthropic: "an Anthropic", morph: "a Morph" };

/** Throws when the provider cannot run now. In gateway mode it also refuses a model the gateway does not allow, before anything is created. */
export async function requireProvider(provider: ProviderRef, saved: ApiCredentials = {}, customEndpoints: CustomEndpoint[] = [], model?: string): Promise<void> {
  if (gatewayMode()) {
    const gateway = gatewayConfig();
    if (provider !== "claude-code") throw new Error(gatewayOnlyMessage());
    const status = await gatewayStatus(gateway);
    if (!status.ready) throw new Error(status.message);
    if (model !== undefined && !gatewayModelAllowed(model, status.models)) throw new Error(`The host Claude gateway does not allow the model ${model}. Allowed: ${status.models.join(", ")}, or their claude-<name>-<version> IDs. Choose one in Settings or with --model.`);
    if (status.remaining === 0) throw new Error("The host Claude gateway has no turns left in this run. Restart it on the host to allow more.");
    return;
  }
  if (provider === "openai" || provider === "anthropic" || provider === "morph") {
    if (!effectiveCredentials(saved)[provider]) throw new Error(`Connect ${API_NAMES[provider]} API key in OpenHack setup or set ${credentialVariables[provider]}.`);
    return;
  }
  if (isCustomRef(provider)) {
    const endpoint = customEndpoints.find(e => e.id === customRefId(provider));
    if (!endpoint) throw new Error("Set up the custom endpoint in Settings.");
    if (endpoint.auth !== "none" && !effectiveCredentials(saved)[customKeyName(endpoint.id)]) throw new Error(`Add the API key for ${endpoint.name} in Settings.`);
    return;
  }
  const status = await probeSubscriptionLogin(provider === "codex" ? "codex" : "claude");
  if (!status.ready) throw new Error(status.message);
}
