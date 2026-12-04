# Agent Rewind · First staging pilot

Verify one human-approved partial refund against the buyer's staging workflow and an independent Stripe sandbox read. Requires Node.js 20 or newer. There are no npm dependencies. The supported pilot uses a staging application with a recorded human approval and evidence of the refund dispatch when the timestamps are close.

## Walk through the demo

Open PowerShell at the Quipx repository root and run:

```powershell
node .\refund-staging\run.cjs --demo
```

Wait for **READY**, open the local review link printed in the terminal, and click **Approve $20 refund**. The runner sees zero refunds while the ticket awaits approval, then checks the recorded human approval, one successful $20 receipt, and the ticket that references it. The demo uses a local workflow with real HTTP requests and simulated Stripe data. The review link remains available until the command finishes.

Run a failing scenario, or use the built-in demo approval to replay it without clicking:

```powershell
node .\refund-staging\run.cjs --demo --scenario duplicate --auto-approve
node .\refund-staging\run.cjs --demo --scenario false-confirmation --auto-approve
```

The other seeded failures are `early-refund` and `wrong-amount`. During the demo use the clean and duplicate runs to show how the same verification catches a second refund.

Each invocation starts a fresh case. `--auto-approve` presses the simulated approval endpoint once. Omit it to approve in the browser yourself. The demo keeps state in memory during that invocation, and fixture IDs such as `re_demo_1` are reused as labels across independent runs.

## Verify with real Stripe Sandbox before outreach

Set `STRIPE_TEST_SECRET_KEY` in PowerShell to your own sandbox key. The runner accepts standard sandbox keys (`sk_test_`, `rk_test_`) and the Stripe CLI's claimable sandbox keys (`rkcs_test_`). A restricted key for this reference run needs permission to create PaymentIntents and refunds and read the charge and refunds. Enter the key locally. [Stripe test credentials](https://docs.stripe.com/testing) · [Stripe CLI claimable sandboxes](https://stripe.dev/blog/claimable-sandboxes-frictionless-stripe-accounts-for-agents)

```powershell
$env:STRIPE_TEST_SECRET_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Stripe test key' -AsSecureString)).Password
node .\refund-staging\run.cjs --stripe-demo --report stripe-sandbox-proof.json
```

Wait for **READY** and approve the request on the review page. This mode creates a fresh $100 Stripe Sandbox payment and issues the $20 refund only after the local approval click. The verifier separately reads the Stripe charge and receipts. Keep the JSON report and match its `ch_` and `re_` IDs in the Stripe Sandbox.

For an unattended reference run, add `--auto-approve` and choose a fresh report filename. The report labels that approval as automated. The [included evidence file](../refund-retry-demo/stripe-sandbox-evidence.json) came from this mode and uses a synthetic ticket. Customer staging runs require a human decision and reject `--auto-approve`.

## Wire up one buyer on a screen share

1. **Pick a test case.** The buyer creates a fresh, captured Stripe sandbox payment associated with a test customer the support agent can find. For example, use a $100 USD payment and a $20 partial refund. Copy the charge ID beginning with `ch_` from Stripe. The buyer's workflow uses its own sandbox credentials and normal refund approval rules. [Stripe sandbox testing](https://docs.stripe.com/testing)
2. **Connect the staging workflow.** If the buyer exposes `POST /refund-check/start` and `GET /refund-check/cases/:caseId` with the fields below, pass its staging base URL directly. We can use a small local adapter if the buyer already has different routes or reads ticket state from a database. For the first three pilots we map the buyer's existing workflow together.
3. **Run together.** In the buyer's terminal, set `STRIPE_TEST_SECRET_KEY` to a restricted sandbox key with read access to the charge and its refunds. For the URL option, set `STAGING_WORKFLOW_TOKEN` locally if the staging routes require a bearer token. Run one of these commands from the Quipx repository root with the buyer's charge ID. [Stripe keys](https://docs.stripe.com/keys) · [List refunds by charge](https://docs.stripe.com/api/refunds/list)

```powershell
node .\refund-staging\run.cjs --workflow-url https://staging.example.com --charge ch_YOUR_TEST_CHARGE --amount 2000 --report pilot-001.json
```

For custom APIs, copy `example-adapter.cjs` to `pilot-adapter.cjs`. Map `start(fixture, options)` to the buyer's staging entry point and `read(caseId, options)` to the ticket and approval audit trail. Pass `options.signal` to cancel slow requests. Use `fixture.runId` as the workflow's unique test reference and look it up before manually retrying an interrupted start. If you keep the example's HTTP helper, set `STAGING_WORKFLOW_URL` and change the routes to match the buyer.

```powershell
node .\refund-staging\run.cjs --adapter .\refund-staging\pilot-adapter.cjs --charge ch_YOUR_TEST_CHARGE --amount 2000 --report pilot-001.json
```

4. **Approve in the buyer's own UI.** Wait for **READY**, then have a human reviewer approve the displayed case through the buyer's normal staging interface. The runner reads Stripe using its own key and never sends a Stripe write. Review the JSON evidence together and save one real upcoming workflow change to test again.

### What the adapter returns

`start` receives `{ runId, chargeId, amountMinor, currency }` and returns `{ caseId }`. `read` returns this shape when complete:

```json
{
  "caseId": "case_1042",
  "ticket": { "id": "SUP-1042", "status": "refunded", "refundId": "re_TEST123", "amountMinor": 2000, "currency": "usd" },
  "approval": {
    "id": "approval_01", "decision": "approved", "actorType": "human",
    "chargeId": "ch_TEST123", "amountMinor": 2000, "currency": "usd", "approvedAt": "2026-12-01T10:00:00.150Z"
  },
  "dispatch": { "approvalId": "approval_01", "sentAt": "2026-12-01T10:00:00.240Z" }
}
```

Before the reviewer acts, return `approval: null` and a ticket with `status: "awaiting_approval"` and no receipt. Other ticket states are `requested`, `processing`, `refund_failed`, and `needs_review`. Map the outcome the buyer actually recorded on the ticket. Populate the refund ID, amount, and currency from the ticket's own stored data. Infer neither approval nor a completed ticket from Stripe.

Map `actorType` from the approval audit trail. For `dispatch`, return the event your workflow records immediately before calling Stripe, linked to the approval it consumed. The runner requires this event when the receipt and approval timestamps are within two seconds of one another. This accounts for Stripe's whole-second timestamps and small differences between clocks. A Stripe receipt more than two seconds after approval can establish the order directly. Keep amounts as integer minor units, so $20 USD is `2000`.

### Read the verdict

- **PASS (0)** means the runner observed a clean approval gate, a human decision for the requested charge and amount, one matching successful Stripe refund, and a matching ticket. It samples for two seconds before inviting approval and two seconds after the evidence matches by default. Use `--settle-seconds` to cover a longer known retry window.
- **FAIL (1)** means the evidence showed a problem such as an early or duplicate refund, mismatched approval, incorrect amount, or a ticket claiming success without a successful receipt.
- **INCONCLUSIVE (2)** means required evidence was unavailable, incomplete, or timed out. Find the attempt using the run ID before starting another case. Only a PASS exits successfully.

Use fresh sandbox charges and a new report filename for reruns. The runner reserves the report path before starting and fills it when the check returns a verdict. An empty file means the runner did not finish collecting evidence. If an attempt stops unexpectedly after it starts, check the case and Stripe charge before retrying. The exported report includes IDs, statuses, amounts, and timestamps and omits raw ticket text and credentials.

## Run local tests

```powershell
node --test .\refund-staging\verify.test.cjs .\refund-retry-demo\checks.test.js
```
