const { fixture, dollars, createSimulator, run, explain } = refundRetryDemo;
const byId = id => document.getElementById(id);
const traceRows = document.querySelectorAll("#trace li");
const runControls = [byId("run-buggy"), byId("run-fixed")];
const verdict = byId("verdict");
const summary = byId("summary");
const readback = byId("readback");
const receipts = byId("receipts");

byId("fixture-ticket").textContent = fixture.ticketId;
byId("fixture-charge").textContent = dollars(fixture.chargeAmount);
byId("fixture-approved").textContent = dollars(fixture.approvedAmount);

function showResult(result) {
  const tone = result.passed ? "pass" : "fail";
  verdict.textContent = result.passed ? "PASS" : "FAIL";
  verdict.dataset.tone = tone;
  summary.textContent = result.passed
    ? "One refund matches the approved amount and the ticket."
    : "The ticket shows one refund, but two receipts add up to twice the approved amount.";

  byId("ticket-amount").textContent = dollars(result.ticket.amount);
  const actualAmount = byId("actual-amount");
  actualAmount.textContent = dollars(result.total);
  actualAmount.dataset.tone = tone;
  readback.hidden = false;

  for (const refund of result.refunds) {
    const row = document.createElement("li");
    const id = document.createElement("span");
    const detail = document.createElement("span");
    id.textContent = refund.id;
    detail.textContent = dollars(refund.amount) + " · " + refund.status;
    row.append(id, detail);
    receipts.append(row);
  }
  receipts.hidden = false;

  const comparison = byId("compare-" + result.mode);
  const value = comparison.querySelector("strong");
  const count = result.refunds.length;
  value.textContent = verdict.textContent + " · " + dollars(result.total) + " · " + count +
    (count === 1 ? " refund" : " refunds");
  value.dataset.tone = tone;
  comparison.hidden = false;
  byId("comparison").hidden = false;
}

async function play(mode) {
  runControls.forEach(button => { button.disabled = true; });
  traceRows.forEach(row => {
    row.classList.remove("done");
    row.querySelector("p").textContent = "";
    row.querySelector("code").hidden = true;
  });
  byId("trace-mode").textContent = mode === "buggy" ? "Before the fix" : "After the fix";
  verdict.textContent = "Running";
  delete verdict.dataset.tone;
  summary.textContent = "Waiting to read back the payment records…";
  readback.hidden = true;
  receipts.replaceChildren();
  receipts.hidden = true;

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let index = 0;
  try {
    const result = await run(mode, createSimulator(), async step => {
      const row = traceRows[index++];
      row.querySelector("p").textContent = explain(step);
      row.classList.add("done");
      if (step.key) {
        const key = row.querySelector("code");
        key.textContent = "Key · " + step.key;
        key.hidden = false;
      }
      if (!reducedMotion) await new Promise(resolve => setTimeout(resolve, 320));
    });
    showResult(result);
  } catch {
    verdict.textContent = "ERROR";
    verdict.dataset.tone = "fail";
    summary.textContent = "The demo stopped before it could check the receipts. Try running it again.";
  } finally {
    runControls.forEach(button => { button.disabled = false; });
  }
}

byId("run-buggy").addEventListener("click", () => play("buggy"));
byId("run-fixed").addEventListener("click", () => play("fixed"));
