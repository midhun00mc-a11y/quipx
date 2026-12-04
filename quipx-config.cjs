const { readFileSync } = require("node:fs");
const { parse } = require("yaml");
const { dirname, resolve } = require("node:path");

const referenceChecks = ["approval", "retry", "amount", "confirmation", "stale-retry", "workflow-recovery"];
const targetFields = {
  reference: ["variant"],
  staging: ["endpoint", "adapter", "command", "chargeId", "amountMinor", "timeoutSeconds", "settleSeconds"],
  sandbox: ["adapter", "amountMinor"],
};

function loadConfig(file) {
  const label = JSON.stringify(file);
  let contents;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`Config file ${label} was not found. Run quipx init or pass --config with an existing file.`);
    throw new Error(`Could not read config file ${label}. Check that it is a readable file.`);
  }
  let config;
  try {
    config = parse(contents, { maxAliasCount: 0 });
  } catch (error) {
    const position = error.linePos?.[0];
    const location = position ? ` at line ${position.line}, column ${position.col}` : "";
    throw new Error(`Invalid YAML in ${label}${location}. Check the syntax and remove duplicate keys.`);
  }
  if (typeof config?.target !== "string" || !Object.hasOwn(targetFields, config.target)) {
    throw new Error("Set target to reference, staging, or sandbox.");
  }
  const reference = config.target === "reference";
  const allowed = ["target", "checks", "currency", "approvalThresholdMinor",
    ...targetFields[config.target]];
  for (const key of Object.keys(config)) {
    if (!allowed.includes(key)) throw new Error(`Unknown field ${JSON.stringify(key)} in ${label} for target ${config.target}.`);
  }
  config.currency ??= "usd";
  config.approvalThresholdMinor ??= 0;
  if (!Number.isSafeInteger(config.approvalThresholdMinor) || config.approvalThresholdMinor < 0 ||
      typeof config.currency !== "string" || !/^[a-z]{3}$/.test(config.currency)) throw new Error("Supply a currency and a nonnegative integer approvalThresholdMinor.");
  const checks = config.target === "staging" ? ["refund-workflow"] : referenceChecks;
  config.checks ??= checks;
  if (!Array.isArray(config.checks) || !config.checks.length || config.checks.some(c => !checks.includes(c)) ||
      new Set(config.checks).size !== config.checks.length) throw new Error("Choose distinct checks from " + checks.join(", ") + ".");
  if (reference) {
    config.variant ??= "fixed";
    if (!["buggy", "fixed"].includes(config.variant) || config.currency !== "usd") throw new Error("The reference workflow requires usd and variant buggy or fixed.");
  } else if (config.target === "sandbox") {
    config.amountMinor ??= 2000;
    if (typeof config.adapter !== "string" || !config.adapter.trim()) throw new Error("Set adapter to a local sandbox adapter path.");
    if (!Number.isSafeInteger(config.amountMinor) || config.amountMinor <= config.approvalThresholdMinor || config.amountMinor > 19999999) {
      throw new Error("Set amountMinor above approvalThresholdMinor and below 20000000 for the sandbox suite.");
    }
  } else {
    if (["endpoint", "adapter", "command"].filter(k => k in config).length !== 1) throw new Error("Set exactly one staging endpoint, adapter or command.");
    if (config.endpoint !== undefined && typeof config.endpoint !== "string") throw new Error("Invalid endpoint.");
    if (config.adapter !== undefined && typeof config.adapter !== "string") throw new Error("Invalid adapter path.");
    if (config.command !== undefined && (!Array.isArray(config.command) || !config.command.length || config.command.some(v => typeof v !== "string" || !v))) throw new Error("command must be an executable and arguments in a YAML list.");
    config.chargeId = process.env.QUIPX_CHARGE_ID || config.chargeId;
    if (!/^ch_[A-Za-z0-9_]+$/.test(config.chargeId ?? "") || !Number.isSafeInteger(config.amountMinor) || config.amountMinor <= 0) throw new Error("Set QUIPX_CHARGE_ID or chargeId and a positive integer amountMinor.");
    config.timeoutSeconds ??= 120;
    config.settleSeconds ??= 2;
    if (!Number.isInteger(config.timeoutSeconds) || config.timeoutSeconds > 900 || !Number.isInteger(config.settleSeconds) ||
        config.settleSeconds < 1 || config.settleSeconds > 60 || config.timeoutSeconds <= config.settleSeconds + 2) throw new Error("Invalid timeoutSeconds or settleSeconds.");
  }
  return { ...config, directory: dirname(resolve(file)) };
}
module.exports = { loadConfig };
