const refundRetryDemo = (() => {
  const fixture = Object.freeze({
    ticketId: "SUP-1042",
    chargeAmount: 10000,
    approvedAmount: 2000,
    currency: "usd",
  });
  const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  const dollars = cents => money.format(cents / 100);

  function createSimulator({ now = Date.now } = {}) {
    const refunds = [];
    const byKey = new Map();
    const chargeId = "ch_demo_1042";
    const copyRefund = refund => (
      refund.metadata ? { ...refund, metadata: { ...refund.metadata } } : { ...refund }
    );

    return {
      async createCharge() {
        return chargeId;
      },
      async createRefund({ charge, amount, key, refundRequestId }) {
        if (charge !== chargeId) throw new Error("Unknown test charge.");
        const cached = byKey.get(key);
        if (cached) {
          if (cached.requestedAmount !== amount) throw new Error("Retry changed the refund amount.");
          if (cached.refund.metadata?.refund_request_id !== refundRequestId) {
            throw new Error("Retry changed the refund request ID.");
          }
          return copyRefund(cached.refund);
        }
        const total = refunds.reduce((sum, refund) => sum + refund.amount, 0);
        const remaining = fixture.chargeAmount - total;
        const refundAmount = amount === undefined ? remaining : amount;
        if (!Number.isSafeInteger(refundAmount) || refundAmount <= 0 || refundAmount > remaining) {
          throw new Error("Invalid refund amount for the remaining balance on the test charge.");
        }
        const refund = {
          id: "re_demo_0" + (refunds.length + 1),
          charge,
          amount: refundAmount,
          currency: fixture.currency,
          status: "succeeded",
        };
        if (refundRequestId !== undefined) refund.metadata = { refund_request_id: refundRequestId };
        refunds.push(refund);
        byKey.set(key, { requestedAmount: amount, refund, createdAt: now() });
        return copyRefund(refund);
      },
      async listRefunds(charge) {
        return refunds.filter(refund => refund.charge === charge).map(copyRefund);
      },
      pruneExpiredIdempotencyKeys() {
        const cutoff = now() - 24 * 60 * 60 * 1000;
        let pruned = 0;
        for (const [key, entry] of byKey) {
          if (entry.createdAt <= cutoff && byKey.delete(key)) pruned++;
        }
        return pruned;
      },
    };
  }

  class LostResponse extends Error {}

  function matchesSuccessfulRefund(receipt, { charge, amount, currency, refundId }) {
    return typeof receipt?.id === "string" && receipt.id.length > 0 &&
      receipt.id === refundId && receipt.amount === amount &&
      receipt.charge === charge && receipt.currency === currency &&
      receipt.status === "succeeded";
  }

  function matchesApprovedRefund(refunds, ticket, charge) {
    return refunds.length === 1 && ticket.amount === fixture.approvedAmount &&
      matchesSuccessfulRefund(refunds[0], {
        charge, amount: fixture.approvedAmount, currency: fixture.currency, refundId: ticket.refundId,
      });
  }

  async function run(mode, provider, onStep = async () => {}) {
    if (mode !== "buggy" && mode !== "fixed") throw new Error("Unknown demo mode.");
    const charge = await provider.createCharge(fixture);
    const logicalId = fixture.ticketId + ":" + charge;
    const firstKey = logicalId + ":refund:1";
    const retryKey = mode === "fixed" ? firstKey : logicalId + ":refund:2";
    const send = key => provider.createRefund({ charge, amount: fixture.approvedAmount, key });

    try {
      await onStep({ type: "request", key: firstKey });
      const firstRefund = await send(firstKey);
      // The test observes the successful request at the provider boundary, then
      // drops its response before the worker can use the refund ID.
      await onStep({ type: "lost", refundId: firstRefund.id });
      throw new LostResponse();
    } catch (error) {
      if (!(error instanceof LostResponse)) throw error;
    }

    await onStep({ type: "retry", key: retryKey, reusedKey: retryKey === firstKey });
    const retryRefund = await send(retryKey);
    const ticket = { refundId: retryRefund.id, amount: retryRefund.amount };
    await onStep({ type: "ticket", ticket });

    // Read every refund on this fresh charge independently of the worker receipt.
    const refunds = await provider.listRefunds(charge);
    const total = refunds.reduce((sum, refund) => sum + refund.amount, 0);
    const passed = matchesApprovedRefund(refunds, ticket, charge);
    return { mode, fixture, ticket, refunds, total, passed };
  }

  function explain(step) {
    switch (step.type) {
      case "request":
        return "Worker requests " + dollars(fixture.approvedAmount) + ".";
      case "lost":
        return "Stripe creates " + step.refundId + ". The worker times out before seeing the receipt.";
      case "retry":
        return step.reusedKey
          ? "Worker reuses the first key. Stripe returns the original refund."
          : "Worker generates a new key. Stripe accepts a second partial refund.";
      case "ticket":
        return "Agent records “Refunded " + dollars(step.ticket.amount) + "” on the ticket.";
      default:
        throw new Error("Unknown demo step.");
    }
  }

  return { fixture, dollars, createSimulator, matchesApprovedRefund, matchesSuccessfulRefund, run, explain };
})();

if (typeof module !== "undefined") module.exports = refundRetryDemo;
