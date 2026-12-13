import assert from "node:assert/strict";
import { test } from "node:test";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { marvProvider } from "../index.ts";

test("failed or cancelled refresh leaves the last successful catalog in place", async t => {
  const provider = marvProvider();
  const controller = new AbortController();
  const context: RefreshModelsContext = {
    baseUrl: "https://marv.example/v1",
    credential: { type: "api_key", key: "test-key" },
    signal: controller.signal,
    allowNetwork: true,
    async publish({ persist, update }) {
      if (persist) context.stored = persist;
      update?.();
      return true;
    },
  };
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "virtual/coder" }] }));
  const refresh = () => provider.refreshModels!(context);
  await refresh();
  const saved = context.stored;
  assert.ok(saved);
  fetch.mock.mockImplementation(async () => new Response("internal details", { status: 503 }));
  await assert.rejects(refresh(), { message: "marv model discovery returned HTTP 503" });
  fetch.mock.mockImplementation(async () => new Response("not JSON"));
  await assert.rejects(refresh(), { message: "Invalid JSON from marv model discovery" });
  fetch.mock.mockImplementation(async (_url: unknown, init?: RequestInit) => {
    controller.abort();
    init?.signal?.throwIfAborted();
    throw new Error("Refresh didn't forward the cancellation signal");
  });
  await assert.rejects(refresh(), { name: "AbortError" });
  assert.equal(context.stored, saved);
  assert.deepEqual(provider.getModels().map(m => m.id), ["virtual/coder"]);
});
