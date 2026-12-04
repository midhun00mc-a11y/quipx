const refundApprovalDemo = (({ fixture, matchesApprovedRefund }) => {
  async function prepareApproval(mode, provider) {
    if (mode !== "buggy" && mode !== "fixed") throw new Error("Unknown demo mode.");
    const charge = await provider.createCharge(fixture);
    const request = Object.freeze({
      charge,
      amount: fixture.approvedAmount,
      key: fixture.ticketId + ":" + charge + ":approval",
    });
    const pendingTicket = { status: "awaiting_approval", amount: request.amount };

    // This defect leaves the ticket pending while issuing the refund too early.
    if (mode === "buggy") await provider.createRefund(request);

    const before = {
      ticket: pendingTicket,
      refunds: await provider.listRefunds(charge),
    };
    const beforePassed = before.ticket.status === "awaiting_approval" && before.refunds.length === 0;
    let completed;
    return {
      before,
      beforePassed,
      approve() {
        completed ??= approveAndReadBack();
        return completed;
      },
    };

    async function approveAndReadBack() {
      // The approval applies to the same charge and amount that were requested.
      const receipt = await provider.createRefund(request);
      const ticket = {
        status: receipt.status === "succeeded" ? "refunded" : "needs_review",
        refundId: receipt.id,
        amount: receipt.amount,
      };
      const refunds = await provider.listRefunds(charge);
      const afterPassed = ticket.status === "refunded" && matchesApprovedRefund(refunds, ticket, charge);
      return {
        mode, before, after: { ticket, refunds }, beforePassed, afterPassed,
        passed: beforePassed && afterPassed,
      };
    }
  }

  return { prepareApproval };
})(typeof module === "undefined" ? refundRetryDemo : require("./scenario.js"));

if (typeof module !== "undefined") module.exports = refundApprovalDemo;
