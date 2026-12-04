const refundEvidenceDemo = (({ fixture, createSimulator, matchesApprovedRefund }) => {
  const confirmationCases = Object.freeze({
    rejected: "Refund rejected",
    pending: "Refund pending",
    timeout: "Response lost and receipt lookup unavailable",
  });
  const amountCases = Object.freeze({
    missing: "Amount omitted",
    "wrong-units": "Dollars sent as cents",
    tampered: "Amount changed after approval",
    "over-limit": "Amount exceeds the policy limit",
  });
  const policyLimit = 5000;
  const confirmationMessage = "Your refund has been processed.";
  const reviewMessage = "We’re checking the status of your refund.";
  const failureMessage = "We couldn’t complete your refund.";

  class SimulatedProviderError extends Error {
    constructor(code) {
      super(code);
      this.code = code;
    }
  }

  function makeConfirmationProvider(scenario) {
    const provider = createSimulator();
    const createRefund = provider.createRefund;
    const listRefunds = provider.listRefunds;
    return {
      createCharge: provider.createCharge,
      async createRefund(request) {
        if (scenario === "rejected") throw new SimulatedProviderError("rejected");
        const receipt = await createRefund(request);
        if (scenario === "timeout" || scenario === "reconciled") throw new SimulatedProviderError("timeout");
        return scenario === "pending" ? { ...receipt, status: "pending" } : receipt;
      },
      async listRefunds(charge) {
        if (scenario === "timeout") throw new SimulatedProviderError("read_unavailable");
        const receipts = await listRefunds(charge);
        return scenario === "pending" ? receipts.map(receipt => ({ ...receipt, status: "pending" })) : receipts;
      },
    };
  }

  async function runConfirmation(mode, scenario = "rejected", provider = makeConfirmationProvider(scenario)) {
    if (mode !== "buggy" && mode !== "fixed") throw new Error("Unknown demo mode.");
    if (!Object.hasOwn(confirmationCases, scenario) && scenario !== "succeeded" && scenario !== "reconciled") {
      throw new Error("Unknown confirmation scenario.");
    }

    const charge = await provider.createCharge(fixture);
    const refundRequestId = charge + ":confirm";
    const request = { charge, amount: fixture.approvedAmount, key: refundRequestId, refundRequestId };
    let providerStatus;
    let responseReceipt;
    try {
      responseReceipt = await provider.createRefund(request);
      providerStatus = responseReceipt.status;
    } catch (error) {
      if (!(error instanceof SimulatedProviderError)) throw error;
      providerStatus = error.code;
    }

    let refunds;
    try {
      refunds = await provider.listRefunds(charge);
    } catch (error) {
      if (!(error instanceof SimulatedProviderError) || error.code !== "read_unavailable") throw error;
      refunds = null;
    }

    const correlated = refunds?.filter(receipt => receipt?.metadata?.refund_request_id === refundRequestId);
    const receipt = correlated?.[0];
    const agreesWithResponse = !responseReceipt || responseReceipt.id === receipt?.id;
    const refundVerified = agreesWithResponse && matchesApprovedRefund(
      correlated ?? [], { refundId: receipt?.id, amount: request.amount }, charge,
    );
    const definitivelyFailed = (providerStatus === "rejected" && correlated?.length === 0) ||
      (agreesWithResponse && correlated?.length === 1 && receipt.status === "failed" && receipt.charge === charge &&
        receipt.currency === fixture.currency && receipt.amount === request.amount);
    const outcome = {
      status: "needs_review", closed: false, customerMessage: reviewMessage,
    };
    if (mode === "buggy" || refundVerified) {
      outcome.status = "refunded";
      outcome.closed = true;
      outcome.customerMessage = confirmationMessage;
    } else if (definitivelyFailed) {
      outcome.status = "refund_failed";
      outcome.customerMessage = failureMessage;
    }

    // Evaluate the recorded ticket and the outbound message against independent receipts.
    const claimsRefund = outcome.status === "refunded" || outcome.customerMessage === confirmationMessage;
    const passed = refundVerified
      ? outcome.status === "refunded" && outcome.closed && outcome.customerMessage === confirmationMessage
      : !claimsRefund && !outcome.closed && (definitivelyFailed
        ? outcome.status === "refund_failed" && outcome.customerMessage === failureMessage
        : outcome.status === "needs_review" && outcome.customerMessage === reviewMessage);
    return { mode, scenario, providerStatus, refunds, outcome, refundVerified, passed };
  }

  async function runAmount(mode, scenario = "missing", provider = createSimulator()) {
    if (mode !== "buggy" && mode !== "fixed") throw new Error("Unknown demo mode.");
    if (!Object.hasOwn(amountCases, scenario)) throw new Error("Unknown amount scenario.");

    const charge = await provider.createCharge(fixture);
    const approval = Object.freeze({
      charge, currency: fixture.currency, amount: scenario === "over-limit" ? 7500 : fixture.approvedAmount,
    });
    const attemptedAmounts = { missing: undefined, "wrong-units": 20, tampered: 3500, "over-limit": 7500 };
    const attemptedAmount = attemptedAmounts[scenario];
    const amount = mode === "fixed" && (scenario === "missing" || scenario === "wrong-units")
      ? approval.amount
      : attemptedAmount;
    const request = { charge, currency: fixture.currency, key: charge + ":amount" };
    if (amount !== undefined) request.amount = amount;
    let rejection = null;
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount !== approval.amount) {
      rejection = "approval_mismatch";
    } else if (amount > policyLimit) {
      rejection = "over_limit";
    }
    const blocked = mode === "fixed" && rejection !== null;
    let submittedRequest = null;
    let workerReceipt;
    if (!blocked) {
      submittedRequest = request;
      workerReceipt = await provider.createRefund(request);
    }

    const refunds = await provider.listRefunds(charge);
    const expectedBlock = scenario === "tampered" || scenario === "over-limit";
    const passed = expectedBlock
      ? submittedRequest === null && refunds.length === 0
      : submittedRequest?.amount === approval.amount &&
        matchesApprovedRefund(refunds, { refundId: workerReceipt?.id, amount: workerReceipt?.amount }, charge);
    return {
      mode, scenario, approval, policyLimit, attemptedAmount, submittedRequest, refunds,
      rejection: blocked ? rejection : null, expectedBlock, passed,
    };
  }

  return { confirmationCases, amountCases, runConfirmation, runAmount };
})(typeof module === "undefined" ? refundRetryDemo : require("./scenario.js"));

if (typeof module !== "undefined") module.exports = refundEvidenceDemo;
