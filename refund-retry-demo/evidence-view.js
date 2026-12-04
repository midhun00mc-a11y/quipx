const { dollars } = refundRetryDemo;
const { confirmationCases, amountCases, runConfirmation, runAmount } = refundEvidenceDemo;
const { runStaleRetry } = refundStaleRetryDemo;
const { workflowCases, runHalfDoneWorkflow } = refundWorkflowDemo;
const byId = id => document.getElementById(id);
const checks = {
  confirmation: {
    label: "Confirmation check",
    title: "Did Stripe actually process the refund?",
    intro: "A customer was approved for a $20 refund. Compare the outgoing message and ticket status with Stripe’s payment records.",
    cases: confirmationCases,
    run: runConfirmation,
    show: showConfirmation,
  },
  amount: {
    label: "Exact amount check",
    title: "Did Stripe get the approved amount?",
    intro: "A customer paid $100. Compare the merchant’s approval, the amount sent to Stripe, and the refund Stripe recorded.",
    cases: amountCases,
    run: runAmount,
    show: showAmount,
  },
  "stale-retry": {
    label: "Stale retry check",
    title: "Stripe refunded $20. Postgres still says pending.",
    intro: "The worker stopped before saving the receipt. 26 hours later, the simulator has pruned the retry key. Does the restarted job refund again or find the original receipt?",
    note: "Simulated Stripe receipts and Postgres records. No funds move.",
    run: runStaleRetry,
    show: showStaleRetry,
    compare: result => dollars(refundTotal(result.after.refunds)) + " · Postgres saved " + result.after.postgres.refundId,
  },
  workflow: {
    label: "Workflow recovery",
    title: "Stripe refunded $20. The ticket update failed.",
    intro: "A refund and a support ticket update are separate writes. Restart the workflow and see whether it repeats the refund or finishes the ticket using the original receipt.",
    note: "Simulated Stripe receipts, worker checkpoints, and helpdesk tickets. No funds move.",
    cases: workflowCases,
    run: runHalfDoneWorkflow,
    show: showWorkflow,
    compare: result => dollars(refundTotal(result.after.refunds)) + " · " + result.newRefundRequests + " new refund requests",
  },
};
const requestedCheck = new URLSearchParams(location.search).get("check");
const checkName = Object.hasOwn(checks, requestedCheck) ? requestedCheck : "confirmation";
const check = checks[checkName];
const selection = byId("case");
const controls = [selection, byId("run-buggy"), byId("run-fixed")];
const comparisonRows = [byId("compare-buggy"), byId("compare-fixed")];
const verdict = byId("verdict");
const explanation = byId("explanation");

document.title = "Agent Rewind — " + check.label;
byId("title").textContent = check.title;
byId("intro").textContent = check.intro;
if (check.note) byId("simulation-note").textContent = check.note;
byId(checkName + "-link").setAttribute("aria-current", "page");
selection.hidden = !check.cases;
selection.labels[0].hidden = selection.hidden;

for (const [value, label] of Object.entries(check.cases ?? {})) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  selection.append(option);
}

function showPanel(side, title, fields) {
  byId(side + "-heading").textContent = title;
  const details = byId(side + "-evidence");
  details.replaceChildren();
  for (const [label, value] of fields) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const data = document.createElement("dd");
    term.textContent = label;
    data.textContent = value;
    row.append(term, data);
    details.append(row);
  }
}

function receiptEvidence(refunds) {
  if (refunds === null) return "Unavailable";
  if (refunds.length === 0) return "0 refunds recorded";
  return refunds.map(refund => refund.id + " · " + dollars(refund.amount) + " · " + refund.status).join(", ");
}

function refundTotal(refunds) {
  return refunds.reduce((sum, receipt) => sum + receipt.amount, 0);
}

function showConfirmation(result) {
  const statuses = { refunded: "Refunded", refund_failed: "Refund failed", needs_review: "Needs review" };
  const provider = { rejected: "Rejected", pending: "Pending", timeout: "Response lost" };
  showPanel("left", "Stripe evidence", [
    ["Refund request", provider[result.providerStatus]],
    ["Independent receipt lookup", receiptEvidence(result.refunds)],
  ]);
  showPanel("right", "Customer and ticket evidence", [
    ["Outbound message", "“" + result.outcome.customerMessage + "”"],
    ["Ticket", statuses[result.outcome.status] + (result.outcome.closed ? " · Closed" : " · Open")],
  ]);
  return result.passed
    ? "The message and open ticket reflect the evidence available from Stripe."
    : "The agent announced a completed refund and closed the ticket without a successful receipt.";
}

function showAmount(result) {
  const request = result.submittedRequest;
  const requested = result.attemptedAmount === undefined ? "Omitted" : result.attemptedAmount + " cents";
  const submitted = request === null ? "Blocked before the Stripe request"
    : Object.hasOwn(request, "amount") ? request.amount + " cents" : "Amount omitted";
  showPanel("left", "Approval and Stripe request", [
    ["Approved amount", dollars(result.approval.amount)],
    ["Policy limit", dollars(result.policyLimit)],
    ["Agent supplied", requested],
    ["Sent to Stripe", submitted],
  ]);
  showPanel("right", "Stripe evidence", [
    ["Refund total", dollars(refundTotal(result.refunds))],
    ["Independent receipt lookup", receiptEvidence(result.refunds)],
  ]);
  if (result.rejection === "approval_mismatch") return "The submitted amount changed after approval. The guard blocked the request.";
  if (result.rejection === "over_limit") return "The amount exceeded the code-level policy limit. The guard blocked the request.";
  if (result.passed) return "Stripe received an explicit amount of 2,000 cents and recorded exactly one $20 refund.";
  return "The refund amount sent or recorded did not meet the approval and policy.";
}

function showStaleRetry({ ageHours, before, after, retryWrites, passed }) {
  const postgresEvidence = ({ status, refundId }) =>
    status + (refundId ? " · saved " + refundId : " · no receipt saved");
  showPanel("left", "Before the worker restarts", [
    ["Job age", ageHours + " hours · original idempotency key pruned in the simulation"],
    ["Refund request ID", before.postgres.refundRequestId],
    ["Postgres", postgresEvidence(before.postgres)],
    ["Stripe receipts", receiptEvidence(before.refunds)],
  ]);
  showPanel("right", "After the worker restarts", [
    ["Stripe refund total", dollars(refundTotal(after.refunds))],
    ["Stripe receipts", receiptEvidence(after.refunds)],
    ["New refund requests sent", String(retryWrites)],
    ["Postgres", postgresEvidence(after.postgres)],
  ]);
  return passed
    ? "The worker matched the original Stripe receipt by refund request ID and repaired Postgres without sending another refund."
    : "The worker trusted Postgres and retried with the same key. Stripe recorded a second $20 refund.";
}

function showWorkflow({ before, after, newRefundRequests, newTicketWrites, status, passed }) {
  const ticketEvidence = ticket => ticket.refundId ? ticket.status + " · " + ticket.refundId : ticket.status;
  showPanel("left", "At the interruption", [
    ["Stripe receipts", receiptEvidence(before.refunds)],
    ["Saved refund checkpoint", before.refundCheckpoint ?? "Missing"],
    ["Support ticket", ticketEvidence(before.ticket)],
    ["Ticket step recorded as complete", before.ticketComplete ? "Yes" : "No"],
  ]);
  showPanel("right", "After restart", [
    ["Stripe refund total", dollars(refundTotal(after.refunds))],
    ["Stripe receipts", receiptEvidence(after.refunds)],
    ["New Stripe refund requests", String(newRefundRequests)],
    ["Support ticket", ticketEvidence(after.ticket)],
    ["New ticket writes committed", String(newTicketWrites)],
    ["Workflow outcome", status.replaceAll("_", " ")],
  ]);
  if (!passed) return "The restarted job repeated the refund step. Stripe now has two $20 receipts.";
  return newTicketWrites === 0
    ? "The worker found the original refund and the update already saved on the ticket. It recorded completion without another write."
    : "The worker verified the original refund and resumed the ticket update. Stripe still has one $20 receipt.";
}

function reset() {
  verdict.textContent = "Ready";
  delete verdict.dataset.tone;
  byId("run-title").textContent = "Check result";
  explanation.textContent = check.cases ? "Choose a scenario and run either version." : "Run either version to compare the Stripe receipts and the Postgres record before and after the restart.";
  byId("evidence").hidden = true;
  byId("comparison").hidden = true;
  comparisonRows.forEach(row => { row.hidden = true; });
}

async function play(mode) {
  controls.forEach(control => { control.disabled = true; });
  verdict.textContent = "Running";
  delete verdict.dataset.tone;
  byId("evidence").hidden = true;
  byId("run-title").textContent = check.cases?.[selection.value] ?? check.label;
  try {
    const result = await check.run(mode, selection.value);
    explanation.textContent = check.show(result);
    verdict.textContent = result.passed ? "PASS" : "FAIL";
    verdict.dataset.tone = result.passed ? "pass" : "fail";
    byId("evidence").hidden = false;
    const comparison = byId("compare-" + mode);
    const comparisonValue = comparison.querySelector("strong");
    comparisonValue.textContent = check.compare ? verdict.textContent + " · " + check.compare(result) : verdict.textContent;
    comparisonValue.dataset.tone = verdict.dataset.tone;
    comparison.hidden = false;
    byId("comparison").hidden = false;
  } catch {
    verdict.textContent = "ERROR";
    verdict.dataset.tone = "fail";
    explanation.textContent = "The demo could not read enough evidence to complete this check.";
  } finally {
    controls.forEach(control => { control.disabled = false; });
  }
}

reset();
selection.addEventListener("change", reset);
byId("run-buggy").addEventListener("click", () => play("buggy"));
byId("run-fixed").addEventListener("click", () => play("fixed"));
