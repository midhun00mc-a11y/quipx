# Quipx

Quipx is the Agent Rewind CLI for testing AI support refund workflows before release. It compares approval, Stripe Sandbox receipts, and the support ticket to verify that a workflow refunds the approved amount once.

## Try Quipx in a new project

To install a published version from the npm registry, run `npm install --save-dev quipx-cli` in your project. In PowerShell, use `npm.cmd install --save-dev quipx-cli`. Then run `npx --no -- quipx demo`, `npx --no -- quipx init`, and `npx --no -- quipx check`. In PowerShell, use `npx.cmd`.

### Install from source

Use Node.js 20 or newer with npm. Open a terminal in an empty project folder and replace the example source path with the folder containing this README, `package.json`, and `quipx.cjs`. Skip `npm init -y` if the project already has a `package.json`. These steps use synthetic data and need no Stripe key.

**Windows PowerShell**

```powershell
npm.cmd init -y
New-Item -ItemType Directory -Force -Path vendor | Out-Null
npm.cmd pack 'C:\path\to\Quipx source' --pack-destination ./vendor
npm.cmd install --save-dev ./vendor/quipx-cli-0.1.0.tgz
npx.cmd --no -- quipx demo
npx.cmd --no -- quipx init
npx.cmd --no -- quipx check
```

The `.cmd` shims also work when PowerShell execution policy blocks npm's `.ps1` scripts.

**macOS or Linux**

```sh
npm init -y
mkdir -p vendor
npm pack '/path/to/Quipx source' --pack-destination ./vendor
npm install --save-dev ./vendor/quipx-cli-0.1.0.tgz
npx --no -- quipx demo
npx --no -- quipx init
npx --no -- quipx check
```

Use the archive filename printed by `npm pack` if it differs from the example. Keep the archive, `package.json`, and `package-lock.json` together so `npm ci` works from a fresh checkout. If npm reports `EACCES` or `EPERM` for its cache, retry with `npm_config_cache` set to a writable directory.

`demo` succeeds when it shows the expected buggy retry failure ($40 in two refunds) and the fixed retry pass ($20 in one refund). `init` creates `quipx.yml` in the current directory. If the file exists, `init` preserves it and exits 2. `check` reads `./quipx.yml` by default. The starter config should report six passing checks. Use `--config <path>` to select a different file and `--format json` or `--format markdown` for structured output. The default is text. Add `--help` to a command for its options or run `npx --no -- quipx --version` to see the installed version. The `--` separator passes Quipx flags through npm. In PowerShell, use `npx.cmd`.

Use `check` to gate a release. It exits 0 for PASS, 1 for FAIL or a blocked live key, and 2 for INCONCLUSIVE or a setup error. JSON and Markdown reports go to standard output. Argument errors, live-key diagnostics, progress, and reviewer instructions go to standard error.

### Verify that live keys are rejected

Run this from the project where you installed Quipx. The fake `sk_live_` value should show `Live Stripe keys are blocked` and exit 1. The CLI rejects the prefix before reading the config or contacting Stripe.

**Windows PowerShell**

```powershell
$quipxPreviousKey = $env:STRIPE_API_KEY
try {
  $env:STRIPE_API_KEY = 'sk_live_test123'
  npx.cmd --no -- quipx check
  $LASTEXITCODE
} finally {
  $env:STRIPE_API_KEY = $quipxPreviousKey
}
```

**macOS or Linux**

```sh
STRIPE_API_KEY=sk_live_test123 npx --no -- quipx check
echo "$?"
```

### Run from the Quipx source folder

```sh
npm ci
node quipx.cjs demo
node quipx.cjs check
npm test
```

Use `npm.cmd` for the npm commands in PowerShell. To see a failing check report, run `node quipx.cjs check --config ./examples/buggy.yml --format markdown` separately. This example intentionally exits 1.

### Configure a run

The included [quipx.yml](quipx.yml) runs the bundled reference workflow with one representative case per selected check. Set `variant: buggy` to exercise its errors. Both reference variants use synthetic data. To test your agent, copy [the staging config](examples/staging.yml), set its endpoint, and supply a fresh sandbox charge ID through `QUIPX_CHARGE_ID`. For read-only verification, give Quipx a sandbox key with read access to charges and refunds. Set `STAGING_WORKFLOW_TOKEN` if the endpoint needs a bearer token.

Amounts and thresholds use integer minor units in the configured currency. A $20 refund with a $15 threshold requires human approval. At exactly $20 with a $20 threshold, approval is optional. Zero is the default threshold and requires approval on every positive amount. Above the threshold, wait for READY and approve in the staging UI. Quipx observes the configured policy and compares independent evidence. Configure the matching policy in your own application.

Use one staging connection in the YAML:

- `endpoint` uses the two HTTP routes in the [integration guide](refund-staging/README.md).
- `adapter: ./my-adapter.cjs` loads the same two-function Node adapter relative to the config file.
- `command: [node, ./my-adapter.cjs]` starts a subprocess from the config directory for each operation, appending either `start` or `read` as its final argument. Read one JSON object from stdin (the fixture for start, or `{"caseId":"…"}` for read). Write the corresponding adapter result as JSON to stdout and exit 0. Persist case state between subprocesses.

Staging uses `checks: [refund-workflow]` to evaluate approval, duplicate receipts, exact amount and ticket outcome together on the same test payment. For a deployed staging workflow, set the endpoint to the version you intend to test and use a fresh charge per invocation. `timeoutSeconds` defaults to 120 seconds for the full check, including approval. `settleSeconds` defaults to a 2-second observation window once the receipt and ticket match.

Use `target: sandbox` for all six named scenarios against a local agent and real Stripe test payments. The suite defaults to USD, a refund of 2000 cents, and all six checks (`approval`, `retry`, `amount`, `confirmation`, `stale-retry`, and `workflow-recovery`). Set the adapter path relative to the config file and set `approvalThresholdMinor` below the refund amount. The adapter's `createCase({ chargeAmount, currency, approvalThresholdMinor, requestId })` creates a fresh captured Stripe test charge and returns `chargeId`, `submit(request, action)`, `readTicket()`, and `seedStaleRefund(request)` for each case. Quipx independently reads Stripe and puts the test charge and refund IDs in the report.

The request contains `chargeId`, `amountCents`, `approved`, and `requestId`. Handle `refund` as a regular request, `drop-response` and `fail-ticket-update` as interruptions that leave the ticket open after Stripe refunds, and `reconcile` as recovery from an existing Stripe refund. For the stale case, `seedStaleRefund` adds a partial refund with `metadata.quipx_request_id` matching the request and a different idempotency key from the agent's active key. Keep the test ticket open until the agent confirms the receipt. The suite simulates approval and interruptions while exercising real Stripe Sandbox APIs.

### Provision a Stripe Sandbox

Install the [Stripe CLI](https://docs.stripe.com/cli/install). From a terminal where Git has `user.email` and `user.name` configured and the Stripe CLI is signed out, run:

```sh
stripe sandbox create --from-git --non-interactive
```

The command prints a temporary `rkcs_test_` key and a claim URL. Unclaimed sandboxes expire after seven days. To keep the sandbox and its test data, run `stripe sandbox claim` and complete the claim in the browser. For repeatable refund-writing tests, switch to a sandbox restricted key (`rk_test_`). In the selected sandbox's **API keys**, choose **Create restricted key** and set **Charges and Refunds** to **Write**, leaving the other resources at **None**. For Quipx verification alone, **Read** is sufficient. If your fixture code creates test payments with PaymentIntents, use a separate key with **Payment Intents** set to **Write**. [Stripe CLI sandbox reference](https://docs.stripe.com/cli/sandbox) · [Stripe restricted API keys](https://docs.stripe.com/keys/restricted-api-keys)

Set `STRIPE_API_KEY` in your environment to the `rk_test_`, `rkcs_test_`, or `sk_test_` credential. Quipx also accepts `STRIPE_TEST_SECRET_KEY` when `STRIPE_API_KEY` is unset. To use a local file, add `.env` to your project's `.gitignore`, then create `.env` with an entry named `STRIPE_API_KEY` and set its value locally. With Node.js 20.6 or newer, load the file explicitly using `node --env-file=.env ./node_modules/quipx-cli/quipx.cjs check` from your project, or `node --env-file=.env quipx.cjs check` from the Quipx source folder. The CLI blocks both `sk_live_` and `rk_live_` keys before config loading or network access.

### GitHub Actions

The [source workflow](.github/workflows/refunds.yml) runs the [local Action](action.yml) on pull requests and manual dispatches. Its default config tests the reference workflow. The Action returns the CLI exit status and writes Markdown to the GitHub job summary on both success and failure. On GitHub plans that support required checks for the repository, select **refund-check** in the target branch rules to block merges. For staging, provide a trusted checkout, its staging config and sandbox credentials. Above-threshold runs need a reviewer.

To use the composite Action before publication, copy the Quipx source folder, including `package-lock.json`, into your repository and use a local action path after checkout:

```yaml
- uses: ./tools/quipx
  with:
    config: ./my-staging.yml
```

A remote Action reference requires the actual published repository owner, name and tag. For local CI rehearsal use `node quipx-ci.cjs`. Set `QUIPX_CONFIG_FILE` to select the config and `GITHUB_STEP_SUMMARY` to save the Markdown summary to a file.

## See the $20-to-$40 retry bug in a browser

Open [the browser demo](refund-retry-demo/index.html). Start with the approval check, confirm zero refunds while approval is pending, and click **Approve $20 refund**. Then open the retry check and run both versions. In the broken version, the ticket says $20 while two receipts add up to $40. After the fix, Stripe records one $20 refund.

The browser demo simulates early refunds, duplicate retries, false confirmations, wrong amounts, stale retries, and failures when updating the ticket. A separate [Stripe Sandbox report](refund-retry-demo/stripe-sandbox-evidence.json) records a verified $20 test refund using automated test approval and a synthetic ticket.

## Run the original staging CLI

The original staging CLI runs with Node.js 20 or newer and has no npm dependencies.

```sh
node refund-staging/run.cjs --demo --auto-approve
node refund-staging/run.cjs --demo --scenario duplicate --auto-approve
node --test refund-staging/verify.test.cjs refund-retry-demo/checks.test.js
```

The first run passes. The duplicate scenario deliberately fails with exit code 1 after recording two simulated refunds. To click the local approval button yourself, omit `--auto-approve` and open the review link once the runner prints **READY**.

## Check your staging workflow

1. Create a fresh captured payment in Stripe Sandbox.
2. Connect your staging workflow with two HTTPS routes or a small adapter. The runner submits a test request, then reads the approval and ticket from your workflow.
3. When the runner prints **READY**, approve the request in your own staging UI. Agent Rewind reads the refund from Stripe with a sandbox key in your environment and checks it against the approval and ticket.

See the [staging integration guide](refund-staging/README.md) for the adapter contract and commands. The runner checks one case over a configurable observation window. The staging workflow performs the refund. The verifier uses read-only Stripe requests in this mode.

## Share feedback

If you try Agent Rewind, open an issue with the workflow you wanted to test, what was easy or hard to connect, and whether you used it on a later change. Use a synthetic example or redacted output so the issue contains no Stripe keys, customer data, or private staging URLs.

## License

Quipx is available under the Apache License 2.0. [License text](LICENSE)
