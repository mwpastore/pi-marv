import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { createAgentSessionServices } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";

const root = join(import.meta.dirname, "..");
const cli = join(root, "node_modules/.bin/pi");
const route = { id: "virtual/reviewer", marv_capabilities: { reasoning: true, thinking_levels: ["low", "xhigh", "max"] } };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-marv-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests: string[] = [];
  const chats: { model: string; reasoning_effort: string }[] = [];
  const catalog: { status: number; data: Record<string, unknown>[] } = { status: 200, data: [route] };
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== "Bearer test-marv-key") return res.writeHead(401).end();
    if (req.url === "/v1/models") {
      res.writeHead(catalog.status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: catalog.data }));
    }
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    chats.push(JSON.parse(body));
    const reply = { id: "result", model: "virtual/reviewer", choices: [
      { index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" },
    ] };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  const configure = (url: string, apiKey = "$TEST_KEY") => writeFile(join(dir, "models.json"), JSON.stringify({ providers: {
    marv: {
      baseUrl: url, apiKey,
      modelOverrides: { "virtual/reviewer": { contextWindow: 512000 } },
    },
    fixture: { baseUrl, api: "openai-completions", apiKey: "fixture-key", models: [{ id: "other" }] },
  } }));
  await configure(baseUrl + "/");
  const run = (args: string[], input = "", env: NodeJS.ProcessEnv = {}) => {
    const result = promisify(execFile)(cli, [
      "--agent-dir", dir, "--no-session", "--no-approve", "-ne", "-e", join(root, "index.ts"), ...args,
    ], {
      cwd: dir, timeout: 15000,
      env: { PATH: process.env.PATH, HOME: dir, TEST_KEY: "test-marv-key", ...env },
    });
    // Print mode waits for piped input before sending the first request.
    result.child.stdin?.end(input);
    return result;
  };
  return { dir, requests, chats, catalog, baseUrl, configure, run };
}

test("Pi discovers before selection, restores offline and sends the selected effort", async t => {
  const { dir, requests, chats, baseUrl, configure, run } = await fixture(t);
  const list = await run(["--list-models", "marv"]);
  assert.match(list.stdout, /marv\s+virtual\/reviewer\s+512K/);
  const snapshot = await readFile(join(dir, "models-store.json"), "utf8");
  assert.ok(!snapshot.includes("test-marv-key"));

  await configure(baseUrl);
  for (const effort of ["xhigh", "max"]) {
    const reply = await run(["--offline", "--model", `marv/virtual/reviewer:${effort}`, "--no-tools", "-p", "Say OK"]);
    assert.equal(reply.stdout.trim(), "OK");
  }
  assert.deepEqual(requests, ["GET /v1/models", "POST /v1/chat/completions", "POST /v1/chat/completions"]);
  assert.deepEqual(chats.map(c => [c.model, c.reasoning_effort]), [
    ["virtual/reviewer", "xhigh"], ["virtual/reviewer", "max"],
  ]);

  await configure(baseUrl + "/other");
  const changed = await run(["--offline", "--list-models", "marv"]);
  assert.doesNotMatch(changed.stdout, /virtual\/reviewer/);
});

test("cold discovery failure doesn't abort an unrelated Pi RPC session", async t => {
  const { catalog, run, requests } = await fixture(t);
  catalog.status = 503;
  const state = await run(["--model", "fixture/other", "--mode", "rpc"], '{"type":"get_state"}\n');
  assert.ok(requests.includes("GET /v1/models"));
  assert.match(state.stderr, /pi-marv: cannot prime the catalog: .*HTTP 503/);
  assert.doesNotMatch(state.stderr, /Failed to load extension|test-marv-key/);
  const messages = state.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(messages.find(m => m.command === "get_state")?.data.model.provider, "fixture");
});

test("priming explains failures without printing URL values or credentials", async t => {
  const { baseUrl, configure, run, requests } = await fixture(t);
  await configure(`${baseUrl}?private=do-not-print`);
  const invalid = await run(["--list-models", "marv"]);
  assert.match(invalid.stderr, /pi-marv: cannot prime the catalog: .*base URL/);
  assert.doesNotMatch(invalid.stderr, /do-not-print|test-marv-key/);
  assert.deepEqual(requests, []);

  await configure(baseUrl, "wrong-key");
  const refused = await run(["--list-models", "marv"]);
  assert.match(refused.stderr, /pi-marv: cannot prime the catalog: .*HTTP 401/);
  assert.doesNotMatch(refused.stderr, /wrong-key/);
});

test("an SDK host can skip priming and refresh its own store after a failed request", async t => {
  const { dir, catalog, requests, configure, baseUrl } = await fixture(t);
  await configure(baseUrl, "test-marv-key");
  const original = process.env;
  process.env = { ...original, PI_CODING_AGENT_DIR: dir, PI_MARV_PRIME: "0" };
  t.after(() => { process.env = original; });
  const { modelRuntime } = await createAgentSessionServices({
    agentDir: dir, cwd: dir,
    resourceLoaderOptions: { noExtensions: true, extensionFactories: [extension], noContextFiles: true },
  });
  assert.ok(modelRuntime.getRegisteredNativeProvider("marv"));
  assert.deepEqual(requests, []);
  const refresh = () => modelRuntime.refresh({ providers: ["marv"], allowNetwork: true });
  catalog.status = 503;
  assert.ok((await refresh()).errors.has("marv"));
  catalog.status = 200;
  assert.equal((await refresh()).errors.size, 0);
  assert.equal(modelRuntime.getModel("marv", route.id)?.thinkingLevelMap?.xhigh, "xhigh");
});

test("startup honors opt-out and offline mode, and re-reads the catalog on every online startup", async t => {
  const { catalog, run, requests, configure, baseUrl } = await fixture(t);
  const list = ["--list-models", "marv"];
  await run(list, "", { PI_MARV_PRIME: "0" });
  await run(list, "", { PI_OFFLINE: "0" });
  assert.deepEqual(requests, []);
  catalog.data = [];
  // A cache hit still re-reads: the stored list can outlive a server-side rename.
  await run(list);
  await run(list);
  assert.deepEqual(requests, ["GET /v1/models", "GET /v1/models"]);
  await configure(baseUrl + "/other");
  await run(list);
  assert.deepEqual(requests, ["GET /v1/models", "GET /v1/models", "GET /v1/other/models"]);
});

test("warm online startup refreshes changed capabilities and keeps the last good snapshot on failure", async t => {
  const { catalog, run } = await fixture(t);
  const list = ["--list-models", "marv"];
  catalog.data = [{ id: "virtual/medium", marv_capabilities: { context_window: 128_000 } }];
  const initial = await run(list);
  assert.match(initial.stdout, /marv\s+virtual\/medium\s+128K/);

  catalog.data = [{ id: "virtual/medium", marv_capabilities: { context_window: 1_000_000 } }];
  const updated = await run(list);
  assert.match(updated.stdout, /marv\s+virtual\/medium\s+1M/);

  catalog.status = 503;
  const degraded = await run(list);
  assert.match(degraded.stderr, /pi-marv: cannot prime the catalog: .*HTTP 503/);
  assert.match(degraded.stdout, /marv\s+virtual\/medium\s+1M/);

  const offline = await run(["--offline", ...list]);
  assert.match(offline.stdout, /marv\s+virtual\/medium\s+1M/);
});
