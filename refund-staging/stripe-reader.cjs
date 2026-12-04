const chargeIdPattern = /^ch_[A-Za-z0-9_]+$/;
const refundIdPattern = /^re_[A-Za-z0-9_]+$/;

function stripeTransport(key, fetchRequest, keyVariable = "STRIPE_TEST_SECRET_KEY") {
  if (!/^(sk|rk|rkcs)_test_[A-Za-z0-9_]+$/.test(key ?? "")) {
    throw new Error(`Set ${keyVariable} to a Stripe sandbox key (sk_test_, rk_test_, or rkcs_test_).`);
  }

  return async (path, { signal, fields, idempotencyKey } = {}) => {
    const headers = { Authorization: "Bearer " + key };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const response = await fetchRequest("https://api.stripe.com/v1/" + path, {
      method: fields ? "POST" : "GET",
      redirect: "error",
      signal,
      headers,
      body: fields ? new URLSearchParams(fields) : undefined,
    });
    if (!response.ok) {
      const details = await response.json().catch(() => null);
      const fields = [details?.error?.code, details?.error?.param]
        .filter(value => typeof value === "string" && /^[a-z0-9_\[\]]{1,80}$/i.test(value));
      const hint = fields.length ? ", " + fields.join(", ") : "";
      throw new Error("Stripe sandbox request failed (HTTP " + response.status + hint + ").");
    }
    return response.json();
  };
}

function createStripeReader(key, { fetchRequest = fetch, keyVariable } = {}) {
  const get = stripeTransport(key, fetchRequest, keyVariable);

  function assertChargeId(id) {
    if (!chargeIdPattern.test(id)) throw new Error("Expected a Stripe charge ID starting with ch_.");
  }

  return {
    async readCharge(id, { signal } = {}) {
      assertChargeId(id);
      const charge = await get("charges/" + id, { signal });
      if (charge.id !== id || charge.livemode !== false) {
        throw new Error("Stripe did not confirm this is the requested sandbox charge.");
      }
      return charge;
    },
    async listRefunds(id, { signal } = {}) {
      assertChargeId(id);
      const query = new URLSearchParams({ charge: id, limit: "100" });
      const list = await get("refunds?" + query, { signal });
      if (list.has_more !== false || !Array.isArray(list.data) ||
          list.data.some(refund => refund?.charge !== id ||
            (refund.livemode !== undefined && refund.livemode !== false) ||
            !refundIdPattern.test(refund.id))) {
        throw new Error("Stripe did not return complete sandbox refunds for this charge.");
      }
      // Stripe Refund objects can omit livemode. This reader only authenticates
      // with sandbox keys, and the verifier separately checks the parent Charge.
      return list.data.map(refund => ({ ...refund, livemode: false }));
    },
  };
}

async function createStripeReference(key, { fetchRequest = fetch } = {}) {
  const request = stripeTransport(key, fetchRequest);
  const intent = await request("payment_intents", {
    signal: AbortSignal.timeout(10000),
    fields: {
      amount: "10000", currency: "usd", payment_method: "pm_card_visa",
      confirm: "true", return_url: "http://localhost/",
    },
  });
  if (intent.livemode !== false || intent.status !== "succeeded" ||
      intent.amount_received !== 10000 || intent.currency !== "usd" ||
      !chargeIdPattern.test(intent.latest_charge ?? "")) {
    throw new Error("Stripe did not return a fresh, captured $100 sandbox payment.");
  }
  const chargeId = intent.latest_charge;
  return {
    chargeId,
    reader: createStripeReader(key, { fetchRequest }),
    async refund(runId) {
      const result = await request("refunds", {
        signal: AbortSignal.timeout(10000), idempotencyKey: "rewind-reference-" + runId,
        fields: { charge: chargeId, amount: "2000", "metadata[rewind_run_id]": runId },
      });
      if ((result.livemode !== undefined && result.livemode !== false) || result.charge !== chargeId ||
          result.amount !== 2000 || result.currency !== "usd" ||
          !refundIdPattern.test(result.id ?? "")) {
        throw new Error("Stripe did not return the expected sandbox refund.");
      }
      return result;
    },
  };
}

module.exports = { chargeIdPattern, refundIdPattern, createStripeReader, createStripeReference };
