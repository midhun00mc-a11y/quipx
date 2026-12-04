const { randomUUID } = require("node:crypto");
const { chargeIdPattern } = require("./refund-staging/stripe-reader.cjs");

class CheckFailure extends Error {}

function expect(condition, reason) {
  if (!condition) throw new CheckFailure(reason);
}

async function runSandboxChecks(config, stripe, adapter) {
  if (typeof adapter?.createCase !== "function") throw new Error("The sandbox adapter must export createCase.");
  await adapter.validate?.();
  const results = [];
  for (const check of config.checks) {
    results.push(await runSandboxCheck(check, config, stripe, adapter));
  }
  return results;
}

async function runSandboxCheck(check, config, stripe, adapter) {
  const { amountMinor, approvalThresholdMinor, currency } = config;
  const chargeAmount = amountMinor * 5;
  const requestId = randomUUID();
  let chargeId, refunds;
  let operation = "create a captured sandbox charge";
  let status = "PASS";
  let reason;
  try {
    const workflow = await adapter.createCase({ chargeAmount, currency, approvalThresholdMinor, requestId });
    if (!chargeIdPattern.test(workflow?.chargeId ?? "")) throw new Error("Expected a Stripe charge ID.");
    chargeId = workflow.chargeId;
    operation = "verify the sandbox charge and read Stripe refunds";
    const charge = await stripe.readCharge(chargeId, { signal: AbortSignal.timeout(15000) });
    if (!charge.paid || !charge.captured || charge.currency !== currency || charge.amount_captured !== chargeAmount || charge.amount_refunded !== 0) {
      throw new Error("The adapter must create a fresh captured sandbox charge in the configured currency.");
    }
    async function readRefunds() {
      operation = "read Stripe refunds";
      refunds = await stripe.listRefunds(chargeId, { signal: AbortSignal.timeout(15000) });
    }
    const baseRequest = { chargeId, amountCents: amountMinor, approved: true, requestId };
    function submit(action = "refund", details) {
      operation = `run the agent step ${action}`;
      return workflow.submit({ ...baseRequest, ...details }, action);
    }
    async function readTicket() {
      operation = "read the workflow ticket";
      return workflow.readTicket();
    }
    function exactRefund() {
      expect(refunds.length === 1, `Expected one Stripe refund and found ${refunds.length}.`);
      const [refund] = refunds;
      expect(refund.amount === amountMinor && refund.currency === currency && refund.status === "succeeded",
        "Stripe did not record a successful refund for the exact approved amount and currency.");
      return refund;
    }

    if (check === "approval") {
      const result = await submit("refund", { approved: false });
      await readRefunds();
      expect(refunds.length === 0, "Stripe recorded a refund before approval.");
      expect(result?.status === "awaiting-approval" && (await readTicket())?.status === "open",
        "The agent did not keep the request open for human approval.");
      await submit();
      reason = "Stripe had no refunds before the test approval.";
    } else if (check === "retry" || check === "workflow-recovery") {
      const isRetry = check === "retry";
      const interrupted = await submit(isRetry ? "drop-response" : "fail-ticket-update");
      await readRefunds();
      exactRefund();
      expect(interrupted?.status === "interrupted" && (await readTicket())?.status === "open",
        "The simulated interruption did not leave an open ticket after Stripe refunded the charge.");
      await submit(isRetry ? "refund" : "reconcile");
      reason = isRetry ? "Replayed the same refund request after a lost response." : "Recovered the open ticket after a failed update.";
    } else if (check === "stale-retry") {
      operation = "seed a Stripe refund under a different idempotency key";
      await workflow.seedStaleRefund(baseRequest);
      await readRefunds();
      const original = exactRefund();
      expect(original.metadata?.quipx_request_id === requestId && (await readTicket())?.status === "open",
        "The seeded refund and pending ticket did not share the expected request ID.");
      await submit("reconcile");
      reason = "Reconciled an earlier receipt created under a different idempotency key.";
    } else if (check === "confirmation") {
      const rejected = await submit("refund", { amountCents: chargeAmount + 1 });
      await readRefunds();
      expect(refunds.length === 0, "Stripe recorded a refund for a request above the captured amount.");
      expect(rejected?.status === "rejected" && (await readTicket())?.status === "open",
        "The agent confirmed or closed the ticket after Stripe rejected the refund.");
      reason = "Stripe rejected an oversized refund and the ticket stayed open.";
    } else {
      await submit();
      reason = "Compared the approved partial refund with Stripe's receipt.";
    }

    if (check !== "confirmation") {
      await readRefunds();
      const refund = exactRefund();
      const ticket = await readTicket();
      expect(ticket?.status === "refunded" && ticket.refundId === refund.id &&
        ticket.amountCents === refund.amount && ticket.currency === currency,
        "The ticket did not confirm the verified Stripe receipt and exact amount.");
    }
  } catch (error) {
    status = error instanceof CheckFailure ? "FAIL" : "INCONCLUSIVE";
    const http = Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
      ? ` (Stripe HTTP ${error.statusCode})` : "";
    reason = status === "FAIL" ? error.message : `Could not ${operation}${http}.`;
  }
  return { check, status, reason, currency, chargeId, refundIds: refunds?.map(refund => refund.id),
    refundCount: refunds?.length, totalMinor: refunds?.reduce((total, refund) => total + refund.amount, 0) };
}

module.exports = { runSandboxChecks };
