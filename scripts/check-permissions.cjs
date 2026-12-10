const path = require("node:path");
const { checkStartupPermissions } = require("../startup-permissions");
const codeDirectory = path.resolve(__dirname, "..");

try {
  checkStartupPermissions({ codeDirectory,
    dataFile: process.env.HYPERMANIA_DATA_FILE || path.join(codeDirectory, "data", "hypermania.sqlite"),
    logFile: process.env.HYPERMANIA_LOG_FILE || path.join(codeDirectory, "hypermania.log"),
  });
  console.log("Hypermania startup permissions are valid for the current account.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
