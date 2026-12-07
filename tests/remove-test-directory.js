const fs = require("node:fs");
const path = require("node:path");

function removeTestDirectory(directory) {
  const parent = process.env.CMC_TEST_TEMP_ROOT;
  // libSQL can keep SQLite files open on Windows until the process exits.
  // The runner removes its own temporary directory after the child exits.
  if (process.platform === "win32" && parent && path.dirname(directory) === parent) {
    return;
  }
  fs.rmSync(directory, { recursive: true, force: true });
}

module.exports = { removeTestDirectory };
