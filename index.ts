import { createProvider, envApiKeyAuth, type ModelsStoreEntry, type RefreshModelsContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { type ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseCatalog } from "./catalog.ts";

const maxBytes = 5 * 1024 * 1024;

function apiRoot(value: string | undefined): string | undefined {
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(value)) return;
  return url.href.replace(/\/+$/, "");
}

async function readCatalog(response: Response): Promise<unknown> {
  const tooLarge = new Error("marv model list exceeds 5 MiB");
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge;
  }
  if (!response.body) throw new Error("Empty marv model discovery response");

  // Content-Length can be absent or describe a compressed representation.
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw tooLarge;
    text += decoder.decode(chunk, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    // SyntaxError messages can include response excerpts.
    throw new Error("Invalid JSON from marv model discovery");
  }
}

async function fetchModels({ baseUrl, credential, signal }: RefreshModelsContext) {
  if (!baseUrl) throw new Error("Set providers.marv.baseUrl in models.json");
  const root = apiRoot(baseUrl);
  if (!root) throw new Error("Expected a marv HTTP(S) API base URL without credentials, query or fragment");
  if (credential?.type !== "api_key" || !credential.key) throw new Error("Missing marv API key");

  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    const response = await fetch(`${root}/models`, {
      headers: { Authorization: `Bearer ${credential.key}` },
      redirect: "error",
      signal: requestSignal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`marv model discovery returned HTTP ${response.status}`);
    }
    return parseCatalog(await readCatalog(response), root);
  } catch (error) {
    requestSignal.throwIfAborted();
    throw error;
  }
}

// Pi keys the store by provider, not gateway. Empty snapshots have no model
// from which to recover the endpoint, so record it alongside the list.
type Snapshot = ModelsStoreEntry & { marvBaseUrl?: string };

function matchesGateway(stored: Snapshot | undefined, root: string | undefined): boolean {
  if (!root || !stored) return false;
  return stored.models.length === 0
    ? stored.marvBaseUrl === root
    : stored.models.every(model => apiRoot(model.baseUrl) === root);
}

export function marvProvider() {
  const provider = createProvider<"openai-completions">({
    id: "marv",
    auth: { apiKey: envApiKeyAuth("marv API key", ["MARV_API_KEY"]) },
    api: openAICompletionsApi(),
    models: [],
    fetchModels,
  });
  const refresh = provider.refreshModels!;
  provider.refreshModels = context => {
    const root = apiRoot(context.baseUrl);
    const stored = matchesGateway(context.stored, root) ? context.stored : { models: [] };
    return refresh({
      ...context,
      stored,
      publish(publication) {
        if (publication.persist?.models.length === 0) {
          const persist: Snapshot = { ...publication.persist, marvBaseUrl: root };
          return context.publish({ ...publication, persist });
        }
        return context.publish(publication);
      },
    });
  };
  return provider;
}

async function prime(provider: ReturnType<typeof marvProvider>) {
  // Pi selects the initial model before online refresh. Only the CLI's default
  // on-disk store is available here, not an embedded host's injected runtime.
  const signal = AbortSignal.timeout(3_000);
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, signal });
  let needsCatalog = false;
  runtime.registerNativeProvider({
    ...provider,
    async refreshModels(context) {
      if (!context.allowNetwork) {
        needsCatalog = !!context.baseUrl && !matchesGateway(context.stored, apiRoot(context.baseUrl));
      } else if (needsCatalog) {
        await provider.refreshModels!(context);
      }
    },
  });
  // Registration schedules its own offline refresh. Finish cache lookup before
  // starting a network generation, and avoid resolving credentials on a cache hit.
  const options = { providers: [provider.id], signal };
  const cached = await runtime.refresh({ ...options, allowNetwork: false });
  if (cached.aborted || cached.errors.has(provider.id)) throw new Error("marv cache lookup failed");
  if (!needsCatalog) return;
  const result = await runtime.refresh(options);
  if (result.aborted || result.errors.has(provider.id)) throw new Error("marv startup refresh failed");
}

export default async function (pi: ExtensionAPI) {
  const provider = marvProvider();
  pi.registerProvider(provider);
  if (process.env.PI_OFFLINE !== undefined || process.env.PI_MARV_PRIME === "0") return;
  try {
    await prime(provider);
  } catch {
    // Rejecting the factory discards the registration, even for unrelated sessions.
    console.warn("pi-marv: cannot prime the catalog. Check providers.marv in models.json and retry with /model.");
  }
}
