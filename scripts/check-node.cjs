const required = require("../package.json").engines.node;

function checkNode(version = process.versions.node) {
  const minimum = required.replace(/^>=/, "").split(".").map(Number);
  const actual = version.split(".").map(Number);
  const supported = actual.length === 3 && actual.every(Number.isInteger)
    && (actual[0] > minimum[0] || actual[0] === minimum[0]
      && (actual[1] > minimum[1] || actual[1] === minimum[1] && actual[2] >= minimum[2]));
  if (!supported) throw new Error(`Hypermania requires Node.js ${required}; detected ${version}. Upgrade Node.js, then run npm ci and npm start. The server-local SQLite store is unavailable on Node 18.`);
}

// npm's engines declaration normally only warns. Fail before Sass loads its
// dependencies, and let direct server launches enforce the same requirement.
if (require.main === module) {
  try { checkNode(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = checkNode;
