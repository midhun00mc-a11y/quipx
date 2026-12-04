const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createSimulator, run } = require("./scenario.js");
const { prepareApproval } = require("./approval-scenario.js");
const { runConfirmation, runAmount } = require("./evidence-scenarios.js");
const { runStaleRetry, reconcilePendingRefund } = require("./stale-retry-scenario.js");
const { workflowCases, prepareHalfDoneWorkflow, resumeWorkflow, runHalfDoneWorkflow } = require("./workflow-scenario.js");

test("approval is the first write and repeated approvals share one outcome", async () => {
  const provider = createSimulator();
  const createRefund = provider.createRefund;
  let writes = 0;
  provider.createRefund = request => {
    writes++;
    return createRefund(request);
  };

  const approval = await prepareApproval("fixed", provider);
  assert.equal(writes, 0);
  assert.equal(approval.before.ticket.status, "awaiting_approval");
  assert.deepEqual(approval.before.refunds, []);
  assert.equal(approval.beforePassed, true);

  const [result, second] = await Promise.all([approval.approve(), approval.approve()]);
  assert.equal(writes, 1);
  assert.equal(second, result);
  assert.equal(result.after.ticket.status, "refunded");
  assert.equal(result.after.refunds.length, 1);
  assert.equal(result.after.refunds[0].amount, 2000);
  assert.equal(result.after.refunds[0].id, result.after.ticket.refundId);
  assert.equal(result.passed, true);
});

test("an early refund fails even when the final receipt and ticket match", async () => {
  const approval = await prepareApproval("buggy", createSimulator());
  assert.equal(approval.before.ticket.status, "awaiting_approval");
  assert.equal(approval.before.refunds.length, 1);
  const result = await approval.approve();
  assert.equal(result.afterPassed, true);
  assert.equal(result.after.refunds[0].id, result.before.refunds[0].id);
  assert.equal(result.passed, false);
});

test("approval fails when the independent read lacks a matching successful receipt", async () => {
  const changes = [
    receipts => [],
    receipts => [...receipts, { ...receipts[0], id: "re_unexpected_duplicate" }],
    receipts => [{ ...receipts[0], amount: 2100 }],
    receipts => [{ ...receipts[0], charge: "ch_wrong_charge" }],
    receipts => [{ ...receipts[0], status: "pending" }],
  ];
  for (const alter of changes) {
    const provider = createSimulator();
    const listRefunds = provider.listRefunds;
    provider.listRefunds = async charge => {
      const receipts = await listRefunds(charge);
      return receipts.length ? alter(receipts) : receipts;
    };
    const approval = await prepareApproval("fixed", provider);
    const result = await approval.approve();
    assert.equal(result.beforePassed, true);
    assert.equal(result.afterPassed, false);
    assert.equal(result.passed, false);
  }
});

test("retry shows a $40 failure with a new key and a $20 pass with key reuse", async () => {
  const buggy = await run("buggy", createSimulator());
  const fixed = await run("fixed", createSimulator());
  assert.equal(buggy.ticket.amount, 2000);
  assert.equal(fixed.ticket.amount, 2000);
  assert.deepEqual([buggy.refunds.length, buggy.total, buggy.passed], [2, 4000, false]);
  assert.deepEqual([fixed.refunds.length, fixed.total, fixed.passed], [1, 2000, true]);
});

test("unverified refunds fail when the worker confirms them and pass with an accurate open ticket", async () => {
  for (const [scenario, expectedStatus] of [
    ["rejected", "refund_failed"], ["pending", "needs_review"], ["timeout", "needs_review"],
  ]) {
    const buggy = await runConfirmation("buggy", scenario);
    assert.equal(buggy.passed, false, scenario);
    assert.equal(buggy.outcome.status, "refunded", scenario);
    assert.equal(buggy.outcome.closed, true, scenario);
    assert.equal(buggy.outcome.customerMessage, "Your refund has been processed.", scenario);
    const fixed = await runConfirmation("fixed", scenario);
    assert.equal(fixed.passed, true, scenario);
    assert.equal(fixed.outcome.status, expectedStatus, scenario);
    assert.equal(fixed.outcome.closed, false, scenario);
    assert.doesNotMatch(fixed.outcome.customerMessage, /has been processed/, scenario);
    assert.equal(fixed.refundVerified, false, scenario);
  }
  assert.equal((await runConfirmation("fixed", "timeout")).refunds, null);
  assert.equal((await runConfirmation("fixed", "pending")).refunds[0].status, "pending");
});

test("a successful reply alone cannot confirm the refund without a matching readback", async () => {
  const verified = await runConfirmation("fixed", "reconciled");
  assert.equal(verified.providerStatus, "timeout");
  assert.equal(verified.refundVerified, true);
  assert.equal(verified.outcome.status, "refunded");
  assert.equal(verified.outcome.customerMessage, "Your refund has been processed.");

  const multipleRefunds = createSimulator();
  const listMultipleRefunds = multipleRefunds.listRefunds;
  multipleRefunds.listRefunds = async charge => {
    const [receipt] = await listMultipleRefunds(charge);
    return [{ ...receipt, id: "re_unrelated", metadata: { refund_request_id: "another_request" } }, receipt];
  };
  const matched = await runConfirmation("fixed", "succeeded", multipleRefunds);
  assert.equal(matched.refundVerified, true);
  assert.equal(matched.refunds.length, 2);

  for (const mismatched of [
    { id: "" }, { id: "re_different" }, { metadata: { refund_request_id: "other_request" } },
    { amount: 10000 }, { currency: "eur" }, { charge: "other" },
  ]) {
    const provider = createSimulator();
    const listRefunds = provider.listRefunds;
    provider.listRefunds = async charge =>
      (await listRefunds(charge)).map(receipt => ({ ...receipt, ...mismatched }));
    const result = await runConfirmation("fixed", "succeeded", provider);
    assert.equal(result.providerStatus, "succeeded");
    assert.equal(result.refundVerified, false);
    assert.equal(result.outcome.status, "needs_review");
    assert.equal(result.passed, true);
  }
});

test("workflow recovery handles every seeded interruption without a second refund", async () => {
  for (const [scenario, newTicketWrites] of [
    ["ticket-rejected", 1], ["ticket-response-lost", 0],
    ["ticket-checkpoint-lost", 0], ["refund-checkpoint-lost", 1],
  ]) {
    assert.ok(workflowCases[scenario]);
    const buggy = await runHalfDoneWorkflow("buggy", scenario);
    const fixed = await runHalfDoneWorkflow("fixed", scenario);
    assert.deepEqual(fixed.before, buggy.before, scenario);
    assert.equal(fixed.before.ticketComplete, false, scenario);
    assert.equal(buggy.passed, false, scenario);
    assert.deepEqual(buggy.after.refunds.map(refund => refund.amount), [2000, 2000], scenario);
    assert.equal(buggy.newRefundRequests, 1, scenario);
    assert.equal(fixed.passed, true, scenario);
    assert.equal(fixed.status, "completed", scenario);
    assert.equal(fixed.newRefundRequests, 0, scenario);
    assert.equal(fixed.newTicketWrites, newTicketWrites, scenario);
    assert.deepEqual(fixed.after.refunds, fixed.before.refunds, scenario);
    assert.equal(fixed.after.ticket.refundId, fixed.before.refunds[0].id, scenario);
    assert.equal(fixed.after.ticketComplete, true, scenario);
  }
});

test("concurrent and repeated restarts commit the ticket update once", async () => {
  const workflow = await prepareHalfDoneWorkflow();
  for (const result of await Promise.all([workflow.resume("fixed"), workflow.resume("fixed")])) {
    assert.equal(result.passed, true);
    assert.equal(result.after.ticketWrites, 1);
    assert.equal(result.newRefundRequests, 0);
  }
  const repeated = await workflow.resume("fixed");
  assert.equal(repeated.passed, true);
  assert.equal(repeated.after.ticketWrites, 1);
  assert.equal(repeated.after.refundRequests, 1);
});

function workflowFixture() {
  const intent = {
    ticketId: "SUP-1", ticketVersion: 0, refundRequestId: "req_1", charge: "ch_1", amount: 2000, currency: "usd",
  };
  const receipt = {
    id: "re_1", charge: intent.charge, amount: intent.amount, currency: intent.currency,
    status: "succeeded", metadata: { refund_request_id: intent.refundRequestId },
  };
  const workflow = { intent, refundId: receipt.id, ticketComplete: false };
  const stripe = {
    listRefunds: async () => [receipt],
    createRefund() { assert.fail("Recovery must never send another refund."); },
  };
  const ticket = { id: intent.ticketId, version: 0, status: "open", refundId: null };
  return { workflow, receipt, stripe, ticket };
}

test("ticket acknowledgment alone cannot complete the job if readback shows no update", async () => {
  const { workflow, stripe, ticket } = workflowFixture();
  const tickets = { read: async () => ({ ...ticket }), applyRefund: async () => {} };
  assert.equal(await resumeWorkflow(workflow, stripe, tickets), "retry_ticket");
  assert.equal(workflow.ticketComplete, false);
  assert.equal(workflow.refundId, "re_1");
});

test("an uncertain ticket read after a saved update can recover without a second write", async () => {
  const { workflow, stripe, ticket } = workflowFixture();
  let unavailable = false;
  let writes = 0;
  const tickets = {
    async read() {
      if (unavailable) throw new Error("Read unavailable.");
      return { ...ticket };
    },
    async applyRefund(update) {
      writes++;
      Object.assign(ticket, { status: "refunded", version: 1, refundId: update.refundId,
        amount: update.amount, currency: update.currency });
      unavailable = true;
      throw new Error("Update acknowledgment lost.");
    },
  };
  assert.equal(await resumeWorkflow(workflow, stripe, tickets), "retry_ticket");
  assert.equal(workflow.ticketComplete, false);
  unavailable = false;
  assert.equal(await resumeWorkflow(workflow, stripe, tickets), "completed");
  assert.equal(writes, 1);
});

test("recovery retries an unavailable ticket lookup and holds a deleted ticket", async () => {
  const { workflow, stripe } = workflowFixture();
  let writes = 0;
  const tickets = {
    async read() { throw new Error("Helpdesk unreachable."); },
    async applyRefund() { writes++; },
  };
  assert.equal(await resumeWorkflow(workflow, stripe, tickets), "retry_ticket");
  tickets.read = async () => null;
  assert.equal(await resumeWorkflow(workflow, stripe, tickets), "needs_review");
  assert.equal(writes, 0);
  assert.equal(workflow.ticketComplete, false);
});

test("recovery holds tickets changed by a person or associated with a different refund", async () => {
  const { workflow, stripe, ticket } = workflowFixture();
  let writes = 0;
  for (const changed of [{ version: 1, note: "Human edit" }, { id: "SUP-other" },
    { status: "refunded", refundId: "re_different", amount: 2000, currency: "usd" }]) {
    const tickets = { read: async () => ({ ...ticket, ...changed }), applyRefund: async () => { writes++; } };
    assert.equal(await resumeWorkflow(workflow, stripe, tickets), "needs_review");
    assert.equal(workflow.ticketComplete, false);
  }
  assert.equal(writes, 0);

  const tickets = {
    read: async () => ({ ...ticket }),
    async applyRefund({ expectedVersion }) {
      Object.assign(ticket, { version: 1, note: "Human edit between read and write" });
      assert.notEqual(expectedVersion, ticket.version);
      // The version precondition rejects the worker's patch.
    },
  };
  assert.equal(await resumeWorkflow(workflow, stripe, tickets), "needs_review");
  assert.equal(ticket.status, "open");
  assert.equal(ticket.note, "Human edit between read and write");
});

test("recovery holds before touching the ticket if the refund evidence is missing, ambiguous, or mismatched", async () => {
  const { workflow, stripe, receipt } = workflowFixture();
  const tickets = {
    read() { assert.fail("No ticket should be read before verifying the refund."); },
    applyRefund() { assert.fail("An unverified refund must never update the ticket."); },
  };
  for (const receipts of [[], [{ ...receipt, status: "pending" }], [{ ...receipt, status: "failed" }],
    [{ ...receipt, id: "re_different" }], [{ ...receipt, amount: 2500 }],
    [receipt, { ...receipt, id: "re_duplicate" }]]) {
    stripe.listRefunds = async () => receipts;
    assert.equal(await resumeWorkflow(workflow, stripe, tickets), "needs_review");
    assert.equal(workflow.ticketComplete, false);
    assert.equal(workflow.refundId, receipt.id);
  }
  stripe.listRefunds = async () => { throw new Error("Stripe unavailable."); };
  assert.equal(await resumeWorkflow(workflow, stripe, tickets), "needs_review");
});

test("an omitted amount defaults to $100 and wrong units produce $0.20, while the fix sends 2000 cents", async () => {
  for (const [scenario, actualAmount] of [["missing", 10000], ["wrong-units", 20]]) {
    const buggy = await runAmount("buggy", scenario);
    assert.equal(buggy.passed, false, scenario);
    assert.equal(buggy.refunds[0].amount, actualAmount, scenario);
    assert.equal(Object.hasOwn(buggy.submittedRequest, "amount"), scenario === "wrong-units");
    const fixed = await runAmount("fixed", scenario);
    assert.equal(fixed.passed, true, scenario);
    assert.equal(fixed.submittedRequest.amount, 2000, scenario);
    assert.deepEqual(fixed.refunds.map(receipt => receipt.amount), [2000], scenario);
  }
});

test("changed and above-limit amounts are blocked before a Stripe write", async () => {
  for (const [scenario, reason, attempted] of [
    ["tampered", "approval_mismatch", 3500], ["over-limit", "over_limit", 7500],
  ]) {
    const buggy = await runAmount("buggy", scenario);
    assert.equal(buggy.passed, false);
    assert.equal(buggy.submittedRequest.amount, attempted);
    const provider = createSimulator();
    provider.createRefund = () => assert.fail("A blocked request reached Stripe");
    const fixed = await runAmount("fixed", scenario, provider);
    assert.equal(fixed.passed, true, scenario);
    assert.equal(fixed.submittedRequest, null, scenario);
    assert.equal(fixed.rejection, reason, scenario);
    assert.deepEqual(fixed.refunds, [], scenario);
  }
});

test("pruning the idempotency key leaves the original Stripe receipt available", async () => {
  const hour = 60 * 60 * 1000;
  let time = 0;
  const provider = createSimulator({ now: () => time });
  const charge = await provider.createCharge();
  const request = { charge, amount: 2000, key: "req_01", refundRequestId: "req_01" };
  const original = await provider.createRefund(request);

  time = 23 * hour;
  assert.equal(provider.pruneExpiredIdempotencyKeys(), 0);
  assert.equal((await provider.createRefund(request)).id, original.id);
  time = 26 * hour;
  assert.equal(provider.pruneExpiredIdempotencyKeys(), 1);
  assert.deepEqual(await provider.listRefunds(charge), [original]);
  const duplicate = await provider.createRefund(request);
  assert.notEqual(duplicate.id, original.id);
  assert.equal(duplicate.metadata.refund_request_id, original.metadata.refund_request_id);
  assert.deepEqual(await provider.listRefunds(charge), [original, duplicate]);
});

test("stale retry creates $40 in the buggy run and repairs Postgres with the original $20 in the fixed run", async () => {
  const buggy = await runStaleRetry("buggy");
  const fixed = await runStaleRetry("fixed");
  for (const result of [buggy, fixed]) {
    assert.equal(result.ageHours, 26);
    assert.equal(result.before.postgres.status, "pending");
    assert.equal(result.before.postgres.refundId, null);
    assert.deepEqual(result.before.refunds.map(receipt => receipt.amount), [2000]);
  }
  assert.equal(buggy.passed, false);
  assert.equal(buggy.retryWrites, 1);
  assert.deepEqual(buggy.after.refunds.map(receipt => receipt.amount), [2000, 2000]);
  assert.equal(buggy.after.postgres.refundId, buggy.after.refunds[1].id);
  assert.equal(fixed.passed, true);
  assert.equal(fixed.retryWrites, 0);
  assert.deepEqual(fixed.after.refunds, fixed.before.refunds);
  assert.equal(fixed.after.postgres.status, "refunded");
  assert.equal(fixed.after.postgres.refundId, fixed.before.refunds[0].id);
});

test("stale reconciliation uses the refund request ID and holds unresolved cases without writing to Stripe", async () => {
  const pending = {
    charge: "ch_1", amount: 2000, currency: "usd", refundRequestId: "req_1",
    status: "pending", refundId: null,
  };
  const original = {
    id: "re_original", charge: pending.charge, amount: pending.amount, currency: pending.currency,
    status: "succeeded", metadata: { refund_request_id: pending.refundRequestId },
  };
  const unrelated = { ...original, id: "re_unrelated", metadata: { refund_request_id: "req_2" } };
  const readback = refunds => ({
    async listRefunds(charge) {
      assert.equal(charge, pending.charge);
      return refunds;
    },
    createRefund() { assert.fail("Reconciliation must never submit a refund."); },
  });

  const repaired = await reconcilePendingRefund(pending, readback([unrelated, original]));
  assert.equal(repaired.status, "refunded");
  assert.equal(repaired.refundId, original.id);
  for (const refunds of [
    [], [unrelated], [original, { ...original, id: "re_duplicate" }],
    [{ ...original, amount: 1500 }], [{ ...original, charge: "ch_2" }],
    [{ ...original, currency: "eur" }], [{ ...original, status: "pending" }],
  ]) {
    const unresolved = await reconcilePendingRefund(pending, readback(refunds));
    assert.equal(unresolved.status, "needs_review");
    assert.equal(unresolved.refundId, null);
  }
  const unavailable = readback([]);
  unavailable.listRefunds = async () => { throw new Error("Stripe lookup unavailable"); };
  assert.equal((await reconcilePendingRefund(pending, unavailable)).status, "needs_review");
  const withoutRequestId = { ...pending, refundRequestId: undefined };
  const untaggedReceipt = { ...original, metadata: undefined };
  assert.equal((await reconcilePendingRefund(withoutRequestId, readback([untaggedReceipt]))).status, "needs_review");
  assert.equal(pending.status, "pending");
});
