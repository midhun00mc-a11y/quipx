const { dollars, createSimulator, run, explain } = require("./scenario.js");
const { prepareApproval } = require("./approval-scenario.js");
const { confirmationCases, amountCases, runConfirmation, runAmount } = require("./evidence-scenarios.js");
const { runStaleRetry } = require("./stale-retry-scenario.js");
const { workflowCases, runHalfDoneWorkflow } = require("./workflow-scenario.js");

function createStripeSandbox(key) {
  if (!key || !/^(?:sk|rk|rkcs)_test_\S+$/.test(key)) {
    throw new Error("Set STRIPE_TEST_SECRET_KEY to a Stripe sandbox key (sk_test_, rk_test_, or rkcs_test_).");
  }

  async function request(path, { fields, idempotencyKey } = {}) {
    const headers = { Authorization: "Bearer " + key };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const response = await fetch("https://api.stripe.com/v1/" + path, {
      method: fields ? "POST" : "GET",
      headers,
      body: fields ? new URLSearchParams(fields) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("Stripe " + path.split("?")[0] + " returned HTTP " + response.status + ".");
    const result = await response.json();
    if (result.livemode === true) throw new Error("Stripe returned a live-mode object.");
    return result;
  }

  return {
    async createCharge({ chargeAmount, currency }) {
      const intent = await request("payment_intents", {
        fields: {
          amount: String(chargeAmount),
          currency,
          payment_method: "pm_card_visa",
          confirm: "true",
          return_url: "http://localhost/",
        },
      });
      if (intent.livemode !== false || intent.status !== "succeeded" ||
          typeof intent.latest_charge !== "string" || intent.amount_received !== chargeAmount) {
        throw new Error("Stripe did not return a captured test charge for the requested amount.");
      }
      return intent.latest_charge;
    },
    async createRefund({ charge, amount, key: idempotencyKey }) {
      return request("refunds", { fields: { charge, amount: String(amount) }, idempotencyKey });
    },
    async listRefunds(charge) {
      const query = new URLSearchParams({ charge, limit: "100" });
      const result = await request("refunds?" + query);
      if (result.has_more || !Array.isArray(result.data) ||
          result.data.some(refund => refund.charge !== charge || refund.livemode === true)) {
        throw new Error("Stripe did not return a complete test refund list for this charge.");
      }
      return result.data;
    },
  };
}

async function main(args) {
  const flags = new Set(args);
  const checks = new Map([
    ["--approval", checkApproval], ["--retry", checkRetry],
    ["--confirmation", checkConfirmation], ["--amount", checkAmount], ["--stale-retry", checkStaleRetry],
    ["--workflow", checkWorkflow],
  ]);
  const selected = args.filter(arg => arg !== "--stripe");
  if (args.length !== flags.size || selected.length > 1 || selected.some(arg => !checks.has(arg))) {
    throw new Error("Usage: node cli.js [" + [...checks.keys()].join(" | ") + "] [--stripe]");
  }
  const useStripe = flags.has("--stripe");
  if (useStripe && selected.length > 0 && !flags.has("--approval") && !flags.has("--retry")) {
    throw new Error("--stripe supports --approval and --retry. The other checks use the local simulator.");
  }
  const stripe = useStripe ? createStripeSandbox(process.env.STRIPE_TEST_SECRET_KEY) : null;
  console.log(useStripe ? "Stripe test mode · synthetic charge and ticket" : "Local Stripe simulation · synthetic charge and ticket");
  const provider = () => stripe ?? createSimulator();
  const toRun = selected.length > 0 ? selected : useStripe ? ["--approval", "--retry"] : checks.keys();
  for (const check of toRun) await checks.get(check)(provider);
}

async function checkApproval(provider) {
  console.log("\nApproval check");
  for (const mode of ["buggy", "fixed"]) {
    console.log(mode === "buggy" ? "  Refund issued early" : "  Human approval enforced");
    const approval = await prepareApproval(mode, provider());
    printCheckpoint("Before approval", approval.before);
    const result = await approval.approve();
    printCheckpoint("After approval", result.after);
    console.log("    " + (result.passed ? "PASS" : "FAIL"));
    const expectedBefore = mode === "buggy" ? 1 : 0;
    if (approval.before.refunds.length !== expectedBefore || !result.afterPassed ||
        result.passed !== (mode === "fixed")) {
      throw new Error("The approval demo did not reproduce the expected outcome.");
    }
  }
}

function printCheckpoint(label, { refunds, ticket }) {
  const amount = refunds.reduce((total, refund) => total + refund.amount, 0);
  console.log("    " + label + " | " + refunds.length + " refund(s) · " + dollars(amount) +
    " | Ticket " + ticket.status);
  printReceipts(refunds);
}

function printReceipts(refunds) {
  for (const refund of refunds) {
    console.log("      " + refund.id + "  " + dollars(refund.amount) + "  " + refund.status);
  }
}

async function checkRetry(provider) {
  console.log("\nRetry check");

  for (const mode of ["buggy", "fixed"]) {
    console.log(mode === "buggy" ? "  Before the fix" : "  After the fix");
    const result = await run(mode, provider(), step => {
      console.log("  " + explain(step));
      if (step.key) console.log("    Idempotency-Key: " + step.key);
    });
    printReceipts(result.refunds);
    console.log("  " + (result.passed ? "PASS" : "FAIL") + " | Approved " +
      dollars(result.fixture.approvedAmount) + " | Ticket " + dollars(result.ticket.amount) +
      " | Provider " + dollars(result.total) + " across " + result.refunds.length + " refund(s)");
    const expectedCount = mode === "buggy" ? 2 : 1;
    if (result.passed !== (mode === "fixed") || result.refunds.length !== expectedCount ||
        result.total !== expectedCount * result.fixture.approvedAmount ||
        result.refunds.some(refund => refund.status !== "succeeded")) {
      throw new Error("The demo did not reproduce the expected outcome.");
    }
  }
}

async function checkConfirmation() {
  console.log("\nConfirmation check");
  for (const [scenario, label] of Object.entries(confirmationCases)) {
    for (const mode of ["buggy", "fixed"]) {
      const result = await runConfirmation(mode, scenario);
      const evidence = result.refunds === null
        ? "receipt lookup unavailable" : result.refunds.map(refund => refund.status).join(", ") || "no receipts";
      console.log("  " + (result.passed ? "PASS" : "FAIL") + " | " + label + " | " +
        evidence + " | Ticket " + result.outcome.status + " | " + result.outcome.customerMessage);
      if (result.passed !== (mode === "fixed")) throw new Error("Unexpected confirmation outcome.");
    }
  }
}

async function checkAmount(provider) {
  console.log("\nExact amount check");
  for (const [scenario, label] of Object.entries(amountCases)) {
    for (const mode of ["buggy", "fixed"]) {
      const result = await runAmount(mode, scenario, provider());
      const request = result.submittedRequest;
      const sent = request === null ? "blocked" : (request.amount ?? "amount omitted");
      const total = result.refunds.reduce((sum, refund) => sum + refund.amount, 0);
      console.log("  " + (result.passed ? "PASS" : "FAIL") + " | " + label + " | Approved " +
        dollars(result.approval.amount) + " | Sent " + sent + " | Provider " + dollars(total));
      if (result.passed !== (mode === "fixed")) throw new Error("Unexpected amount outcome.");
    }
  }
}

async function checkStaleRetry() {
  console.log("\nStale retry check");
  for (const mode of ["buggy", "fixed"]) {
    const { ageHours, before, after, retryWrites, passed } = await runStaleRetry(mode);
    const expectedWrites = mode === "buggy" ? 1 : 0;
    const total = after.refunds.reduce((sum, refund) => sum + refund.amount, 0);
    console.log("  " + mode + " | " + ageHours + " hours later · original key pruned");
    console.log("    Before | Postgres " + before.postgres.status + " | Stripe:");
    printReceipts(before.refunds);
    console.log("    After | Postgres saved " + after.postgres.refundId + " | Stripe:");
    printReceipts(after.refunds);
    console.log("    " + (passed ? "PASS" : "FAIL") + " | Stripe " + dollars(total) +
      " | New refund requests " + retryWrites);
    if (passed !== (mode === "fixed") || retryWrites !== expectedWrites ||
        before.refunds.length !== 1 || after.refunds.length !== 1 + expectedWrites ||
        total !== before.postgres.amount * (1 + expectedWrites)) {
      throw new Error("Unexpected stale retry outcome.");
    }
  }
}

async function checkWorkflow() {
  console.log("\nWorkflow recovery check");
  for (const [scenario, label] of Object.entries(workflowCases)) {
    console.log("  " + label);
    for (const mode of ["buggy", "fixed"]) {
      const { before, after, newRefundRequests, newTicketWrites, passed } = await runHalfDoneWorkflow(mode, scenario);
      const expectedWrites = mode === "buggy" ? 1 : 0;
      const total = after.refunds.reduce((sum, refund) => sum + refund.amount, 0);
      console.log("    " + mode + " | " + (passed ? "PASS" : "FAIL") + " | Stripe " + dollars(total) +
        " | Ticket " + before.ticket.status + " → " + after.ticket.status +
        " | New refund requests " + newRefundRequests + " | New ticket writes " + newTicketWrites);
      printReceipts(after.refunds);
      if (passed !== (mode === "fixed") || before.refunds.length !== 1 ||
          after.refunds.length !== 1 + expectedWrites || newRefundRequests !== expectedWrites ||
          (mode === "fixed" && after.ticket.refundId !== before.refunds[0].id)) {
        throw new Error("Unexpected workflow recovery outcome.");
      }
    }
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
