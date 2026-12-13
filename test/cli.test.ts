import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const root = join(import.meta.dirname, "..");
const cli = join(root, "node_modules/.bin/pi");

test("Pi discovers before selection, restores offline and sends the selected effort", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-marv-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests: string[] = [];
  const chats: { model: string; reasoning_effort: string }[] = [];
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== "Bearer test-marv-key") return res.writeHead(401).end();
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: [{
        id: "virtual/reviewer",
        marv_capabilities: { reasoning: true, thinking_levels: ["low", "xhigh", "max"] },
      }] }));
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
  const marv = {
    baseUrl: `http://127.0.0.1:${addr.port}/v1/`, api: "openai-completions", apiKey: "$TEST_KEY",
    modelOverrides: { "virtual/reviewer": { contextWindow: 512000 } },
  };
  const config = join(dir, "models.json");
  await writeFile(config, JSON.stringify({ providers: { marv } }));
  const run = (...args: string[]) => {
    const result = promisify(execFile)(cli, [
      "--agent-dir", dir, "--no-session", "--no-approve", "-ne", "-e", join(root, "index.ts"), ...args,
    ], {
      cwd: dir, timeout: 15000,
      env: { PATH: process.env.PATH, HOME: dir, TEST_KEY: "test-marv-key" },
    });
    // Print mode waits for piped input before sending the first request.
    result.child.stdin?.end();
    return result;
  };
  const list = await run("--list-models", "marv");
  assert.match(list.stdout, /marv\s+virtual\/reviewer\s+512K/);
  const snapshot = await readFile(join(dir, "models-store.json"), "utf8");
  assert.ok(!snapshot.includes("test-marv-key"));

  for (const effort of ["xhigh", "max"]) {
    const reply = await run("--offline", "--model", `marv/virtual/reviewer:${effort}`, "--no-tools", "-p", "Say OK");
    assert.equal(reply.stdout.trim(), "OK");
  }
  assert.deepEqual(requests, ["GET /v1/models", "POST /v1/chat/completions", "POST /v1/chat/completions"]);
  assert.deepEqual(chats.map(c => [c.model, c.reasoning_effort]), [
    ["virtual/reviewer", "xhigh"], ["virtual/reviewer", "max"],
  ]);

  marv.baseUrl += "other";
  await writeFile(config, JSON.stringify({ providers: { marv } }));
  const changed = await run("--offline", "--list-models", "marv");
  assert.doesNotMatch(changed.stdout, /virtual\/reviewer/);
});
