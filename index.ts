import { createProvider, envApiKeyAuth, type RefreshModelsContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { type ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseCatalog } from "./catalog.ts";

async function fetchModels({ baseUrl, credential, signal }: RefreshModelsContext) {
  if (!baseUrl) throw new Error("Set providers.marv.baseUrl in models.json");
  if (credential?.type !== "api_key" || !credential.key) throw new Error("Missing marv API key");

  const endpoint = new URL(baseUrl);
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash
  ) {
    throw new Error("Expected a marv API base URL without credentials, query or fragment");
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/models";
  const response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${credential.key}` },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`marv model discovery returned HTTP ${response.status}`);
  }
  const payload: unknown = await response.json().catch(() => {
    // JSON parse errors can include response excerpts in their messages.
    signal.throwIfAborted();
    throw new Error("Invalid JSON from marv model discovery");
  });
  return parseCatalog(payload, baseUrl);
}

export function marvProvider() {
  const provider = createProvider<"openai-completions">({
    id: "marv",
    auth: { apiKey: envApiKeyAuth("marv API key", ["MARV_API_KEY"]) },
    api: openAICompletionsApi(),
    models: [],
    fetchModels,
  });
  // Pi keys the snapshot by provider ID alone. Never restore another gateway's catalog.
  const refresh = provider.refreshModels!;
  provider.refreshModels = context => {
    const stored = context.stored;
    if (stored?.models.some(model => model.baseUrl !== context.baseUrl)) {
      return refresh({ ...context, stored: { models: [] } });
    }
    return refresh(context);
  };
  return provider;
}

export default async function (pi: ExtensionAPI) {
  const provider = marvProvider();
  pi.registerProvider(provider);
  if (process.env.PI_OFFLINE) return;

  // Pi selects the startup model from disk before its first online refresh.
  // Prime an empty store for first-run --model, --list-models and print mode.
  const runtime = await ModelRuntime.create({ refreshOnCreate: false });
  runtime.registerNativeProvider(provider);
  const providers = [provider.id];
  await runtime.refresh({ providers, allowNetwork: false });
  if (provider.getModels().length || !runtime.getProvider(provider.id)?.baseUrl) return;
  const { errors } = await runtime.refresh({ providers });
  const failure = errors.get(provider.id);
  if (failure) throw failure;
}
