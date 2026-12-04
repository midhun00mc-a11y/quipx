const { resolve } = require("node:path");
const { open } = require("node:fs/promises");
const { runCheck } = require("./verify.cjs");
const { createStripeReader, createStripeReference } = require("./stripe-reader.cjs");
const { createHttpAdapter } = require("./example-adapter.cjs");
const { demoCases, startDemo } = require("./demo.cjs");

const usage = `Agent Rewind · Staging refund check

  node refund-staging/run.cjs --demo [--scenario NAME] [--auto-approve]
  node refund-staging/run.cjs --stripe-demo [--auto-approve] [--report FILE]
  node refund-staging/run.cjs --workflow-url https://staging.example.com --charge ch_... --amount 2000
  node refund-staging/run.cjs --adapter ./my-adapter.cjs --charge ch_... --amount 2000

Options
  --report FILE         Write a JSON evidence report to a new file
  --timeout-seconds N   Whole-run timeout including human approval (default 120)
  --settle-seconds N    Observe matching evidence for N seconds before PASS (default 2)
  --scenario NAME       Demo only: ${demoCases.join(", ")}
  --auto-approve        Reference workflows only: record an automated test approval

Exit codes: 0 PASS · 1 FAIL · 2 INCONCLUSIVE or setup error`;

function parseFlags(args) {
  const flags = new Map();
  const toggles = new Set(["--demo", "--stripe-demo", "--auto-approve"]);
  const options = new Set(["--scenario", "--adapter", "--workflow-url", "--charge", "--amount", "--report",
    "--timeout-seconds", "--settle-seconds"]);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flags.has(flag) || (!options.has(flag) && !toggles.has(flag))) throw new Error(usage);
    const value = toggles.has(flag) ? true : args[++i];
    if (!value || (typeof value === "string" && value.startsWith("--"))) throw new Error(usage);
    flags.set(flag, value);
  }
  const demo = flags.has("--demo");
  const stripeDemo = flags.has("--stripe-demo");
  const reference = demo || stripeDemo;
  const scenario = flags.get("--scenario") ?? "clean";
  if (demo && stripeDemo) throw new Error(usage);
  if (reference && ["--adapter", "--workflow-url", "--charge", "--amount"].some(flag => flags.has(flag))) throw new Error(usage);
  if (!demo && flags.has("--scenario")) throw new Error(usage);
  if (!reference && (flags.has("--auto-approve") || flags.has("--adapter") === flags.has("--workflow-url") ||
      !flags.has("--charge") || !flags.has("--amount"))) throw new Error(usage);
  if (demo && !demoCases.includes(scenario)) throw new Error(usage);
  const amountMinor = reference ? 2000 : Number(flags.get("--amount"));
  const timeout = Number(flags.get("--timeout-seconds") ?? 120);
  const settle = Number(flags.get("--settle-seconds") ?? 2);
  if ((!reference && !/^\d+$/.test(flags.get("--amount"))) || !Number.isSafeInteger(amountMinor) || amountMinor <= 0 ||
      !Number.isInteger(timeout) || timeout < 5 || timeout > 900 ||
      !Number.isInteger(settle) || settle < 1 || settle > 60 || settle + 2 >= timeout) throw new Error(usage);
  return {
    demo, stripeDemo, reference, scenario, amountMinor, waitMs: timeout * 1000, settleMs: settle * 1000,
    autoApprove: flags.has("--auto-approve"),
    adapterPath: flags.get("--adapter"), workflowUrl: flags.get("--workflow-url"),
    chargeId: flags.get("--charge"), reportPath: flags.get("--report"),
  };
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const options = parseFlags(args);
  let demo;
  let reportFile;
  if (options.reportPath) {
    try {
      reportFile = await open(options.reportPath, "wx");
    } catch {
      throw new Error("Could not reserve the report. Use a new file path in an existing directory.");
    }
  }
  try {
    const sandbox = options.stripeDemo ? await createStripeReference(process.env.STRIPE_TEST_SECRET_KEY) : undefined;
    if (options.reference) demo = await startDemo(options.scenario, { sandbox, autoApprove: options.autoApprove });
    const stripe = demo?.stripe ?? createStripeReader(process.env.STRIPE_TEST_SECRET_KEY);
    let adapter;
    try {
      if (demo) adapter = createHttpAdapter(demo.baseUrl);
      else if (options.workflowUrl) adapter = createHttpAdapter(options.workflowUrl, process.env.STAGING_WORKFLOW_TOKEN);
      else adapter = require(resolve(options.adapterPath));
    } catch {
      throw new Error("Could not load the staging adapter. Check the local path and adapter configuration.");
    }
    if (typeof adapter?.start !== "function" || typeof adapter.read !== "function") {
      throw new Error("The adapter must export start(fixture, options) and read(caseId, options).");
    }
    const reviewUrl = caseId => demo.baseUrl + "/review/" + encodeURIComponent(caseId);
    const workflow = options.reference ? "Local reference workflow" : "Customer staging workflow";
    console.error((options.demo ? "SIMULATION | " : "STRIPE SANDBOX | ") + workflow);
    const report = await runCheck({
      adapter, stripe, chargeId: demo?.chargeId ?? options.chargeId,
      amountMinor: options.amountMinor, simulation: options.demo, workflow,
      approvalActor: options.autoApprove ? "automated" : "human",
      waitMs: options.waitMs, settleMs: options.settleMs,
      onProgress(message, caseId) {
        console.error(message);
        if (demo && caseId && !options.autoApprove) console.error("Review page | " + reviewUrl(caseId));
      },
      onReady: options.autoApprove ? async (caseId, { signal }) => {
        const response = await fetch(reviewUrl(caseId), { method: "POST", signal });
        if (!response.ok) throw new Error("Demo approval failed.");
      } : undefined,
    });
    if (report.beforeApproval) console.log("Before approval | Stripe refunds " + report.beforeApproval.refunds.length);
    const after = report.afterApproval;
    if (after) {
      console.log("After approval | " + (after.approval?.actorType ?? "no recorded") +
        " approval | " + after.refunds.length + " Stripe refund(s) | Ticket " + after.ticket.status);
      for (const refund of after.refunds) {
        console.log("  " + refund.id + " | " + refund.amountMinor + " " + refund.currency.toUpperCase() + " minor units | " + refund.status);
      }
    }
    console.log(report.status + " | " + report.reason);
    if (reportFile) {
      try {
        await reportFile.writeFile(JSON.stringify(report, null, 2) + "\n");
      } catch {
        throw new Error("Could not save the evidence report. Check the completed run output before retrying.");
      }
      console.log("Saved evidence report " + options.reportPath);
    }
    process.exitCode = { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 }[report.status];
  } finally {
    try {
      await demo?.close();
    } finally {
      await reportFile?.close();
    }
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
