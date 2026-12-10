const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const checkNode = require("../scripts/check-node.cjs");

test("runtime validation rejects the deployed Node 18 and versions below the declared minimum", () => {
  for (const version of ["18.19.1", "20.19.0", "22.20.0", "24.0.0", "24.14.0"]) {
    assert.throws(() => checkNode(version), /requires Node.js >=24\.14\.1.*Upgrade Node.js/);
  }
  for (const version of ["24.14.1", "24.15.0", "25.0.0", "26.0.0"]) assert.doesNotThrow(() => checkNode(version));
});

test("startup rejects an old runtime before loading Sass or SQLite", () => {
  // Simulate the reported version without installing another Node runtime or
  // allowing server startup to open the application's real data directory.
  const result = spawnSync(process.execPath, ["-e", `
    Object.defineProperty(process.versions, 'node', { value: '18.19.1' });
    require('./server.js');
  `], { cwd: path.resolve(__dirname, ".."), encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /detected 18\.19\.1/);
  assert.match(result.stderr, /npm ci and npm start/);
  assert.doesNotMatch(result.stderr, /ERR_REQUIRE_ESM|No such built-in module/);
});
