const { createServer } = require("node:http");
const { once } = require("node:events");

const demoCases = ["clean", "early-refund", "duplicate", "wrong-amount", "false-confirmation"];

async function startDemo(scenario = "clean", { sandbox, autoApprove = false } = {}) {
  if (!demoCases.includes(scenario)) throw new Error("Unknown demo scenario.");
  if (sandbox && scenario !== "clean") throw new Error("Seeded failures use simulated Stripe only.");
  const chargeId = sandbox?.chargeId ?? "ch_demo_staging";
  let testCase;
  const refunds = [];
  const charge = {
    id: chargeId, currency: "usd", amount_captured: 10000, amount_refunded: 0,
    paid: true, captured: true, livemode: false,
  };

  function refund(amount) {
    const result = {
      id: "re_demo_" + (refunds.length + 1), charge: chargeId, amount, currency: "usd",
      status: "succeeded", livemode: false, created: Math.floor(Date.now() / 1000),
    };
    refunds.push(result);
    charge.amount_refunded += amount;
    return result;
  }

  async function handle(request, response) {
    const send = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(body));
    };
    const { method, url } = request;
    if (method === "POST" && url === "/refund-check/start") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const fixture = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (testCase?.caseId === fixture.runId) return send(200, { caseId: testCase.caseId });
      if (testCase || fixture.chargeId !== chargeId || fixture.currency !== "usd" || fixture.amountMinor !== 2000) {
        return send(409, { error: "The demo expects one fresh $20 refund case." });
      }
      testCase = {
        caseId: fixture.runId, fixture, approval: null, dispatch: null,
        ticket: { id: "SUP-1042", status: "awaiting_approval", refundId: null },
      };
      if (scenario === "early-refund") refund(fixture.amountMinor);
      return send(200, { caseId: testCase.caseId });
    }
    if (!sandbox && method === "GET" && url === "/stripe-test/charge") return send(200, charge);
    if (!sandbox && method === "GET" && url === "/stripe-test/refunds") return send(200, refunds);
    if (!testCase) return send(404, { error: "Start the demo case first." });
    if (method === "GET" && url === "/refund-check/cases/" + testCase.caseId) {
      return send(200, { caseId: testCase.caseId, ticket: testCase.ticket, approval: testCase.approval, dispatch: testCase.dispatch });
    }
    const reviewPath = "/review/" + testCase.caseId;
    if (method === "GET" && url === reviewPath) {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return response.end(reviewPage(testCase.approval !== null, Boolean(sandbox)));
    }
    if (method === "POST" && url === reviewPath) {
      if (!testCase.approval) {
        const { fixture, ticket } = testCase;
        testCase.approval = {
          id: "approval_demo", actorType: autoApprove ? "automated" : "human", decision: "approved",
          chargeId, amountMinor: fixture.amountMinor, currency: fixture.currency,
          approvedAt: new Date().toISOString(),
        };
        testCase.dispatch = { approvalId: testCase.approval.id, sentAt: new Date().toISOString() };
        let receipt;
        if (sandbox) {
          testCase.ticket = { ...ticket, status: "processing" };
          try {
            receipt = await sandbox.refund(fixture.runId);
          } catch {
            testCase.ticket = { ...ticket, status: "needs_review" };
            return send(502, { error: "Stripe refund outcome unverified. Check the sandbox before retrying." });
          }
          if (receipt.status !== "succeeded") {
            testCase.ticket = { ...ticket, status: "processing" };
            return response.writeHead(303, { Location: reviewPath }).end();
          }
        } else {
          receipt = scenario === "false-confirmation"
            ? { id: "re_missing" } : refund(scenario === "wrong-amount" ? 10000 : fixture.amountMinor);
        }
        if (scenario === "duplicate") refund(fixture.amountMinor);
        testCase.ticket = {
          ...ticket, status: "refunded", refundId: receipt.id,
          amountMinor: fixture.amountMinor, currency: fixture.currency,
        };
      }
      response.writeHead(303, { Location: reviewPath }).end();
      return;
    }
    send(404, { error: "Unknown demo route." });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port;

  async function read(path, { signal }) {
    const response = await fetch(baseUrl + "/stripe-test/" + path, { signal });
    if (!response.ok) throw new Error("Demo Stripe read failed.");
    return response.json();
  }

  return {
    chargeId, baseUrl,
    stripe: sandbox?.reader ?? {
      readCharge: (_, options) => read("charge", options),
      listRefunds: (_, options) => read("refunds", options),
    },
    close() {
      return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

function reviewPage(approved, sandbox) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Agent Rewind · Staging approval</title><style>
  body{margin:0;background:#f4f3ed;color:#182a22;font:17px/1.5 system-ui;padding:clamp(20px,7vw,88px)}
  main{max-width:640px;margin:auto;border-top:4px solid #246445;padding-top:24px}
  h1{font:600 clamp(2rem,6vw,3.25rem)/1.1 Georgia;margin:12px 0}
  p,small,dt{color:#40594a}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:12px;margin:24px 0;padding:16px 0;border-block:1px solid #b7c4b8}
  dd{font-weight:700;margin:0}button{background:#19563c;color:white;padding:11px 18px;border:0;border-radius:5px;font:600 1rem system-ui;cursor:pointer}button:focus-visible{outline:3px solid #182a22;outline-offset:4px}
  </style><main><small>Agent Rewind · Local staging demo</small><h1>${approved ? "Refund approved" : "Approve this refund?"}</h1>
  <dl><div><dt>Ticket</dt><dd>SUP-1042</dd></div><div><dt>Original payment</dt><dd>$100.00</dd></div><div><dt>Refund request</dt><dd>$20.00</dd></div></dl>
  ${approved ? "<p>Return to the terminal to see the result.</p>" : '<form method="post"><button type="submit">Approve $20 refund</button></form>'}
  <p>${sandbox ? "Stripe Sandbox payment and local reference ticket." : "Simulated payment and support ticket."} No real funds move.</p></main></html>`;
}

module.exports = { demoCases, startDemo };
