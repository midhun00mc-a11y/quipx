const { spawnSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
const { render } = require("./quipx.cjs");

const run = spawnSync(process.execPath, [join(__dirname, "quipx.cjs"), "check", "--config",
  process.env.QUIPX_CONFIG_FILE || "quipx.yml", "--format", "json"],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
try {
  const report = JSON.parse(run.stdout);
  console.log(render(report, "text"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, render(report, "markdown") + "\n");
  process.exitCode = run.status ?? 2;
} catch {
  console.error("Could not read the check result or write the job summary.");
  process.exitCode = 2;
}
