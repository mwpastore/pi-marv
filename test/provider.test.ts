import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { marvProvider } from "../index.ts";

function fixture() {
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
  return { provider, context, controller, refresh: () => provider.refreshModels!(context) };
}

test("failed or cancelled refresh leaves the last successful catalog in place", async t => {
  const { provider, context, controller, refresh } = fixture();
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "virtual/coder" }] }));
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

test("a deadline reached while reading the body is not a JSON parse failure", async t => {
  const { refresh } = fixture();
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 10_000);
    return deadline.signal;
  });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const stream = new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new Error("Body interrupted")));
      },
      pull() { deadline.abort(new DOMException("Timed out", "TimeoutError")); },
    });
    return new Response(stream);
  });
  await assert.rejects(refresh(), { name: "TimeoutError" });
});

test("discovery rejects oversized announced and streamed bodies without publishing", async t => {
  const { context, refresh } = fixture();
  const limit = 5 * 1024 * 1024;
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response('{"data":[]}', { headers: { "Content-Length": String(limit + 1) } }));
  await assert.rejects(refresh(), /limit|too large|exceed|MiB/i);
  // Valid JSON even when oversized: a JSON parser error wouldn't prove a byte limit.
  fetch.mock.mockImplementation(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(limit).fill(32));
      controller.enqueue(new TextEncoder().encode('{"data":[]}'));
      controller.close();
    },
  })));
  await assert.rejects(refresh(), /limit|too large|exceed|MiB/i);
  assert.equal(context.stored, undefined);
});

test("invalid base URLs are rejected before any request", async t => {
  const { context, refresh } = fixture();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [] }));
  for (const url of ["https://user@example.org", "https://example.org/v1?a=b", "https://example.org/#x", "ftp://example.org"]) {
    context.baseUrl = url;
    await assert.rejects(refresh());
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("a successful catalog stays in memory when the store disappears and refresh fails", async t => {
  const { provider, context, refresh } = fixture();
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "virtual/coder" }] }));
  await refresh();
  // Simulate the persisted store being lost; the in-memory catalog must survive a later failure.
  context.stored = undefined;
  fetch.mock.mockImplementation(async () => new Response("internal details", { status: 503 }));
  await assert.rejects(refresh(), { message: "marv model discovery returned HTTP 503" });
  assert.deepEqual(provider.getModels().map(m => m.id), ["virtual/coder"]);
});

test("switching base URL without a store does not carry the old catalog over", async t => {
  const { provider, context, refresh } = fixture();
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "virtual/coder" }] }));
  await refresh();
  context.stored = undefined;
  context.baseUrl = "https://other.example/v1";
  fetch.mock.mockImplementation(async () => new Response("internal details", { status: 503 }));
  await assert.rejects(refresh(), { message: "marv model discovery returned HTTP 503" });
  assert.deepEqual(provider.getModels(), []);
});

test("a snapshot from an older build refreshes once, then a current-version match is kept", async t => {
  const { provider, context, refresh } = fixture();
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "virtual/coder" }] }));
  await refresh();
  const saved = context.stored;
  assert.ok(saved);
  assert.equal((saved as { marvCatalogVersion?: number }).marvCatalogVersion, 1);

  // A snapshot predating the version marker must be discarded, not served, and
  // the empty mismatch sentinel must not be persisted over the stored snapshot.
  const unversioned = { models: saved.models };
  context.stored = unversioned;
  fetch.mock.mockImplementation(async () => new Response("internal details", { status: 503 }));
  await assert.rejects(refresh(), { message: "marv model discovery returned HTTP 503" });
  assert.deepEqual(provider.getModels(), []);
  assert.equal(context.stored, unversioned);

  // A future version is stale too: same gateway, still a mismatch.
  const future = { models: saved.models, marvCatalogVersion: 2 };
  context.stored = future;
  await assert.rejects(refresh(), { message: "marv model discovery returned HTTP 503" });
  assert.deepEqual(provider.getModels(), []);
  assert.equal(context.stored, future);

  // An empty catalog is persisted with the version and the endpoint, and a
  // later failed refresh against that gateway is a cache hit, not a mismatch.
  fetch.mock.mockImplementation(async () => Response.json({ data: [] }));
  await refresh();
  const empty = context.stored as { models: unknown[]; marvBaseUrl?: string; marvCatalogVersion?: number };
  assert.deepEqual(empty.models, []);
  assert.equal(empty.marvCatalogVersion, 1);
  assert.equal(empty.marvBaseUrl, "https://marv.example/v1");
  fetch.mock.mockImplementation(async () => new Response("internal details", { status: 503 }));
  await assert.rejects(refresh(), { message: "marv model discovery returned HTTP 503" });
  assert.equal(context.stored, empty);

  // The refreshed snapshot carries the current version and matches the gateway,
  // so a later failed refresh keeps the catalog in place.
  fetch.mock.mockImplementation(async () => Response.json({ data: [{ id: "virtual/coder" }] }));
  await refresh();
  const current = context.stored;
  assert.ok(current);
  assert.equal((current as { marvCatalogVersion?: number }).marvCatalogVersion, 1);
  fetch.mock.mockImplementation(async () => new Response("internal details", { status: 503 }));
  await assert.rejects(refresh(), { message: "marv model discovery returned HTTP 503" });
  assert.deepEqual(provider.getModels().map(m => m.id), ["virtual/coder"]);
  assert.equal(context.stored, current);
});

test("discovery never follows redirects", async t => {
  const { context, refresh } = fixture();
  const paths: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(302, { location: "/redirected" }).end();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  context.baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  await assert.rejects(refresh());
  assert.deepEqual(paths, ["/v1/models"]);
});
