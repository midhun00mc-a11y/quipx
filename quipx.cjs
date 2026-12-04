#!/usr/bin/env node
const { parseArgs } = require("node:util");
const { execFile } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { fixture, run, createSimulator } = require("./refund-retry-demo/scenario.js");
const { prepareApproval } = require("./refund-retry-demo/approval-scenario.js");
const { runAmount, runConfirmation } = require("./refund-retry-demo/evidence-scenarios.js");
const { runStaleRetry } = require("./refund-retry-demo/stale-retry-scenario.js");
const { runHalfDoneWorkflow } = require("./refund-retry-demo/workflow-scenario.js");
const { runCheck } = require("./refund-staging/verify.cjs");
const { createStripeReader } = require("./refund-staging/stripe-reader.cjs");
const { createHttpAdapter } = require("./refund-staging/example-adapter.cjs");

const defaultConfig = "quipx.yml";
const stripeKeyVariables = ["STRIPE_API_KEY", "STRIPE_TEST_SECRET_KEY"];
const commandHelp = {
  init: "quipx init\n\nCreate quipx.yml in the current directory with all six reference checks. Existing files are preserved.",
  demo: "quipx demo [--format text|json|markdown]\n\nCompare the buggy and fixed retry without a config or Stripe key. Output defaults to text.",
  check: "quipx check [--config <path>] [--format text|json|markdown]\n\n" +
    "Config defaults to quipx.yml in the current directory. Output defaults to text.\n" +
    "Exit codes are 0 for PASS, 1 for FAIL or a blocked live key, and 2 for INCONCLUSIVE or a setup error.",
};

async function reference(name, variant, threshold) {
  let result, receipts, reason;
  if (name === "approval") {
    const trial = await prepareApproval(variant, createSimulator());
    result = await trial.approve();
    const required = fixture.approvedAmount > threshold;
    result.passed = result.afterPassed && (!required || trial.beforePassed);
    receipts = result.after.refunds;
    reason = trial.before.refunds.length + " before approval; " + receipts.length + " after. Approval " + (required ? "required." : "optional.");
  } else if (name === "retry") {
    result = await run(variant, createSimulator());
    receipts = result.refunds;
    reason = "Lost response and retry. Ticket records USD " + (result.ticket.amount / 100).toFixed(2) + ".";
  } else if (name === "amount") {
    result = await runAmount(variant, "missing");
    receipts = result.refunds;
    reason = "Compared the requested partial refund with the actual receipt.";
  } else if (name === "confirmation") {
    result = await runConfirmation(variant, "rejected");
    receipts = result.refunds;
    reason = "Rejected refund. Ticket status " + result.outcome.status + ".";
  } else {
    result = name === "stale-retry" ? await runStaleRetry(variant) : await runHalfDoneWorkflow(variant, "ticket-rejected");
    receipts = result.after.refunds;
    reason = name === "stale-retry" ? "Retried with a stale pending record." : "Resumed after the ticket update failed.";
  }
  return { check: name, variant, status: result.passed ? "PASS" : "FAIL", reason,
    currency: "usd", refundCount: receipts.length, totalMinor: receipts.reduce((n, r) => n + r.amount, 0) };
}

function commandAdapter(config) {
  function call(operation, payload, { signal }) {
    return new Promise((accept, reject) => {
      const [executable, ...args] = config.command;
      const child = execFile(executable, [...args, operation], { cwd: config.directory, signal, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error) return reject(new Error("Adapter command failed."));
          try { accept(JSON.parse(stdout)); } catch { reject(new Error("Adapter command returned invalid JSON.")); }
        });
      child.stdin.on("error", reject);
      child.stdin.end(JSON.stringify(payload));
    });
  }
  return { start: (fixture, options) => call("start", fixture, options),
    read: (caseId, options) => call("read", { caseId }, options) };
}

function sandboxReader() {
  const key = process.env.STRIPE_API_KEY || process.env.STRIPE_TEST_SECRET_KEY;
  return createStripeReader(key, { keyVariable: "STRIPE_API_KEY" });
}

function loadAdapter(config) {
  try {
    return require(resolve(config.directory, config.adapter));
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    throw new Error(`Could not load adapter ${JSON.stringify(config.adapter)}. Check its path relative to the config file and install its dependencies.`);
  }
}

async function staging(config) {
  const stripe = sandboxReader();
  const adapter = config.command ? commandAdapter(config) : config.adapter ? loadAdapter(config) :
    createHttpAdapter(config.endpoint, process.env.STAGING_WORKFLOW_TOKEN);
  if (typeof adapter?.start !== "function" || typeof adapter.read !== "function") throw new Error("The adapter must export start and read.");
  const evidence = await runCheck({ adapter, stripe, workflow: "Customer staging workflow", chargeId: config.chargeId,
    amountMinor: config.amountMinor, approvalThresholdMinor: config.approvalThresholdMinor, policyCurrency: config.currency,
    waitMs: config.timeoutSeconds * 1000, settleMs: config.settleSeconds * 1000, onProgress: message => console.error(message) });
  const receipts = evidence.afterApproval?.refunds ?? evidence.beforeApproval?.refunds;
  return { check: "refund-workflow", status: evidence.status, reason: evidence.reason, currency: evidence.currency,
    refundCount: receipts?.length ?? null, totalMinor: receipts?.reduce((n, r) => n + r.amountMinor, 0) ?? null, evidence };
}

function initConfig() {
  try {
    writeFileSync(defaultConfig, "# Run all six checks against the bundled reference workflow using synthetic data.\ntarget: reference\nvariant: fixed\n", { flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("quipx.yml already exists. Run quipx check to use it or edit it to change the checks.");
    throw new Error("Could not create quipx.yml in the current directory.");
  }
  console.log("Created quipx.yml with all six reference checks. Run quipx check to try them.");
}

function render(report, format) {
  if (format === "json") return JSON.stringify(report, null, 2);
  const markdown = format === "markdown";
  const title = "Quipx " + report.status + " | " + report.target;
  const lines = [markdown ? "## " + title : title];
  if (report.reason) lines.push(report.reason);
  for (const row of report.results) {
    const label = row.check + (row.variant ? " (" + row.variant + ")" : "");
    let status = row.status;
    if (!markdown && process.stdout.isTTY && !("NO_COLOR" in process.env)) {
      status = "\x1b[" + ({ PASS: "32", FAIL: "31", INCONCLUSIVE: "33" }[status]) + "m" + status + "\x1b[0m";
    }
    const total = row.currency === "usd" ? "USD " + (row.totalMinor / 100).toFixed(2) :
      row.totalMinor + " " + (row.currency ?? "").toUpperCase() + " minor units";
    lines.push((markdown ? "\n- " : "") + label + " | " + status + " | " + row.reason +
      (row.refundCount == null ? "" : " " + row.refundCount + " refund(s), " + total + ".") +
      (row.chargeId ? " Stripe IDs: " + [row.chargeId, ...(row.refundIds ?? [])].join(", ") + "." : ""));
  }
  return lines.join("\n");
}

async function main(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      config: { type: "string" }, format: { type: "string", default: "text" },
      help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
    } });
  } catch (error) {
    const message = error.message.split(" To specify a positional argument", 1)[0];
    throw new Error(`${message} See quipx --help.`);
  }
  const { values, positionals } = parsed;
  const [command] = positionals;
  if (values.version) {
    console.log(require("./package.json").version);
    return;
  }
  if (values.help || args.length === 0) {
    if (Object.hasOwn(commandHelp, command)) console.log(commandHelp[command]);
    else console.log(Object.values(commandHelp).map(help => help.split("\n", 1)[0]).join("\n") +
      "\nquipx --version\n\nRun quipx <command> --help for options and defaults.");
    return;
  }
  if (!["json", "text", "markdown"].includes(values.format)) throw new Error("Choose text, json, or markdown for --format.");
  let target = "setup";
  let report;
  try {
    if (positionals.length !== 1 || !Object.hasOwn(commandHelp, command)) throw new Error("Choose init, demo, or check. See quipx --help.");
    const liveKeyVariable = stripeKeyVariables.find(name => /^(sk|rk)_live_/i.test(process.env[name]?.trim() ?? ""));
    if (liveKeyVariable) {
      const reason = "Live Stripe keys are blocked. Set " + liveKeyVariable + " to a Stripe Sandbox key or clear it.";
      console.error(reason);
      if (values.format !== "text") console.log(render({ target, status: "FAIL", results: [], reason }, values.format));
      process.exitCode = 1;
      return;
    }
    if (command === "init") {
      if (values.config || values.format !== "text") throw new Error("Run quipx init to create quipx.yml in the current directory.");
      initConfig();
      return;
    }
    let results, status, reason;
    if (command === "demo") {
      if (values.config) throw new Error("Use check to run a config.");
      target = "reference demo comparison";
      results = [await reference("retry", "buggy", 0), await reference("retry", "fixed", 0)];
      status = results[0].status === "FAIL" && results[1].status === "PASS" ? "PASS" : "FAIL";
      reason = "This demo passes when the buggy retry fails and the fixed retry passes.";
    } else {
      const { loadConfig } = require("./quipx-config.cjs");
      const config = loadConfig(values.config ?? defaultConfig);
      if (config.target === "sandbox") {
        target = "Stripe Sandbox agent";
        const { runSandboxChecks } = require("./quipx-sandbox.cjs");
        const stripe = sandboxReader();
        const adapter = loadAdapter(config);
        results = await runSandboxChecks(config, stripe, adapter);
      } else if (config.target === "staging") {
        target = "Stripe Sandbox staging";
        results = [await staging(config)];
      } else {
        target = "reference simulation";
        results = await Promise.all(config.checks.map(name => reference(name, config.variant, config.approvalThresholdMinor)));
      }
      status = results.some(row => row.status === "FAIL") ? "FAIL" : results.find(row => row.status !== "PASS")?.status ?? "PASS";
    }
    report = { target, status, results, reason };
  } catch (error) {
    report = { target, status: "INCONCLUSIVE", reason: error.code === "MODULE_NOT_FOUND"
      ? "A Quipx dependency is missing. Run npm ci in the source checkout or reinstall Quipx in your project."
      : error.message, results: [] };
  }
  console.log(render(report, values.format));
  process.exitCode = { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 }[report.status];
}
module.exports = { render };
if (require.main === module) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 2; });
}
