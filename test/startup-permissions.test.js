const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { checkStartupPermissions } = require("../startup-permissions");

function setup() {
  const codeDirectory = path.resolve("synthetic-app");
  const dataFile = path.join(codeDirectory, "data", "hypermania.sqlite");
  const logFile = path.join(codeDirectory, "hypermania.log");
  const directories = new Set([codeDirectory, path.dirname(dataFile), path.join(codeDirectory, "public")]);
  const denied = new Set();
  const missing = new Set();
  const calls = [];
  const filesystem = {
    statSync(target) {
      if (missing.has(target)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return { uid: 0, gid: 0, mode: 0o755, isDirectory: () => directories.has(target), isFile: () => !directories.has(target) };
    },
    accessSync(target, mode) {
      calls.push({ target, mode });
      if (denied.has(target)) throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
  };
  const account = { username: "hypermania", uid: 1100, gid: 1100 };
  return { options: { codeDirectory, dataFile, logFile }, directories, denied, missing, calls,
    check: () => checkStartupPermissions({ codeDirectory, dataFile, logFile }, filesystem, account) };
}

test("root-owned code is accepted when the actual service account has effective access", () => {
  const f = setup();
  assert.doesNotThrow(f.check);
  const codeChecks = f.calls.filter(({ target }) => target === f.options.codeDirectory || target.endsWith("server.js"));
  assert.ok(codeChecks.every(({ mode }) => !(mode & fs.constants.W_OK)), "the service must not need writable application code");
});

test("blocked storage and log paths report the service identity, ownership, and remedies", () => {
  const f = setup();
  f.denied.add(path.dirname(f.options.dataFile));
  f.denied.add(f.options.dataFile);
  f.denied.add(f.options.logFile);
  assert.throws(f.check, (error) => {
    assert.equal(error.code, "HYPERMANIA_PERMISSIONS");
    assert.match(error.message, /hypermania.*uid=1100, gid=1100/);
    assert.match(error.message, /Data directory is not writable/);
    assert.match(error.message, /Owner uid=0, gid=0, mode=755/);
    assert.match(error.message, /SQLite can create journals/);
    assert.match(error.message, /Diagnostic log is not writable/);
    return true;
  });
});

test("unreadable assets fail startup and missing files check writable parent directories", () => {
  const f = setup();
  const index = path.join(f.options.codeDirectory, "public", "index.html");
  f.denied.add(index);
  assert.throws(f.check, /Chat page is unreadable/);
  f.denied.clear();
  f.missing.add(f.options.dataFile);
  f.missing.add(path.dirname(f.options.dataFile));
  f.missing.add(f.options.logFile);
  assert.doesNotThrow(f.check);
  assert.ok(f.calls.some(({ target, mode }) => target === f.options.codeDirectory
    && mode === (fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK)));
});

test("fresh-install checks do not create directories, databases, or log files", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hypermania-permission-check-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, "public"));
  fs.writeFileSync(path.join(directory, "server.js"), "");
  fs.writeFileSync(path.join(directory, "public", "index.html"), "");
  checkStartupPermissions({ codeDirectory: directory, dataFile: path.join(directory, "new", "nested", "test.sqlite"), logFile: path.join(directory, "new.log") });
  assert.deepEqual(fs.readdirSync(directory).sort(), ["public", "server.js"]);
});

test("server refuses to listen when its account cannot write the configured data directory", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hypermania-permission-startup-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dataFile = path.join(directory, "test.sqlite");
  // Windows chmod does not model POSIX service identities. Inject the OS access
  // denial in an isolated child to exercise the real server startup path.
  const result = spawnSync(process.execPath, ["-e", `
    const fs = require('node:fs');
    const path = require('node:path');
    const access = fs.accessSync;
    fs.accessSync = (target, mode) => {
      if (target === path.dirname(process.env.HYPERMANIA_DATA_FILE)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return access(target, mode);
    };
    require('./server.js');
  `], { cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 5000,
    env: { ...process.env, PORT: "0", HYPERMANIA_DATA_FILE: dataFile, HYPERMANIA_LOG_FILE: path.join(directory, "test.log") } });
  assert.notEqual(result.status, null, "startup should fail immediately, not wait for the timeout");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HYPERMANIA_PERMISSIONS/);
  assert.match(result.stderr, /uid=.*gid=/);
  assert.match(result.stderr, /Data directory is not writable/);
  assert.doesNotMatch(result.stdout, /Hypermania running/);
  assert.equal(fs.existsSync(dataFile), false);
});
