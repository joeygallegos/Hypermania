const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("an unreadable configuration store fails visibly without sending prompts to environment defaults", { timeout: 10000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hypermania-config-failure-"));
  const filename = path.join(directory, "corrupt.sqlite");
  fs.writeFileSync(filename, "Preserve this unreadable database.");
  let upstreamRequests = 0;
  const upstream = http.createServer((_req, res) => { upstreamRequests++; res.end("{}"); });
  const upstreamPort = await listen(upstream);
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, [path.resolve(__dirname, "../server.js")], {
    env: { ...process.env, PORT: String(port), HYPERMANIA_DATA_FILE: filename,
      HYPERMANIA_LOG_FILE: path.join(directory, "test.log"), OLLAMA_BASE: `http://127.0.0.1:${upstreamPort}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error(`Server startup timed out: ${output}`)), 5000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("Writing debug log")) { clearTimeout(timeout); resolve(); }
    });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Server exited ${code}: ${output}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/api/inference/config`, { headers: { "X-Hypermania-Storage": "1" } })).status, 503);
  const tags = await fetch(`${base}/api/ollama/tags`);
  assert.equal(tags.status, 503);
  assert.match((await tags.json()).error, /Inference configuration is unavailable/);
  const started = await fetch(`${base}/api/chat/jobs`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "Private fixture prompt" }], stream: true }) });
  assert.equal(started.status, 202);
  const { id } = await started.json();
  let job;
  for (let attempt = 0; attempt < 50; attempt++) {
    job = await (await fetch(`${base}/api/chat/jobs/${id}`)).json();
    if (job.status !== "running") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(job.status, "failed");
  assert.match(job.error, /Inference configuration is unavailable/);
  assert.equal(upstreamRequests, 0);
  assert.equal(fs.readFileSync(filename, "utf8"), "Preserve this unreadable database.");
});
