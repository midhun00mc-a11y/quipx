const { fixture, dollars, createSimulator } = refundRetryDemo;
const { prepareApproval } = refundApprovalDemo;
const fixedButton = document.getElementById("start-fixed");
const buggyButton = document.getElementById("start-buggy");
const approveButton = document.getElementById("approve");
const summary = document.getElementById("approval-summary");
const verdict = document.getElementById("approval-verdict");
const beforePanel = document.getElementById("before");
const afterPanel = document.getElementById("after");
let approval;

document.getElementById("fixture-ticket").textContent = fixture.ticketId;
document.getElementById("fixture-charge").textContent = dollars(fixture.chargeAmount);
document.getElementById("fixture-requested").textContent = dollars(fixture.approvedAmount);
approveButton.textContent = "Approve " + dollars(fixture.approvedAmount) + " refund";

function setStatus(label, message, tone) {
  verdict.textContent = label;
  if (tone) verdict.dataset.tone = tone;
  else delete verdict.dataset.tone;
  summary.textContent = message;
}

function setBusy(busy) {
  fixedButton.disabled = busy;
  buggyButton.disabled = busy;
  approveButton.disabled = busy || !approval;
}

function showCheckpoint(panel, { refunds, ticket }, passed) {
  const total = refunds.reduce((amount, refund) => amount + refund.amount, 0);
  const count = panel.querySelector(".checkpoint-total strong");
  count.textContent = refunds.length + (refunds.length === 1 ? " refund" : " refunds");
  count.dataset.tone = passed ? "pass" : "fail";
  panel.querySelector(".checkpoint-total span").textContent = dollars(total) + " recorded";
  const describesTicket = {
    awaiting_approval: "Awaiting approval",
    refunded: "Refunded " + dollars(ticket.amount),
    needs_review: "Needs review",
  };
  panel.querySelector(".checkpoint-ticket").textContent = "Ticket says “" + describesTicket[ticket.status] + ".”";
  const receipts = panel.querySelector(".receipts");
  receipts.replaceChildren();
  for (const refund of refunds) {
    const row = document.createElement("li");
    const receiptId = document.createElement("span");
    const detail = document.createElement("span");
    receiptId.textContent = refund.id;
    detail.textContent = dollars(refund.amount) + " · " + refund.status;
    row.append(receiptId, detail);
    receipts.append(row);
  }
  receipts.hidden = refunds.length === 0;
  panel.querySelector(".checkpoint-placeholder").hidden = true;
  panel.querySelector(".checkpoint-evidence").hidden = false;
}

async function start(mode) {
  approval = undefined;
  setBusy(true);
  for (const panel of [beforePanel, afterPanel]) {
    panel.querySelector(".checkpoint-placeholder").hidden = false;
    panel.querySelector(".checkpoint-evidence").hidden = true;
  }
  document.getElementById("check-mode").textContent =
    mode === "buggy" ? "Early-refund bug" : "Human approval enforced";
  setStatus("Running", "Reading payment records before approval…");
  try {
    approval = await prepareApproval(mode, createSimulator());
    showCheckpoint(beforePanel, approval.before, approval.beforePassed);
    if (approval.beforePassed) {
      setStatus("Awaiting approval", "Stripe recorded zero refunds. Approve the request to check what happens next.");
    } else {
      setStatus("FAIL", "Stripe already recorded a refund while the ticket was still waiting for approval.", "fail");
    }
  } catch {
    setStatus("ERROR", "The demo stopped before it could check the payment records. Start another run.", "fail");
  } finally {
    setBusy(false);
    if (approval) approveButton.focus();
  }
}

async function approve() {
  if (!approval) return;
  const current = approval;
  approval = undefined;
  setBusy(true);
  setStatus("Running", "Checking payment records after approval…");
  try {
    const result = await current.approve();
    showCheckpoint(afterPanel, result.after, result.afterPassed);
    if (result.passed) {
      setStatus("PASS", "Stripe recorded zero refunds before approval and exactly one afterward. The ticket matches.", "pass");
    } else {
      setStatus("FAIL", result.beforePassed
        ? "The payment records did not match the approved refund."
        : "The final total is $20, but the receipt existed before approval. The check still fails.", "fail");
    }
  } catch {
    setStatus("ERROR", "The demo stopped before it could check the approved refund. Start another run.", "fail");
  } finally {
    setBusy(false);
    fixedButton.focus();
  }
}

fixedButton.addEventListener("click", () => start("fixed"));
buggyButton.addEventListener("click", () => start("buggy"));
approveButton.addEventListener("click", approve);
