// Copy this file and map these two calls to your existing staging workflow.
function createHttpAdapter(baseUrl, token) {
  const base = new URL(baseUrl);
  if (base.username || base.password || base.search || base.hash ||
      (base.protocol !== "https:" && !(base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)))) {
    throw new Error("Use an HTTPS staging workflow URL or a loopback demo URL.");
  }
  const root = base.href.replace(/\/$/, "");

  async function request(path, { signal, body } = {}) {
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    if (body) headers["Content-Type"] = "application/json";
    const response = await fetch(root + path, {
      method: body ? "POST" : "GET", headers, signal, redirect: "error",
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new Error("Staging workflow request failed.");
    return response.json();
  }

  return {
    start(fixture, { signal }) {
      return request("/refund-check/start", { signal, body: fixture });
    },
    read(caseId, { signal }) {
      return request("/refund-check/cases/" + encodeURIComponent(caseId), { signal });
    },
  };
}

module.exports = {
  createHttpAdapter,
  start: (...args) => createHttpAdapter(process.env.STAGING_WORKFLOW_URL, process.env.STAGING_WORKFLOW_TOKEN).start(...args),
  read: (...args) => createHttpAdapter(process.env.STAGING_WORKFLOW_URL, process.env.STAGING_WORKFLOW_TOKEN).read(...args),
};
