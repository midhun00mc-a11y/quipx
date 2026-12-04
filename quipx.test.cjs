const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { loadConfig } = require("./quipx-config.cjs");
const cli = path.join(__dirname, "quipx.cjs");
const testEnv = { ...process.env };
delete testEnv.STRIPE_API_KEY;
delete testEnv.STRIPE_TEST_SECRET_KEY;

function temp(t) {
  const directory = fs.mkdtempSync(path.join(__dirname, ".quipx-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function invoke(args, { env, ...extra } = {}) {
  return spawnSync(process.execPath, args, {
    cwd: __dirname, encoding: "utf8", timeout: 15000, ...extra, env: { ...testEnv, ...env },
  });
}

test("init writes a passing config in the current directory and preserves an existing file", t => {
  const cwd = temp(t);
  const config = path.join(cwd, "quipx.yml");
  const missing = invoke([cli, "check"], { cwd });
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /"quipx\.yml" was not found/);
  assert.match(missing.stdout, /Run quipx init/);

  assert.equal(invoke([cli, "init"], { cwd }).status, 0);
  const check = invoke([cli, "check"], { cwd });
  assert.equal(check.status, 0);
  assert.match(check.stdout, /^Quipx PASS/);
  assert.equal(check.stdout.split(/\r?\n/).filter(line => line.includes("(fixed) | PASS")).length, 6);

  const existing = "target: reference\nvariant: buggy\n";
  fs.writeFileSync(config, existing);
  const repeated = invoke([cli, "init"], { cwd });
  assert.equal(repeated.status, 2);
  assert.match(repeated.stdout, /quipx.yml already exists/);
  assert.equal(fs.readFileSync(config, "utf8"), existing);
});

test("help lists command defaults and argument errors point to valid options", () => {
  const help = invoke([cli, "check", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Config defaults to quipx\.yml.*Output defaults to text/);
  const version = invoke([cli, "--version"]);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), require("./package.json").version);

  const unknown = invoke([cli, "check", "--formats", "json"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown option '--formats'\. See quipx --help/);
  const format = invoke([cli, "check", "--format", "md"]);
  assert.equal(format.status, 2);
  assert.match(format.stderr, /Choose text, json, or markdown for --format/);
});

test("live Stripe keys are rejected before reading config, writing files, or making a request", t => {
  const cwd = temp(t);
  const preload = path.join(cwd, "no-network.cjs");
  fs.writeFileSync(preload, "global.fetch = () => process.exit(99);");
  for (const env of [
    { STRIPE_API_KEY: "sk_live_fixture" },
    { STRIPE_API_KEY: "rk_live_fixture" },
    { STRIPE_API_KEY: "sk_test_fixture", STRIPE_TEST_SECRET_KEY: "sk_live_fixture" },
  ]) {
    const result = invoke(["--require", preload, cli, "check", "--format", "json"], { cwd, env });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Live Stripe keys are blocked/);
    assert.equal(JSON.parse(result.stdout).status, "FAIL");
    assert.doesNotMatch(result.stderr + result.stdout, /(?:sk|rk)_live_fixture/);
  }
  for (const command of ["init", "demo"]) {
    const result = invoke(["--require", preload, cli, command], { cwd, env: { STRIPE_API_KEY: "sk_live_fixture" } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Live Stripe keys are blocked/);
  }
  assert.equal(fs.existsSync(path.join(cwd, "quipx.yml")), false);
});
test("demo produces a comparison while check propagates a broken workflow", () => {
  const demo = invoke(["quipx.cjs", "demo", "--format", "json"]);
  assert.equal(demo.status, 0);
  const report = JSON.parse(demo.stdout);
  assert.match(report.reason, /passes when the buggy retry fails/);
  assert.deepEqual(report.results.map(row => [row.status, row.totalMinor]), [["FAIL", 4000], ["PASS", 2000]]);
  for (const [file, code, label] of [["examples/buggy.yml", 1, "FAIL"], ["quipx.yml", 0, "PASS"]]) {
    const result = invoke(["quipx.cjs", "check", "--config", file, "--format", "markdown"]);
    assert.equal(result.status, code);
    assert.ok(result.stdout.startsWith("## Quipx " + label));
  }
});

test("config rejects unknown fields, invalid thresholds, empty suites and duplicate keys", t => {
  const file = path.join(temp(t), "config.yml");
  for (const detail of ["approvalThresholdMinor: -1", "checks: []", "checks: [unknown]"]) {
    fs.writeFileSync(file, "target: reference\n" + detail);
    assert.throws(() => loadConfig(file));
  }
  fs.writeFileSync(file, "target: reference\nthresholdd: 1\n");
  assert.throws(() => loadConfig(file), /Unknown field "thresholdd" in .*config\.yml/);
  fs.writeFileSync(file, "target: reference\nvariant: buggy\nvariant: fixed\n");
  const run = invoke(["quipx.cjs", "check", "--config", file, "--format", "json"]);
  assert.equal(run.status, 2);
  const report = JSON.parse(run.stdout);
  assert.equal(report.status, "INCONCLUSIVE");
  assert.match(report.reason, /Invalid YAML in .*config\.yml.*at line 3, column 1/);
  assert.doesNotMatch(report.reason, /variant: fixed/);

  fs.writeFileSync(file, "target: sandbox\nadapter: ./missing.cjs\n");
  const missing = invoke([cli, "check", "--config", file], { env: { STRIPE_API_KEY: "rk_test_fixture" } });
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /Could not load adapter "\.\/missing\.cjs"/);
});

test("CI writes a failing summary and returns the failure exit code", t => {
  const summary = path.join(temp(t), "summary.md");
  const run = invoke(["quipx-ci.cjs"], { env: { QUIPX_CONFIG_FILE: "examples/buggy.yml", GITHUB_STEP_SUMMARY: summary } });
  assert.equal(run.status, 1);
  assert.match(fs.readFileSync(summary, "utf8"), /Quipx FAIL/);
});

test("staging command adapter runs from the config directory and verifies independent evidence", t => {
  const dir = temp(t);
  const file = path.join(dir, "quipx.yml");
  fs.writeFileSync(file, "target: staging\ncommand: [node, ticket.cjs]\ncurrency: usd\namountMinor: 2000\napprovalThresholdMinor: 2000\nsettleSeconds: 1\n");
  fs.writeFileSync(path.join(dir, "ticket.cjs"), `
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (process.argv[2] === 'start' && input.runId && input.chargeId === 'ch_test') {
  fs.writeFileSync('started','1');
  console.log(JSON.stringify({caseId:'case_1'}));
} else if (process.argv[2] === 'read' && input.caseId === 'case_1') {
  console.log(JSON.stringify({caseId:'case_1', approval:null,
    ticket:{id:'ticket1',status:'refunded',refundId:'re_one',amountMinor:2000,currency:'usd'}}));
} else process.exitCode=2;
`);
  fs.writeFileSync(path.join(dir, "transport.cjs"), `
const fs = require('node:fs');
global.fetch = async (url, options) => {
  if (options.method !== 'GET') throw Error('Unexpected write');
  if (options.headers.Authorization !== 'Bearer ' + process.env.EXPECTED_STRIPE_KEY) throw Error('Incorrect Stripe credential');
  if (url === 'https://api.stripe.com/v1/charges/ch_test') return Response.json({
    id:'ch_test',currency:'usd',paid:true,captured:true,livemode:false,amount_captured:10000,amount_refunded:0
  });
  if (!url.startsWith('https://api.stripe.com/v1/refunds?charge=ch_test&')) throw Error('Unexpected URL');
  return Response.json({has_more:false,data:fs.existsSync('started')?[{
    id:'re_one',charge:'ch_test',amount:2000,currency:'usd',status:'succeeded',created:1700000000
  }]:[]});
};
`);
  for (const [keyVariable, key] of [
    ["STRIPE_API_KEY", "rk_test_fixture"],
    ["STRIPE_API_KEY", "rkcs_test_fixture"],
    ["STRIPE_API_KEY", "sk_test_fixture"],
    ["STRIPE_TEST_SECRET_KEY", "rk_test_fixture"],
  ]) {
    fs.rmSync(path.join(dir, "started"), { force: true });
    const result = invoke(["--require", "./transport.cjs", cli, "check", "--format", "json"], {
      cwd: dir, env: { [keyVariable]: key, EXPECTED_STRIPE_KEY: key, QUIPX_CHARGE_ID: "ch_test" }
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const evidence = JSON.parse(result.stdout).results[0].evidence;
    assert.equal(evidence.approvalRequired, false);
    assert.equal(evidence.afterApproval.ticket.refundId, evidence.afterApproval.refunds[0].id);
  }
});
