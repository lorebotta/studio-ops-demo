const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const [firstArg, ...otherArgs] = process.argv.slice(2);
const args = firstArg === "--browser"
  ? ["tests/browser/assisted-payments.cjs", ...otherArgs]
  : ["--test", ...(firstArg ? [firstArg, ...otherArgs] : ["tests/*.test.js"])];
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-test-run-"));

try {
  const result = spawnSync(process.execPath, args, {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      TEMP: tempRoot,
      TMP: tempRoot,
      TMPDIR: tempRoot,
      CMC_TEST_TEMP_ROOT: tempRoot,
    },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 });
}
