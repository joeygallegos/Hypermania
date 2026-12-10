const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function checkStartupPermissions({ codeDirectory, dataFile, logFile }, filesystem = fs, account = os.userInfo()) {
  if (!path.isAbsolute(dataFile)) throw new Error("HYPERMANIA_DATA_FILE must be an absolute file path.");
  if (!path.isAbsolute(logFile)) throw new Error("HYPERMANIA_LOG_FILE must be an absolute file path.");
  const { R_OK, W_OK, X_OK } = fs.constants;
  const failures = [];

  function check(target, mode, purpose, remedy, allowMissing = false, directory = false) {
    let inspected = target;
    try {
      let status;
      try { status = filesystem.statSync(inspected); }
      catch (error) {
        if (!allowMissing || error.code !== "ENOENT") throw error;
        // A fresh install may have no database/log directory yet. Check the
        // closest existing parent, whose permissions govern their creation.
        inspected = path.dirname(inspected);
        for (;;) {
          try { status = filesystem.statSync(inspected); break; }
          catch (parentError) {
            if (parentError.code !== "ENOENT" || path.dirname(inspected) === inspected) throw parentError;
            inspected = path.dirname(inspected);
          }
        }
        mode = R_OK | W_OK | X_OK;
      }
      const needsDirectory = inspected !== target || directory;
      if (needsDirectory ? !status.isDirectory() : !status.isFile()) throw new Error("Unexpected path type.");
      filesystem.accessSync(inspected, mode);
    } catch (error) {
      let owner = "";
      try {
        const status = filesystem.statSync(inspected);
        owner = ` Owner uid=${status.uid}, gid=${status.gid}, mode=${(status.mode & 0o777).toString(8)}.`;
      } catch { /* A blocked parent can also prevent reading ownership metadata. */ }
      failures.push(`${purpose}: ${JSON.stringify(target)} (${error.code || "invalid path"}).${owner} ${remedy}`);
    }
  }

  // Access matters, not matching ownership: root-owned code is valid when the
  // service can read files and traverse directories. Never chown from the app.
  const codeRemedy = "Grant this account read access to application files and traversal access to all parent directories; application code need not be writable.";
  check(codeDirectory, R_OK | X_OK, "Application directory is inaccessible", codeRemedy, false, true);
  check(path.join(codeDirectory, "server.js"), R_OK, "Server code is unreadable", codeRemedy);
  check(path.join(codeDirectory, "public"), R_OK | X_OK, "Browser assets are inaccessible", codeRemedy, false, true);
  check(path.join(codeDirectory, "public", "index.html"), R_OK, "Chat page is unreadable", codeRemedy);
  const dataRemedy = "Grant this account read/write access to the database and read/write/traversal access to its directory so SQLite can create journals. Fix the service account's permissions, then restart Hypermania.";
  check(path.dirname(dataFile), R_OK | W_OK | X_OK, "Data directory is not writable", dataRemedy, true, true);
  check(dataFile, R_OK | W_OK, "Database is not readable/writable", dataRemedy, true);
  check(logFile, W_OK, "Diagnostic log is not writable", "Create or grant write access to the configured log for this account, or choose a writable HYPERMANIA_LOG_FILE.", true);

  if (failures.length) {
    const error = new Error(`Hypermania startup permission check failed for ${JSON.stringify(account.username)} (uid=${account.uid}, gid=${account.gid}):\n${failures.join("\n")}`);
    error.code = "HYPERMANIA_PERMISSIONS";
    throw error;
  }
}

module.exports = { checkStartupPermissions };
