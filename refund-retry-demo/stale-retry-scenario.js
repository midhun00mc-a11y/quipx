const refundStaleRetryDemo = (({ fixture, createSimulator, matchesSuccessfulRefund }) => {
  async function reconcilePendingRefund(postgres, provider) {
    const needsReview = { ...postgres, status: "needs_review" };
    if (typeof postgres.refundRequestId !== "string" || postgres.refundRequestId.length === 0) {
      return needsReview;
    }
    let refunds;
    try {
      refunds = await provider.listRefunds(postgres.charge);
    } catch {
      return needsReview;
    }
    if (!Array.isArray(refunds)) return needsReview;
    const matches = refunds.filter(receipt => receipt?.metadata?.refund_request_id === postgres.refundRequestId);
    if (matches.length !== 1) return needsReview;
    const [receipt] = matches;
    if (!matchesSuccessfulRefund(receipt, { ...postgres, refundId: receipt.id })) return needsReview;
    return { ...postgres, status: "refunded", refundId: receipt.id };
  }

  async function runStaleRetry(mode) {
    if (mode !== "buggy" && mode !== "fixed") throw new Error("Unknown demo mode.");
    const ageHours = 26;
    let time = 0;
    const provider = createSimulator({ now: () => time });
    const charge = await provider.createCharge(fixture);
    const refundRequestId = "req_refund_1042";
    const request = Object.freeze({
      charge, amount: fixture.approvedAmount, refundRequestId, key: refundRequestId,
    });
    const pending = {
      charge, amount: request.amount, currency: fixture.currency, refundRequestId,
      status: "pending", refundId: null,
    };

    // Stripe commits the refund, but the worker stops before saving its receipt.
    await provider.createRefund(request);
    time += ageHours * 60 * 60 * 1000;
    if (provider.pruneExpiredIdempotencyKeys() !== 1) {
      throw new Error("The test did not prune the original idempotency key.");
    }
    const before = { postgres: pending, refunds: await provider.listRefunds(charge) };

    let retryWrites = 0;
    const recoveryProvider = {
      listRefunds: provider.listRefunds,
      createRefund: async submitted => {
        retryWrites++;
        return provider.createRefund(submitted);
      },
    };
    let postgres;
    if (mode === "buggy") {
      const duplicate = await recoveryProvider.createRefund(request);
      postgres = { ...pending, status: "refunded", refundId: duplicate.id };
    } else {
      postgres = await reconcilePendingRefund(pending, recoveryProvider);
    }

    const refunds = await provider.listRefunds(charge);
    const passed = retryWrites === 0 &&
      postgres.status === "refunded" &&
      before.refunds.length === 1 && before.refunds[0].id === postgres.refundId &&
      refunds.length === 1 &&
      matchesSuccessfulRefund(refunds[0], postgres);
    return {
      ageHours, before, after: { postgres, refunds }, retryWrites, passed,
    };
  }

  return { runStaleRetry, reconcilePendingRefund };
})(typeof module === "undefined" ? refundRetryDemo : require("./scenario.js"));

if (typeof module !== "undefined") module.exports = refundStaleRetryDemo;
