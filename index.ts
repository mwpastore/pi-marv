import { createProvider, envApiKeyAuth, type ModelsStoreEntry, type RefreshModelsContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { type ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseCatalog } from "./catalog.ts";

const maxBytes = 5 * 1024 * 1024;

// Only extension-authored diagnostics are safe to include in startup warnings.
class DiscoveryError extends Error {}

function apiRoot(value: string | undefined): string | undefined {
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(value)) return;
  return url.href.replace(/\/+$/, "");
}

async function readCatalog(response: Response): Promise<unknown> {
  const tooLarge = new DiscoveryError("marv model list exceeds 5 MiB");
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge;
  }
  if (!response.body) throw new DiscoveryError("Empty marv model discovery response");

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
    throw new DiscoveryError("Invalid JSON from marv model discovery");
  }
}

async function fetchModels({ baseUrl, credential, signal }: RefreshModelsContext) {
  if (!baseUrl) throw new DiscoveryError("Set providers.marv.baseUrl in models.json");
  const root = apiRoot(baseUrl);
  if (!root) throw new DiscoveryError("Expected a marv HTTP(S) API base URL without credentials, query or fragment");
  if (credential?.type !== "api_key" || !credential.key) throw new DiscoveryError("Missing marv API key");

  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    const response = await fetch(`${root}/models`, {
      headers: { Authorization: `Bearer ${credential.key}` },
      redirect: "error",
      signal: requestSignal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new DiscoveryError(`marv model discovery returned HTTP ${response.status}`);
    }
    return parseCatalog(await readCatalog(response), root);
  } catch (error) {
    requestSignal.throwIfAborted();
    throw error;
  }
}

// Bump when the published catalog semantics change so upgrades discard snapshots
// written by older builds instead of serving their stale limits.
const catalogVersion = 1;

// Pi keys the store by provider, not gateway. Empty snapshots have no model
// from which to recover the endpoint, so record it alongside the list.
type Snapshot = ModelsStoreEntry & { marvBaseUrl?: string; marvCatalogVersion?: number };

function matchesGateway(stored: Snapshot | undefined, root: string | undefined): boolean {
  if (!root || !stored) return false;
  // A snapshot predating the version marker may carry obsolete limits; treat it
  // as a mismatch so the next refresh rebuilds the catalog once.
  if (stored.marvCatalogVersion !== catalogVersion) return false;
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
    // Passing an empty snapshot clears Pi's live models. Losing the disk cache
    // isn't a gateway change, so preserve a matching in-memory list on failure.
    const mismatch = context.stored
      ? !matchesGateway(context.stored, root)
      : provider.getModels().some(model => !root || apiRoot(model.baseUrl) !== root);
    const stored = mismatch ? { models: [] } : context.stored;
    return refresh({
      ...context,
      stored,
      publish(publication) {
        if (!publication.persist) return context.publish(publication);
        // Stamp every persisted snapshot with the version; empty snapshots also
        // carry the endpoint since no model reveals it.
        const persist: Snapshot = {
          ...publication.persist,
          marvCatalogVersion: catalogVersion,
          ...(publication.persist.models.length === 0 ? { marvBaseUrl: root } : {}),
        };
        return context.publish({ ...publication, persist });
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
  runtime.registerNativeProvider({
    ...provider,
    // Always fetch online: the gateway check in marvProvider can't tell whether
    // the stored list outlived a server-side model rename, and pi only rewrites
    // the store from a fresh catalog. Offline, or a gateway down at startup,
    // fails the fetch; the store keeps the last successful catalog.
    async refreshModels(context) {
      if (context.allowNetwork) await provider.refreshModels!(context);
    },
  });
  // Registration schedules its own offline refresh; wait for an offline pass
  // first so it doesn't supersede the online refresh generation started below.
  const options = { providers: [provider.id], signal };
  const cached = await runtime.refresh({ ...options, allowNetwork: false });
  signal.throwIfAborted();
  if (cached.aborted || cached.errors.has(provider.id)) throw new DiscoveryError("cache lookup failed");
  const result = await runtime.refresh(options);
  signal.throwIfAborted();
  if (result.aborted) throw new DiscoveryError("refresh cancelled");
  const failure = result.errors.get(provider.id);
  if (failure) throw failure;
}

export default async function (pi: ExtensionAPI) {
  const provider = marvProvider();
  pi.registerProvider(provider);
  if (process.env.PI_OFFLINE !== undefined || process.env.PI_MARV_PRIME === "0") return;
  try {
    await prime(provider);
  } catch (error) {
    // Rejecting the factory discards the registration, even for unrelated sessions.
    const reason = error instanceof DiscoveryError ? error.message
      : error instanceof Error && error.name === "TimeoutError" ? "timed out"
      : "refresh failed";
    console.warn(`pi-marv: cannot prime the catalog: ${reason}. Check providers.marv in models.json and retry with /model.`);
  }
}
