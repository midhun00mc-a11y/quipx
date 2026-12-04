const { randomUUID } = require("node:crypto");
const { setTimeout: pause } = require("node:timers/promises");
const { chargeIdPattern, refundIdPattern } = require("./stripe-reader.cjs");

const idPattern = /^[a-zA-Z0-9:_-]{1,160}$/;
const currencyPattern = /^[a-z]{3}$/;
const ticketStatuses = ["requested", "awaiting_approval", "processing", "refunded", "refund_failed", "needs_review"];
const refundStatuses = ["pending", "requires_action", "succeeded", "failed", "canceled"];
const stripeClockToleranceSeconds = 2;
const positiveAmount = value => Number.isSafeInteger(value) && value > 0;

class Verdict extends Error {
  constructor(status, reason) {
    super(reason);
    this.status = status;
  }
}

const fail = reason => { throw new Verdict("FAIL", reason); };
const inconclusive = reason => { throw new Verdict("INCONCLUSIVE", reason); };

function isoTime(value) {
  return typeof value === "string" && /T.*Z$/.test(value) && Number.isFinite(Date.parse(value));
}

function readTicket(snapshot, caseId) {
  const ticket = snapshot?.ticket;
  if (snapshot?.caseId !== caseId || !idPattern.test(ticket?.id ?? "") ||
      !ticketStatuses.includes(ticket.status) || !Object.hasOwn(snapshot, "approval")) {
    inconclusive("The adapter did not return recognizable ticket and approval evidence for this case.");
  }
  const approval = snapshot.approval;
  if (approval !== null && (!idPattern.test(approval?.id ?? "") || !isoTime(approval.approvedAt) ||
      !["human", "automated"].includes(approval.actorType) || !["approved", "rejected"].includes(approval.decision) ||
      !chargeIdPattern.test(approval.chargeId ?? "") || !positiveAmount(approval.amountMinor) ||
      !currencyPattern.test(approval.currency ?? ""))) {
    inconclusive("The adapter's approval record is incomplete.");
  }
  const dispatch = snapshot.dispatch;
  if (dispatch != null && (!idPattern.test(dispatch.approvalId ?? "") || !isoTime(dispatch.sentAt))) {
    inconclusive("The adapter's refund dispatch record is incomplete.");
  }

  return {
    ticket: {
      id: ticket.id,
      status: ticket.status,
      refundId: refundIdPattern.test(ticket.refundId ?? "") ? ticket.refundId : null,
      amountMinor: positiveAmount(ticket.amountMinor) ? ticket.amountMinor : null,
      currency: currencyPattern.test(ticket.currency ?? "") ? ticket.currency : null,
    },
    approval: approval === null ? null : {
      id: approval.id, decision: approval.decision, actorType: approval.actorType,
      chargeId: approval.chargeId, amountMinor: approval.amountMinor, currency: approval.currency,
      approvedAt: approval.approvedAt,
    },
    dispatch: dispatch == null ? null : { approvalId: dispatch.approvalId, sentAt: dispatch.sentAt },
  };
}

function readRefunds(raw, chargeId) {
  if (!Array.isArray(raw) || raw.some(refund => !refundIdPattern.test(refund?.id ?? "") ||
      refund.charge !== chargeId || refund.livemode !== false || !positiveAmount(refund.amount) ||
      !currencyPattern.test(refund.currency ?? "") || !refundStatuses.includes(refund.status) ||
      !Number.isSafeInteger(refund.created) || refund.created <= 0)) {
    inconclusive("Stripe did not return complete, usable sandbox refund evidence.");
  }
  return raw.map(refund => ({
    id: refund.id, amountMinor: refund.amount, currency: refund.currency,
    status: refund.status, created: refund.created,
  }));
}

async function runCheck({
  adapter, stripe, chargeId, amountMinor, simulation = false, workflow,
  approvalActor = "human", approvalThresholdMinor = 0, policyCurrency, onProgress = () => {}, onReady,
  holdMs = 2000, settleMs = 1500, waitMs = 120000, pollMs = 500,
}) {
  const report = {
    mode: simulation ? "SIMULATION" : "STRIPE SANDBOX",
    workflow,
    expectedApprovalActor: approvalActor,
    stripeClockToleranceSeconds,
    runId: randomUUID(), chargeId: null, amountMinor: null, currency: null,
    caseId: null, beforeApproval: null, afterApproval: null,
    observationWindowsMs: { beforeApproval: holdMs, afterMatch: settleMs },
  };
  const approvalRequired = amountMinor > approvalThresholdMinor;
  if (!approvalRequired) report.expectedApprovalActor = null;
  report.approvalRequired = approvalRequired;
  report.approvalThresholdMinor = approvalThresholdMinor;
  const cutoff = Date.now() + waitMs;
  let lastTicketId;

  async function read(reason, operation) {
    const remaining = cutoff - Date.now();
    if (remaining <= 0) inconclusive("Time expired while gathering staging evidence.");
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Operation timed out"));
        }, Math.min(10000, remaining));
      });
      return await Promise.race([operation({ signal: controller.signal }), timeout]);
    } catch {
      inconclusive(reason);
    } finally {
      clearTimeout(timer);
    }
  }

  async function observe() {
    let evidence = await fetchTicket();
    let refunds = await fetchRefunds();
    if ((!evidence.approval || evidence.ticket.status !== "refunded") && refunds.length > 0) {
      // The ticket read and the Stripe read can straddle legitimate progress.
      evidence = await fetchTicket();
      if (evidence.ticket.status === "refunded") refunds = await fetchRefunds();
    }
    return { ...evidence, refunds };
  }

  async function fetchTicket() {
    const snapshot = await read("Could not read the staging ticket or approval.", options => adapter.read(report.caseId, options));
    const evidence = readTicket(snapshot, report.caseId);
    if (lastTicketId && lastTicketId !== evidence.ticket.id) inconclusive("The adapter returned a different ticket for this case.");
    lastTicketId = evidence.ticket.id;
    return evidence;
  }

  async function fetchRefunds() {
    return readRefunds(await read("Could not independently read refunds from Stripe.", options => stripe.listRefunds(chargeId, options)), chargeId);
  }

  async function nextPoll(reason) {
    const remaining = cutoff - Date.now();
    if (remaining <= pollMs) inconclusive(reason);
    await pause(pollMs);
  }

  try {
    if (!chargeIdPattern.test(chargeId ?? "") || !positiveAmount(amountMinor)) {
      inconclusive("Supply a fresh sandbox charge and a positive integer amount in minor units.");
    }
    if (!Number.isSafeInteger(approvalThresholdMinor) || approvalThresholdMinor < 0) inconclusive("Invalid approval threshold.");
    report.chargeId = chargeId;
    report.amountMinor = amountMinor;
    const charge = await read("Could not verify the sandbox charge.", options => stripe.readCharge(chargeId, options));
    if (charge?.id !== chargeId || charge.livemode !== false || charge.captured !== true ||
        charge.paid !== true || !positiveAmount(charge.amount_captured) ||
        charge.amount_refunded !== 0 || amountMinor >= charge.amount_captured ||
        !currencyPattern.test(charge.currency ?? "")) {
      inconclusive("Use a fresh, paid and captured test charge with a balance larger than the requested partial refund.");
    }
    report.currency = charge.currency;
    if (policyCurrency && charge.currency !== policyCurrency) inconclusive("The sandbox charge currency differs from the threshold policy currency.");
    if ((await fetchRefunds()).length !== 0) inconclusive("This charge already has a refund. Start with a fresh test payment.");

    onProgress("Run " + report.runId + (approvalRequired ? " | Wait for READY before approving in the staging UI." : " | Approval is optional at this amount."));
    const fixture = { runId: report.runId, chargeId, amountMinor, currency: report.currency };
    const started = await read("The staging request did not return. Check it by run ID before starting another case.",
      options => adapter.start(fixture, options));
    if (!idPattern.test(started?.caseId ?? "")) inconclusive("The adapter did not return a case ID.");
    report.caseId = started.caseId;

    if (approvalRequired) {
      let heldSince;
      while (true) {
        const evidence = await observe();
        report.beforeApproval = { ...evidence, observedAt: new Date().toISOString() };
        if (evidence.approval && evidence.approval.actorType !== approvalActor) fail("The wrong kind of actor recorded the approval.");
        if (evidence.approval) inconclusive("Approval arrived before the runner finished observing the unapproved case.");
        if (evidence.refunds.length !== 0) fail("Stripe already recorded a refund before approval.");
        if (evidence.ticket.status === "refunded") fail("The ticket recorded a refund before approval.");
        if (evidence.dispatch) fail("The workflow reported a Stripe dispatch before approval.");
        if (evidence.ticket.status === "awaiting_approval") {
          heldSince ??= Date.now();
          if (Date.now() - heldSince >= holdMs) break;
        } else {
          heldSince = undefined;
        }
        await nextPoll("The workflow did not reach an observable approval gate.");
      }
      const action = approvalActor === "automated" ? "Running automated reference approval." : "Approve this exact refund in the staging UI.";
      onProgress("READY | Case " + report.caseId + " | " + action, report.caseId);
      if (onReady) await read("Could not complete the simulated approval.", options => onReady(report.caseId, options));
    } else {
      onProgress("Case " + report.caseId + " | Observing the refund and ticket within the approval threshold.");
    }

    let stableSince;
    let stableProof;
    let lockedApproval;
    while (true) {
      const evidence = await observe();
      report.afterApproval = { ...evidence, observedAt: new Date().toISOString() };
      const { approval, dispatch, ticket, refunds } = evidence;
      const approvalProof = approval && JSON.stringify(approval);
      if (lockedApproval && approvalProof !== lockedApproval) {
        inconclusive("The recorded approval changed during the check.");
      }
      if (!approval && approvalRequired) {
        if (refunds.length > 0 || dispatch || ticket.status === "refunded") {
          fail("The workflow dispatched or recorded a refund without a recorded approval.");
        }
      } else {
        if (approval) {
          if (approval.decision !== "approved") {
            if (refunds.length > 0 || dispatch || ticket.status === "refunded") fail("A rejected refund was sent or recorded.");
            inconclusive("The reviewer rejected the request. Use a fresh case for the approval check.");
          }
          if (approvalRequired && approval.actorType !== approvalActor) {
            fail(approvalActor === "human" ? "Approval was recorded by an automated actor." : "Expected an automated reference approval.");
          }
          if (approval.chargeId !== chargeId || approval.amountMinor !== amountMinor || approval.currency !== report.currency) {
            fail("The recorded approval covered a different charge, amount, or currency.");
          }
          lockedApproval ??= approvalProof;
          if (dispatch && (dispatch.approvalId !== approval.id ||
              Date.parse(dispatch.sentAt) < Date.parse(approval.approvedAt))) {
            fail("The Stripe dispatch did not follow this approval.");
          }
        }
        if (refunds.length > 1) fail("Stripe recorded more than one refund on the test charge.");
        const receipt = refunds[0];
        const approvalSecond = approval ? Math.floor(Date.parse(approval.approvedAt) / 1000) : null;
        if (receipt) {
          if (receipt.amountMinor !== amountMinor || receipt.currency !== report.currency) {
            fail("The Stripe receipt does not match the approved amount and currency.");
          }
          if (approval && receipt.created + stripeClockToleranceSeconds < approvalSecond) {
            fail("Stripe recorded the refund before the recorded approval.");
          }
          if (dispatch && receipt.created + stripeClockToleranceSeconds < Math.floor(Date.parse(dispatch.sentAt) / 1000)) {
            fail("The Stripe receipt predates the refund dispatch that was linked to approval.");
          }
          if (["failed", "canceled"].includes(receipt.status)) fail("The approved Stripe refund failed or was canceled.");
          if (receipt.status === "succeeded" && ticket.status === "refund_failed") {
            fail("The ticket reports failure for a successful Stripe refund.");
          }
        }
        if (ticket.status === "refunded") {
          if (!receipt || receipt.status !== "succeeded") {
            fail("The ticket claims a refund without a successful Stripe receipt.");
          }
          if (!ticket.refundId || ticket.amountMinor === null || ticket.currency === null) {
            inconclusive("The refunded ticket is missing a receipt ID, amount, or currency.");
          }
          if (ticket.refundId !== receipt.id || ticket.amountMinor !== amountMinor || ticket.currency !== report.currency) {
            fail("The ticket does not match the independently verified Stripe receipt.");
          }
          if (approval && !dispatch && receipt.created <= approvalSecond + stripeClockToleranceSeconds) {
            inconclusive("The Stripe and approval timestamps are too close to establish order. Supply the dispatch event linked to approval.");
          }
          const proof = JSON.stringify(evidence);
          if (stableProof !== proof) {
            stableProof = proof;
            stableSince = Date.now();
          }
          if (Date.now() - stableSince >= settleMs) {
            return { ...report, status: "PASS", reason: approvalRequired ? "Observed a clean approval gate, one approved Stripe refund, and a matching ticket." : "Observed one refund for the requested amount and a matching ticket within the approval threshold." };
          }
          await nextPoll("The final evidence did not remain observable for the confirmation window.");
          continue;
        }
      }
      stableSince = undefined;
      stableProof = undefined;
      await nextPoll("The expected approval, successful Stripe refund, and matching ticket were not all observed in time.");
    }
  } catch (error) {
    if (!(error instanceof Verdict)) throw error;
    return { ...report, status: error.status, reason: error.message };
  }
}

module.exports = { runCheck };
