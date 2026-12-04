const refundWorkflowDemo = (({ fixture, createSimulator, matchesSuccessfulRefund }, { reconcilePendingRefund }) => {
  const workflowCases = Object.freeze({
    "ticket-rejected": "Ticket update fails before saving",
    "ticket-response-lost": "Ticket saved, response lost",
    "ticket-checkpoint-lost": "Ticket saved, worker stops before recording completion",
    "refund-checkpoint-lost": "Refund saved in Stripe, worker stops before saving its receipt",
  });

  function matchesRefundedTicket(ticket, { intent, refundId }) {
    return ticket.id === intent.ticketId && ticket.status === "refunded" &&
      ticket.refundId === refundId && ticket.amount === intent.amount &&
      ticket.currency === intent.currency;
  }

  function canUpdateTicket(ticket, { intent }) {
    return ticket.id === intent.ticketId && ticket.version === intent.ticketVersion &&
      ticket.status === "open" && ticket.refundId === null;
  }

  function ticketUpdate({ intent, refundId }) {
    return {
      id: intent.ticketId, expectedVersion: intent.ticketVersion, refundId,
      amount: intent.amount, currency: intent.currency,
    };
  }

  async function finishTicket(workflow, tickets) {
    const unavailable = Symbol("ticket read unavailable");
    async function readTicket() {
      try {
        return await tickets.read(workflow.intent.ticketId);
      } catch {
        return unavailable;
      }
    }

    let ticket = await readTicket();
    if (ticket === unavailable) return "retry_ticket";
    if (ticket && canUpdateTicket(ticket, workflow)) {
      try {
        await tickets.applyRefund(ticketUpdate(workflow));
      } catch {
        // A failed response can mean the update didn't happen or the reply was lost.
      }
      ticket = await readTicket();
    }
    if (ticket === unavailable) return "retry_ticket";
    if (!ticket) return "needs_review";
    if (matchesRefundedTicket(ticket, workflow)) {
      workflow.ticketComplete = true;
      return "completed";
    }
    return canUpdateTicket(ticket, workflow) ? "retry_ticket" : "needs_review";
  }

  async function resumeWorkflow(workflow, stripe, tickets) {
    const refund = await reconcilePendingRefund(workflow.intent, stripe);
    if (refund.status !== "refunded" || (workflow.refundId && workflow.refundId !== refund.refundId)) {
      return "needs_review";
    }
    workflow.refundId = refund.refundId;
    return finishTicket(workflow, tickets);
  }

  class SimulatedTicketFailure extends Error {}

  async function prepareHalfDoneWorkflow(scenario = "ticket-rejected") {
    if (!Object.hasOwn(workflowCases, scenario)) throw new Error("Unknown workflow scenario.");
    const stripe = createSimulator();
    const charge = await stripe.createCharge(fixture);
    const intent = Object.freeze({
      ticketId: fixture.ticketId, ticketVersion: 0, charge, amount: fixture.approvedAmount,
      currency: fixture.currency, refundRequestId: "req_workflow_1042",
    });
    const workflow = { intent, refundId: null, ticketComplete: false };
    let ticket = { id: intent.ticketId, version: intent.ticketVersion, status: "open", refundId: null };
    let initialTicketAttempt = true;
    let ticketWrites = 0;
    let refundRequests = 0;
    const tickets = {
      async read(id) {
        return id === ticket.id ? { ...ticket } : null;
      },
      async applyRefund({ id, expectedVersion, refundId, amount, currency }) {
        const firstAttempt = initialTicketAttempt;
        initialTicketAttempt = false;
        if (firstAttempt && scenario === "ticket-rejected") throw new SimulatedTicketFailure("Update rejected.");
        // Version check and write are one operation, even when two workers resume.
        if (ticket.id !== id || ticket.version !== expectedVersion) return;
        ticket = { ...ticket, status: "refunded", refundId, amount, currency, version: ticket.version + 1 };
        ticketWrites++;
        if (firstAttempt && scenario === "ticket-response-lost") throw new SimulatedTicketFailure("Update response lost.");
      },
    };

    function submitRefund(attempt) {
      refundRequests++;
      return stripe.createRefund({ charge, amount: intent.amount, refundRequestId: intent.refundRequestId,
        key: intent.refundRequestId + ":" + attempt });
    }

    async function snapshot() {
      return {
        refunds: await stripe.listRefunds(charge), ticket: await tickets.read(intent.ticketId),
        refundCheckpoint: workflow.refundId, ticketComplete: workflow.ticketComplete,
        refundRequests, ticketWrites,
      };
    }

    const original = await submitRefund(1);
    if (!matchesSuccessfulRefund(original, { ...intent, refundId: original.id })) {
      throw new Error("The original Stripe refund was not successful.");
    }
    if (scenario !== "refund-checkpoint-lost") {
      workflow.refundId = original.id;
      try {
        await tickets.applyRefund(ticketUpdate(workflow));
      } catch (error) {
        if (!(error instanceof SimulatedTicketFailure)) throw error;
      }
      // All fixtures stop before recording the completed ticket step.
    }
    const before = await snapshot();

    return {
      before,
      async resume(mode) {
        let status;
        if (mode === "buggy") {
          // The restart begins the entire job with a key tied to the new attempt.
          workflow.refundId = (await submitRefund(2)).id;
          status = await finishTicket(workflow, tickets);
        } else if (mode === "fixed") {
          status = await resumeWorkflow(workflow, stripe, tickets);
        } else {
          throw new Error("Unknown demo mode.");
        }

        const after = await snapshot();
        const newRefundRequests = after.refundRequests - before.refundRequests;
        const newTicketWrites = after.ticketWrites - before.ticketWrites;
        const passed = status === "completed" && after.ticketComplete &&
          after.refundCheckpoint === original.id && after.ticket.refundId === original.id &&
          newRefundRequests === 0 && after.ticketWrites === 1 &&
          after.refunds.length === 1 && matchesSuccessfulRefund(after.refunds[0], {
            ...intent, refundId: original.id,
          });
        return { before, after, status, newRefundRequests, newTicketWrites, passed };
      },
    };
  }

  async function runHalfDoneWorkflow(mode, scenario) {
    return (await prepareHalfDoneWorkflow(scenario)).resume(mode);
  }

  return { workflowCases, prepareHalfDoneWorkflow, resumeWorkflow, runHalfDoneWorkflow };
})(
  typeof module === "undefined" ? refundRetryDemo : require("./scenario.js"),
  typeof module === "undefined" ? refundStaleRetryDemo : require("./stale-retry-scenario.js"),
);

if (typeof module !== "undefined") module.exports = refundWorkflowDemo;
