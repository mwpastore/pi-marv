import type { Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

export type MarvModel = Model<"openai-completions">;

const efforts = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

function thinkingLevels(value: unknown): ThinkingLevelMap | undefined {
  if (!Array.isArray(value)) return;
  // marv rejects none-only sets, but don't turn one into Pi's standard effort menu.
  if (!value.includes("none") && !efforts.some(level => value.includes(level))) return;

  // Omission would enable Pi's standard levels, including holes in sparse catalogs.
  const map: ThinkingLevelMap = {};
  for (const level of efforts) map[level] = value.includes(level) ? level : null;
  // Otherwise leave off unmapped: Pi omits reasoning_effort instead of sending "none".
  if (value.includes("none")) map.off = "none";
  return map;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function limit(...values: unknown[]): number | undefined {
  return values.find((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0);
}

export function parseCatalog(payload: unknown, baseUrl: string): MarvModel[] {
  // An unpaginated GET returns the entire chat catalog in data. The sibling
  // models array belongs to the TypeSafe API, not OpenAI Chat Completions.
  if (!record(payload) || !Array.isArray(payload.data) || payload.has_more === true) {
    throw new Error("Expected a complete marv model list");
  }

  const models: MarvModel[] = [];
  const seen = new Set<string>();
  for (const entry of payload.data) {
    if (!record(entry)) throw new Error("Invalid marv model entry");
    // Routes we can't use shouldn't invalidate the entire snapshot.
    if (Array.isArray(entry.marv_dialects) && !entry.marv_dialects.includes("openai")) continue;
    // Trimming a wire ID could silently select another route.
    if (typeof entry.id !== "string" || !entry.id || entry.id !== entry.id.trim() || seen.has(entry.id)) {
      throw new Error("Invalid or duplicate marv model ID");
    }
    seen.add(entry.id);

    const caps = record(entry.marv_capabilities) ? entry.marv_capabilities : {};
    const levels = thinkingLevels(caps.thinking_levels);
    const reasoning = typeof caps.reasoning === "boolean" ? caps.reasoning : levels !== undefined;
    const contextWindow = limit(caps.context_window, caps.max_input_tokens, entry.max_input_tokens) ?? 128_000;
    // Fail-open: an unknown cap must not become the smallest plausible ceiling. When marv
    // states no output limit, use the context window; an oversized max_tokens is either
    // accepted or refused with information. Precedent: earendil-works/pi#6994, #7034,
    // where Pi's llama provider removed its hardcoded 16384 cap and derived the output
    // limit from the model's context window.
    const output = limit(caps.max_output_tokens, entry.max_tokens) ?? contextWindow;
    models.push({
      type: "chat",
      provider: "marv",
      api: "openai-completions",
      baseUrl,
      id: entry.id,
      name: typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name : entry.id,
      reasoning,
      thinkingLevelMap: reasoning ? levels : undefined,
      input: caps.vision === true ? ["text", "image"] : ["text"],
      contextWindow,
      maxTokens: Math.min(contextWindow, output),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  }
  return models;
}
