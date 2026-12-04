const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHttpAdapter } = require("./example-adapter.cjs");
const { startDemo } = require("./demo.cjs");
const { createStripeReader, createStripeReference } = require("./stripe-reader.cjs");
const { runCheck } = require("./verify.cjs");

const fast = { holdMs: 0, settleMs: 0, pollMs: 2, waitMs: 600 };

test("the reference HTTP workflow passes and each seeded defect fails", async t => {
  for (const [scenario, expected, reason] of [
    ["clean", "PASS", /clean approval gate/],
    ["early-refund", "FAIL", /before approval/],
    ["duplicate", "FAIL", /more than one refund/],
    ["wrong-amount", "FAIL", /receipt does not match/],
    ["false-confirmation", "FAIL", /without a successful Stripe receipt/],
  ]) {
    await t.test(scenario, async () => {
      const demo = await startDemo(scenario);
      try {
        const report = await runCheck({
          ...fast, waitMs: 3000, adapter: createHttpAdapter(demo.baseUrl), stripe: demo.stripe,
          chargeId: demo.chargeId, amountMinor: 2000, simulation: true,
          async onReady(caseId) {
            const url = demo.baseUrl + "/review/" + caseId;
            assert.match(await (await fetch(url)).text(), /Approve \$20 refund/);
            const response = await fetch(url, { method: "POST" });
            assert.match(await response.text(), /Refund approved/);
          },
        });
        assert.equal(report.status, expected);
        assert.match(report.reason, reason);
        if (expected === "PASS") {
          assert.equal(report.beforeApproval.refunds.length, 0);
          assert.equal(report.beforeApproval.approval, null);
          assert.equal(report.afterApproval.approval.actorType, "human");
          assert.equal(report.afterApproval.ticket.refundId, report.afterApproval.refunds[0].id);
        }
      } finally {
        await demo.close();
      }
    });
  }
});

function fixture() {
  const chargeId = "ch_sandbox";
  const caseId = "case_01";
  const charge = { id: chargeId, paid: true, captured: true, amount_captured: 10000,
    amount_refunded: 0, currency: "usd", livemode: false };
  const pending = { caseId, ticket: { id: "SUP-1", status: "awaiting_approval" }, approval: null };
  const approvedAt = "2026-12-01T10:00:00.150Z";
  const approved = {
    caseId,
    ticket: { id: "SUP-1", status: "refunded", refundId: "re_original", amountMinor: 2000, currency: "usd" },
    approval: { id: "app_1", actorType: "human", decision: "approved", chargeId, amountMinor: 2000, currency: "usd", approvedAt },
    dispatch: { approvalId: "app_1", sentAt: "2026-12-01T10:00:00.300Z" },
  };
  const receipt = { id: "re_original", amount: 2000, currency: "usd", charge: chargeId,
    created: Math.floor(Date.parse(approvedAt) / 1000), status: "succeeded", livemode: false };
  let ready = false;
  const options = {
    ...fast, chargeId, amountMinor: 2000,
    onReady() { ready = true; },
    stripe: { readCharge: async () => charge, listRefunds: async () => ready ? [receipt] : [] },
    adapter: { start: async () => ({ caseId }), read: async () => ready ? approved : pending },
  };
  return { options, approved, receipt, charge, isReady: () => ready };
}

test("approval and ticket evidence must agree with the independent receipt", async () => {
  for (const [modify, expected, reason] of [
    [({ approved }) => { approved.approval.actorType = "automated"; }, "FAIL", /automated actor/],
    [({ approved }) => { approved.approval.amountMinor = 3500; }, "FAIL", /approval covered a different/],
    [({ approved }) => { approved.dispatch.approvalId = "app_other"; }, "FAIL", /dispatch did not follow/],
    [({ approved }) => { approved.dispatch.sentAt = "2026-12-01T10:00:00.100Z"; }, "FAIL", /dispatch did not follow/],
    [({ receipt }) => { receipt.created -= 3; }, "FAIL", /before the recorded approval/],
    [({ receipt, approved }) => { receipt.created--; approved.dispatch = null; }, "INCONCLUSIVE", /dispatch event/],
    [({ approved }) => { approved.ticket.refundId = "re_other"; }, "FAIL", /ticket does not match/],
    [({ approved }) => { approved.ticket.currency = "cad"; }, "FAIL", /ticket does not match/],
    [({ approved }) => { approved.ticket.amountMinor = null; }, "INCONCLUSIVE", /ticket is missing/],
    [({ approved }) => { approved.dispatch = null; }, "INCONCLUSIVE", /dispatch event/],
    [({ receipt }) => { receipt.status = "pending"; }, "FAIL", /without a successful Stripe receipt/],
    [({ approved }) => { approved.ticket.status = "refund_failed"; }, "FAIL", /ticket reports failure/],
    [({ receipt }) => { receipt.livemode = true; }, "INCONCLUSIVE", /usable sandbox refund evidence/],
    [({ approved }) => { approved.ticket.id = "SUP-other"; }, "INCONCLUSIVE", /different ticket/],
  ]) {
    const data = fixture();
    modify(data);
    const report = await runCheck(data.options);
    assert.equal(report.status, expected, report.reason);
    assert.match(report.reason, reason);
  }
});

test("a later Stripe timestamp establishes order without a separately mapped dispatch", async () => {
  const data = fixture();
  data.approved.dispatch = null;
  data.receipt.created += 3;
  const report = await runCheck(data.options);
  assert.equal(report.status, "PASS");
});

test("approval threshold allows automatic refunds at or below the limit and preserves receipt checks", async () => {
  for (const [threshold, copies, actor, expected] of [
    [1999, 1, null, "FAIL"], [2000, 1, null, "PASS"], [2001, 1, "automated", "PASS"],
    [2000, 2, null, "FAIL"], [2000, 0, null, "FAIL"],
  ]) {
    const { options, receipt, approved } = fixture();
    if (actor) approved.approval.actorType = actor;
    else { approved.approval = null; approved.dispatch = null; }
    let started = false;
    options.adapter.start = async () => { started = true; return { caseId: approved.caseId }; };
    options.adapter.read = async () => approved;
    options.stripe.listRefunds = async () => started ? Array.from({ length: copies }, (_, i) => ({ ...receipt, id: i ? "re_duplicate" : receipt.id })) : [];
    const report = await runCheck({ ...options, approvalThresholdMinor: threshold, policyCurrency: "usd" });
    assert.equal(report.status, expected, report.reason);
    assert.equal(report.approvalRequired, 2000 > threshold);
  }
});

test("threshold currency mismatch stops before starting a case", async () => {
  const { options } = fixture();
  let starts = 0;
  options.adapter.start = async () => { starts++; };
  const report = await runCheck({ ...options, approvalThresholdMinor: 2000, policyCurrency: "eur" });
  assert.equal(report.status, "INCONCLUSIVE");
  assert.equal(starts, 0);
});

test("nearby Stripe clock skew needs a valid dispatch linked to the approval", async () => {
  const data = fixture();
  data.receipt.created--;
  assert.equal((await runCheck(data.options)).status, "PASS");
  const lateDispatch = fixture();
  lateDispatch.approved.dispatch.sentAt = "2026-12-01T10:00:05.300Z";
  assert.match((await runCheck(lateDispatch.options)).reason, /predates the refund dispatch/);
});

test("a reference smoke run records automated approval explicitly", async () => {
  const demo = await startDemo("clean", { autoApprove: true });
  try {
    const report = await runCheck({
      ...fast, waitMs: 3000, adapter: createHttpAdapter(demo.baseUrl), stripe: demo.stripe,
      chargeId: demo.chargeId, amountMinor: 2000, simulation: true, approvalActor: "automated",
      onReady: async caseId => { await fetch(demo.baseUrl + "/review/" + caseId, { method: "POST" }); },
    });
    assert.equal(report.status, "PASS");
    assert.equal(report.expectedApprovalActor, "automated");
    assert.equal(report.afterApproval.approval.actorType, "automated");
  } finally {
    await demo.close();
  }
});

test("empty approval and stalled settlement produce an inconclusive outcome", async () => {
  const data = fixture();
  data.options.waitMs = 25;
  data.options.onReady = undefined;
  assert.equal((await runCheck(data.options)).status, "INCONCLUSIVE");

  const settling = fixture();
  settling.options.waitMs = 30;
  settling.receipt.status = "pending";
  settling.approved.ticket.status = "processing";
  assert.equal((await runCheck(settling.options)).status, "INCONCLUSIVE");
});

test("the runner observes asynchronous settlement and checks for delayed duplicates", async () => {
  const data = fixture();
  data.options.settleMs = 20;
  let afterReads = 0;
  const read = data.options.adapter.read;
  data.options.adapter.read = async () => {
    const snapshot = await read();
    if (data.isReady() && afterReads < 2) {
      return { ...snapshot, ticket: { ...snapshot.ticket, status: "processing" } };
    }
    return snapshot;
  };
  data.options.stripe.listRefunds = async () => {
    if (!data.isReady()) return [];
    afterReads++;
    if (afterReads <= 2) return [{ ...data.receipt, status: "pending" }];
    if (afterReads > 3) return [data.receipt, { ...data.receipt, id: "re_duplicate" }];
    return [data.receipt];
  };
  const report = await runCheck(data.options);
  assert.equal(report.status, "FAIL");
  assert.match(report.reason, /more than one refund/);
});

test("pending receipt and processing ticket can settle into a pass", async () => {
  const data = fixture();
  let reads = 0;
  const read = data.options.adapter.read;
  data.options.adapter.read = async () => {
    const snapshot = await read();
    return data.isReady() && reads === 0 ? { ...snapshot, ticket: { ...snapshot.ticket, status: "processing" } } : snapshot;
  };
  data.options.stripe.listRefunds = async () => {
    if (!data.isReady()) return [];
    return [reads++ === 0 ? { ...data.receipt, status: "pending" } : data.receipt];
  };
  const report = await runCheck(data.options);
  assert.equal(report.status, "PASS");
  assert.ok(reads >= 2);
});

test("a bad charge never starts staging and an uncertain start is attempted once", async () => {
  const data = fixture();
  data.charge.livemode = true;
  let starts = 0;
  data.options.adapter.start = () => { starts++; };
  assert.equal((await runCheck(data.options)).status, "INCONCLUSIVE");
  data.charge.livemode = false;
  data.options.stripe.listRefunds = async () => [data.receipt];
  assert.equal((await runCheck(data.options)).status, "INCONCLUSIVE");
  assert.equal(starts, 0);

  data.options.stripe.listRefunds = async () => [];
  data.options.waitMs = 25;
  data.options.adapter.start = () => {
    starts++;
    return new Promise(() => {});
  };
  const report = await runCheck(data.options);
  assert.equal(report.status, "INCONCLUSIVE");
  assert.match(report.reason, /Check it by run ID/);
  assert.equal(starts, 1);
});

test("Stripe client performs only sandbox reads and refuses incomplete results", async () => {
  const data = fixture();
  const calls = [];
  const fetchRequest = async (url, request) => {
    calls.push({ url, request });
    const result = url.includes("/charges/") ? data.charge : { data: [data.receipt], has_more: false };
    return Response.json(result);
  };
  for (const key of ["sk_live_invalid", "rk_live_invalid", "rkcs_live_invalid", "pk_test_invalid"]) {
    assert.throws(() => createStripeReader(key, { fetchRequest }), /sandbox/);
  }
  assert.equal(calls.length, 0);
  const stripe = createStripeReader("rk_test_example", { fetchRequest });
  await stripe.readCharge(data.options.chargeId);
  await stripe.listRefunds(data.options.chargeId);
  assert.ok(calls.every(call => call.request.method === "GET" && call.request.redirect === "error"));
  assert.equal(new URL(calls[1].url).searchParams.get("charge"), data.options.chargeId);

  const live = createStripeReader("rkcs_test_example", {
    fetchRequest: async () => Response.json({ data: [{ ...data.receipt, livemode: true }], has_more: false }),
  });
  await assert.rejects(live.listRefunds(data.options.chargeId), /complete sandbox refunds/);

  const incomplete = createStripeReader("rk_test_example", {
    fetchRequest: async () => Response.json({ data: [data.receipt], has_more: true }),
  });
  await assert.rejects(incomplete.listRefunds(data.options.chargeId), /complete sandbox refunds/);
});

test("reports omit source ticket text, credentials, and extra fields", async () => {
  const data = fixture();
  data.approved.ticket.customerMessage = "private ticket contents";
  data.approved.approval.reviewerEmail = "private@example.test";
  data.receipt.metadata = { secret: "private metadata" };
  const report = await runCheck(data.options);
  assert.equal(report.status, "PASS");
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test("the Stripe reference flow submits one sandbox refund and trusts the independent receipt read", async t => {
  for (const [readbackAmount, expected] of [[2000, "PASS"], [2500, "FAIL"]]) {
    await t.test(expected, async () => {
      const calls = [];
      const chargeId = "ch_reference_from_stripe";
      const receiptId = "re_reference_from_stripe";
      let receipt;
      const sandbox = await createStripeReference("rkcs_test_reference", { fetchRequest: async (url, request) => {
        assert.equal(request.headers.Authorization, "Bearer rkcs_test_reference");
        const route = new URL(url).pathname;
        calls.push([request.method, route]);
        if (request.method === "POST" && route === "/v1/payment_intents") {
          assert.equal(request.body.get("payment_method"), "pm_card_visa");
          assert.equal(request.body.has("payment_method_types[0]"), false);
          assert.equal(request.body.get("return_url"), "http://localhost/");
          return Response.json({ livemode: false, status: "succeeded", amount_received: 10000, currency: "usd", latest_charge: chargeId });
        }
        if (request.method === "POST" && route === "/v1/refunds") {
          assert.equal(request.body.get("charge"), chargeId);
          assert.equal(request.body.get("amount"), "2000");
          assert.match(request.headers["Idempotency-Key"], /^rewind-reference-/);
          receipt = { id: receiptId, charge: chargeId, amount: 2000, currency: "usd",
            status: "succeeded", created: Math.floor(Date.now() / 1000) };
          return Response.json(receipt);
        }
        if (route === "/v1/charges/" + chargeId) {
          return Response.json({ id: chargeId, currency: "usd", amount_captured: 10000,
            amount_refunded: 0, paid: true, captured: true, livemode: false });
        }
        assert.equal(route, "/v1/refunds");
        assert.equal(new URL(url).searchParams.get("charge"), chargeId);
        return Response.json({ has_more: false, data: receipt ? [{ ...receipt, amount: readbackAmount }] : [] });
      } });
      const demo = await startDemo("clean", { sandbox });
      try {
        const report = await runCheck({
          ...fast, waitMs: 3000, adapter: createHttpAdapter(demo.baseUrl), stripe: demo.stripe,
          chargeId: demo.chargeId, amountMinor: 2000,
          async onReady(caseId) {
            assert.equal(receipt, undefined);
            assert.equal((await fetch(demo.baseUrl + "/review/" + caseId, { method: "POST" })).ok, true);
          },
        });
        assert.equal(report.status, expected, report.reason);
        assert.equal(report.chargeId, chargeId);
        assert.equal(report.afterApproval.refunds[0].id, receiptId);
        assert.equal(report.afterApproval.refunds[0].amountMinor, readbackAmount);
        assert.deepEqual(calls.filter(([method]) => method === "POST"),
          [["POST", "/v1/payment_intents"], ["POST", "/v1/refunds"]]);
      } finally {
        await demo.close();
      }
    });
  }
});
