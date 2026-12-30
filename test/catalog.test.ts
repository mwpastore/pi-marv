import assert from "node:assert/strict";
import { test } from "node:test";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { parseCatalog } from "../catalog.ts";

const baseUrl = "https://marv.example/v1";

function model(caps: unknown) {
  const [first] = parseCatalog({ data: [{ id: "virtual/coder", marv_capabilities: caps }] }, baseUrl);
  assert.ok(first);
  return first;
}

test("sparse levels hide unsupported standard levels without losing max", () => {
  const sparse = model({ reasoning: true, thinking_levels: ["low", "high", "max"] });
  assert.deepEqual(getSupportedThinkingLevels(sparse), ["off", "low", "high", "max"]);
  assert.equal(sparse.thinkingLevelMap?.off, undefined);
  assert.equal(sparse.thinkingLevelMap?.max, "max");
});

test("none is explicit, unknown levels cannot extend Pi's vocabulary", () => {
  const inferred = model({ thinking_levels: ["none", "xhigh", "future"] });
  assert.deepEqual(getSupportedThinkingLevels(inferred), ["off", "xhigh"]);
  assert.equal(inferred.thinkingLevelMap?.off, "none");
  assert.equal(inferred.thinkingLevelMap?.xhigh, "xhigh");
});

test("explicit reasoning false wins; absent or unrecognized levels keep Pi defaults", () => {
  const disabled = model({ reasoning: false, thinking_levels: ["low", "max"] });
  assert.deepEqual(getSupportedThinkingLevels(disabled), ["off"]);
  assert.deepEqual(getSupportedThinkingLevels(model(null)), ["off"]);
  for (const levels of [undefined, null, [], ["future"], "max"]) {
    const fallback = model({ reasoning: true, thinking_levels: levels });
    assert.deepEqual(getSupportedThinkingLevels(fallback), ["off", "minimal", "low", "medium", "high"]);
  }
});

test("uses marv capabilities, preserves route IDs and ignores non-OpenAI entries", () => {
  const models = parseCatalog({
    data: [
      {
        id: "virtual/reviewer:local-only", display_name: "Review", marv_status: "unhealthy",
        capabilities: null, marv_dialects: ["openai", "anthropic"], max_input_tokens: 4000,
        marv_capabilities: { vision: true, context_window: 8000, max_output_tokens: 2000 },
      },
      { id: "other", marv_dialects: ["anthropic"] },
      { id: "minimal", max_input_tokens: 1024, max_tokens: 256 },
    ],
    models: [{ name: "classifier" }],
  }, baseUrl);
  assert.deepEqual(models.map(m => [m.id, m.name, m.input, m.contextWindow, m.maxTokens]), [
    ["virtual/reviewer:local-only", "Review", ["text", "image"], 8000, 2000],
    ["minimal", "minimal", ["text"], 1024, 256],
  ]);
  assert.equal(model({ context_window: 8192 }).maxTokens, 8192);
});

test("absent output cap falls back to the context window, never a fabricated ceiling", () => {
  // Local vLLM/llama.cpp engines behind marv genuinely have no separate output cap.
  for (const contextWindow of [8192, 262_144, 1_048_576]) {
    const uncapped = model({ context_window: contextWindow });
    assert.equal(uncapped.contextWindow, contextWindow);
    assert.equal(uncapped.maxTokens, contextWindow);
  }
  // With no cap fields at all, both limits inherit the 128k default context window.
  const unstated = model({});
  assert.equal(unstated.contextWindow, 128_000);
  assert.equal(unstated.maxTokens, 128_000);
  // limit() rejects non-positive caps, so an invalid stated cap also falls back.
  const invalid = model({ context_window: 262_144, max_output_tokens: 0 });
  assert.equal(invalid.maxTokens, 262_144);
});

test("stated output cap is kept when below the context window", () => {
  const capped = model({ context_window: 262_144, max_output_tokens: 147_456 });
  assert.equal(capped.maxTokens, 147_456);
});

test("stated output cap above the context window clamps to the context window", () => {
  const oversize = model({ context_window: 8000, max_output_tokens: 20_000 });
  assert.equal(oversize.maxTokens, 8000);
});

test("invalid and truncated catalogs don't replace a good snapshot", () => {
  for (const bad of [null, {}, { data: [null] }, { data: [{ id: " " }] },
    { data: [{ id: "x" }, { id: "x" }] }, { data: [], has_more: true }]) {
    assert.throws(() => parseCatalog(bad, baseUrl), /marv/);
  }
  assert.deepEqual(parseCatalog({ data: [] }, baseUrl), []);
});

test("dialect-excluded routes cannot poison ID validation or deduplication", () => {
  const models = parseCatalog({
    data: [
      { id: "virtual/coder", marv_dialects: ["anthropic"] },
      { marv_dialects: ["anthropic"] },
      { id: "virtual/coder" },
      { id: "virtual/coder", marv_dialects: ["anthropic"] },
    ],
  }, baseUrl);
  assert.deepEqual(models.map(m => m.id), ["virtual/coder"]);
});

test("whitespace-padded IDs are rejected, not rewritten", () => {
  for (const id of [" virtual/coder", "virtual/coder "]) {
    assert.throws(() => parseCatalog({ data: [{ id }] }, baseUrl), /marv/);
  }
});

test("none-only thinking levels stay off-only with an explicit off-to-none mapping", () => {
  const onlyNone = model({ thinking_levels: ["none"] });
  assert.deepEqual(getSupportedThinkingLevels(onlyNone), ["off"]);
  assert.equal(onlyNone.thinkingLevelMap?.off, "none");

  const explicitReasoning = model({ reasoning: true, thinking_levels: ["none"] });
  assert.deepEqual(getSupportedThinkingLevels(explicitReasoning), ["off"]);
  assert.equal(explicitReasoning.thinkingLevelMap?.off, "none");
});
