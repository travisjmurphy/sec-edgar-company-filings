import http from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  generateReceiptKeyPair,
  verifySignedReceipt,
  verifyCdpJwt,
  RECEIPT_HEADER,
  RECEIPT_SIG_HEADER,
} from "../guard/index.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleWorkerRequest } from "../index.js";
import { decodeBase64Json, encodeBase64Json, DEFAULT_FACILITATOR_URL } from "../x402.js";
import { clearTickerCache } from "../edgar.js";

const ORIGIN = "https://sec-edgar.example.com";
const VALID_PAY_TO = "0x26abdbd6cfc29e49dae97643ea979677744a6866";
const BASE_ENV = { X402_PAY_TO: VALID_PAY_TO };

const CORE_FIELDS = ["product", "price", "currency", "store", "country", "url", "timestamp"];
const EDGAR_FIELDS = ["ticker", "cik", "company_name", "form", "filing_date", "report_date", "accession_number", "primary_document", "index_url", "fetched_at", "schema_version"];

function makeMockPaymentHeader() {
  return encodeBase64Json({
    x402Version: 2,
    scheme: "exact",
    network: "eip155:8453",
    payload: { signature: "0xdeadbeef", authorization: { from: "0x1111111111111111111111111111111111111111" } },
  });
}

function makeMockFacilitator(options = {}) {
  const valid = options.valid ?? true;
  const settleOk = options.settleOk ?? true;
  let verifyCalls = 0;
  let settleCalls = 0;
  const fetchImpl = async (input) => {
    const url = String(input);
    if (url.endsWith("/verify")) {
      verifyCalls++;
      return new Response(JSON.stringify(valid ? { isValid: true, payer: "0x1111111111111111111111111111111111111111" } : { isValid: false, invalidReason: "bad sig" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/settle")) {
      settleCalls++;
      return new Response(JSON.stringify(settleOk ? { success: true, transaction: "0xtxhash123", network: "eip155:8453", payer: "0x1111111111111111111111111111111111111111" } : { success: false, errorReason: "settle failed" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, getVerifyCalls: () => verifyCalls, getSettleCalls: () => settleCalls };
}

function paid(url, init = {}) {
  return new Request(url, { ...init, headers: { ...(init.headers || {}), "PAYMENT-SIGNATURE": makeMockPaymentHeader() } });
}

test("free discovery routes: /health, /, /openapi.json, /.well-known/x402, /.well-known/mcp/server-card.json, /llms.txt", async () => {
  const health = await handleWorkerRequest(new Request(ORIGIN + "/health"), BASE_ENV);
  assert.equal(health.status, 200);
  const h = await health.json();
  assert.equal(h.status, "ok");
  assert.equal(h.network, "eip155:8453");
  assert.equal(h.x402_configured, true);
  assert.equal(h.schema_version, "1.0.0");

  const root = await handleWorkerRequest(new Request(ORIGIN + "/"), BASE_ENV);
  assert.equal(root.status, 200);
  const r = await root.json();
  assert.equal(r.pricing.priceUsd, "0.004");
  assert.equal(r.pricing.amountAtomic, "4000");
  assert.equal(r.pricing.network, "eip155:8453");
  assert.equal(r.pricing.asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(r.pricing.facilitatorUrl, DEFAULT_FACILITATOR_URL);
  assert.equal(r.endpoints.filings, "/v1/filings");

  const openapi = await handleWorkerRequest(new Request(ORIGIN + "/openapi.json"), BASE_ENV);
  assert.equal(openapi.status, 200);
  const o = await openapi.json();
  assert.equal(o.openapi, "3.1.0");
  assert.ok(o.paths["/v1/filings"].get && o.paths["/v1/filings"].post);
  assert.ok(o.paths["/mcp"]);
  assert.ok(o.paths["/.well-known/x402"]);

  const wk = await handleWorkerRequest(new Request(ORIGIN + "/.well-known/x402"), BASE_ENV);
  assert.equal(wk.status, 200);
  const w = await wk.json();
  assert.equal(w.x402Version, 2);
  assert.equal(w.network, "eip155:8453");
  assert.equal(w.asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(w.priceUsd, "0.004");
  assert.equal(w.payTo, VALID_PAY_TO);
  assert.equal(w.schema_version, "1.0.0");

  const card = await handleWorkerRequest(new Request(ORIGIN + "/.well-known/mcp/server-card.json"), BASE_ENV);
  assert.equal(card.status, 200);
  const c = await card.json();
  assert.equal(c.serverInfo.name, "sec-edgar-company-filings");
  assert.equal(c.tools.length, 1);
  assert.equal(c.tools[0].name, "get_sec_filings");

  const llms = await handleWorkerRequest(new Request(ORIGIN + "/llms.txt"), BASE_ENV);
  assert.equal(llms.status, 200);
  const text = await llms.text();
  assert.ok(text.includes("/v1/filings"));
  assert.ok(text.includes("0.004"));

  // Static discovery files match the live builders (staged origin).
  const staged = "https://x402-sec-edgar-company-filings.workers.dev";
  const fileWk = JSON.parse(readFileSync(new URL("../../discovery/x402.json", import.meta.url), "utf8"));
  const liveWk = await (await handleWorkerRequest(new Request(staged + "/.well-known/x402"), {})).json();
  assert.deepEqual(fileWk, liveWk);
  const fileCard = JSON.parse(readFileSync(new URL("../../discovery/server-card.json", import.meta.url), "utf8"));
  const liveCard = await (await handleWorkerRequest(new Request(staged + "/.well-known/mcp/server-card.json"), {})).json();
  assert.deepEqual(fileCard, liveCard);
});

test("missing or invalid X402_PAY_TO fails closed with HTTP 503", async () => {
  for (const env of [{}, { X402_PAY_TO: "not-an-address" }, { X402_PAY_TO: "0x1234" }]) {
    const res = await handleWorkerRequest(new Request(ORIGIN + "/v1/filings?tickers=AAPL"), env);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "PAY_TO_UNSET");
    const mcp = await handleWorkerRequest(new Request(ORIGIN + "/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_sec_filings", arguments: { tickers: ["AAPL"] } } }) }), env);
    assert.equal(mcp.status, 503);
  }
  const health = await (await handleWorkerRequest(new Request(ORIGIN + "/health"), {})).json();
  assert.equal(health.x402_configured, false);
});

test("free 400 on invalid input (before payment gate, no facilitator calls)", async () => {
  const fac = makeMockFacilitator();
  const cases = [
    new Request(ORIGIN + "/v1/filings?maxItems=0"),
    new Request(ORIGIN + "/v1/filings?maxItems=5000"),
    new Request(ORIGIN + "/v1/filings?dateFrom=2026-13-40"),
    new Request(ORIGIN + "/v1/filings?dateFrom=2026-05-01&dateTo=2026-01-01"),
    new Request(ORIGIN + "/v1/filings?cik=notacik"),
    new Request(ORIGIN + "/v1/filings", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" }),
    new Request(ORIGIN + "/v1/filings", { method: "POST", headers: { "Content-Type": "application/json" }, body: "[1,2]" }),
  ];
  for (const req of cases) {
    const res = await handleWorkerRequest(req, BASE_ENV, { facilitatorFetch: fac.fetchImpl });
    assert.equal(res.status, 400, req.url + " " + req.method);
    assert.equal((await res.json()).code, "INVALID_QUERY");
  }
  const mcpBad = await handleWorkerRequest(new Request(ORIGIN + "/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_sec_filings", arguments: { maxItems: -3 } } }) }), BASE_ENV, { facilitatorFetch: fac.fetchImpl });
  assert.equal(mcpBad.status, 400);
  assert.equal(fac.getVerifyCalls(), 0);
  assert.equal(fac.getSettleCalls(), 0);
});

test("unpaid request returns 402 with canonical PAYMENT-REQUIRED header (GET and POST)", async () => {
  for (const req of [
    new Request(ORIGIN + "/v1/filings?tickers=AAPL"),
    new Request(ORIGIN + "/v1/filings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tickers: ["MSFT"] }) }),
  ]) {
    const res = await handleWorkerRequest(req, BASE_ENV);
    assert.equal(res.status, 402);
    const header = res.headers.get("PAYMENT-REQUIRED");
    assert.ok(header);
    const decoded = decodeBase64Json(header);
    assert.equal(decoded.x402Version, 2);
    assert.equal(decoded.accepts[0].scheme, "exact");
    assert.equal(decoded.accepts[0].network, "eip155:8453");
    assert.equal(decoded.accepts[0].asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
    assert.equal(decoded.accepts[0].amount, "4000");
    assert.equal(decoded.accepts[0].payTo, VALID_PAY_TO);
  }
});

test("invalid/rejected payment returns 402 and settleCalls === 0", async () => {
  const fac = makeMockFacilitator({ valid: false });
  const res = await handleWorkerRequest(paid(ORIGIN + "/v1/filings?tickers=AAPL"), BASE_ENV, { facilitatorFetch: fac.fetchImpl });
  assert.equal(res.status, 402);
  assert.ok(res.headers.get("PAYMENT-REQUIRED"));
  assert.equal(fac.getVerifyCalls(), 1);
  assert.equal(fac.getSettleCalls(), 0);

  const fac2 = makeMockFacilitator();
  const malformed = await handleWorkerRequest(new Request(ORIGIN + "/v1/filings?tickers=AAPL", { headers: { "PAYMENT-SIGNATURE": "%%%not-base64%%%" } }), BASE_ENV, { facilitatorFetch: fac2.fetchImpl });
  assert.equal(malformed.status, 402);
  assert.equal(fac2.getVerifyCalls(), 0);
  assert.equal(fac2.getSettleCalls(), 0);
});

test("paid request returns 200 with live SEC EDGAR AAPL/MSFT filings and PAYMENT-RESPONSE receipt", async () => {
  clearTickerCache();
  const fac = makeMockFacilitator({ valid: true, settleOk: true });
  const res = await handleWorkerRequest(paid(ORIGIN + "/v1/filings?tickers=AAPL,MSFT&forms=10-K,10-Q,8-K&maxItems=10"), BASE_ENV, { facilitatorFetch: fac.fetchImpl });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(fac.getVerifyCalls(), 1);
  assert.equal(fac.getSettleCalls(), 1);
  const receiptHeader = res.headers.get("PAYMENT-RESPONSE");
  assert.ok(receiptHeader);
  const receipt = decodeBase64Json(receiptHeader);
  assert.equal(receipt.success, true);
  assert.equal(receipt.transaction, "0xtxhash123");
  assert.equal(receipt.network, "eip155:8453");

  assert.equal(data.schema_version, "1.0.0");
  assert.ok(data.items.length > 0 && data.items.length <= 10);
  assert.equal(data.count, data.items.length);
  const tickers = new Set(data.items.map((i) => i.ticker));
  assert.ok(tickers.has("AAPL") && tickers.has("MSFT"), "tickers: " + [...tickers]);
  for (const s of data.sources) assert.ok(!Number.isNaN(Date.parse(s.fetched_at)), "fetched_at " + s.fetched_at);
  assert.ok(data.sources.some((s) => s.source === "sec_company_tickers"));
  assert.ok(data.sources.some((s) => s.source === "sec_submissions"));
  for (const row of data.items) {
    for (const f of [...CORE_FIELDS, ...EDGAR_FIELDS]) assert.ok(f in row, "missing " + f);
    assert.equal(row.store, "SEC EDGAR");
    assert.equal(row.country, "US");
    assert.ok(["10-K", "10-Q", "8-K"].includes(row.form), row.form);
    assert.equal(row.insider_form, false);
    assert.ok(row.url.startsWith("https://www.sec.gov/Archives/edgar/data/"));
    assert.ok(row.index_url.endsWith("-index.html"));
    assert.equal(row.schema_version, "1.0.0");
    const blob = JSON.stringify(row).toLowerCase();
    for (const banned of ["phonenumber", "mailing", "business address", "ownername"]) assert.ok(!blob.includes(banned), banned);
  }
  const byTicker = {};
  for (const row of data.items) (byTicker[row.ticker] ??= []).push(row.form + " " + row.filing_date);
  console.log("LIVE AAPL/MSFT:", JSON.stringify({ count: data.count, sources: data.sources.map((s) => ({ source: s.source, status: s.status, fetched_at: s.fetched_at, item_count: s.item_count })), byTicker, sample: data.items[0] }, null, 1));

  // POST body path, CIK lookup, insider forms off by default
  const fac2 = makeMockFacilitator();
  const post = await handleWorkerRequest(paid(ORIGIN + "/v1/filings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cik: "789019", forms: ["ALL"], maxItems: 50 }) }), BASE_ENV, { facilitatorFetch: fac2.fetchImpl });
  const pd = await post.json();
  assert.equal(post.status, 200, JSON.stringify(pd));
  assert.equal(fac2.getSettleCalls(), 1);
  assert.ok(pd.items.every((i) => i.cik === "0000789019" && i.insider_form === false));
  // ticker cache hit on second call
  assert.ok(data.sources.length > 0);
});

test("CRITICAL fail-closed: unknown ticker (0 filings) returns HTTP 503 with settleCalls === 0", async () => {
  const fac = makeMockFacilitator();
  const res = await handleWorkerRequest(paid(ORIGIN + "/v1/filings?tickers=ZZZZZZ"), BASE_ENV, { facilitatorFetch: fac.fetchImpl });
  assert.equal(res.status, 503);
  assert.equal(fac.getVerifyCalls(), 1);
  assert.equal(fac.getSettleCalls(), 0, "MUST NOT settle on 0 filings");
  assert.equal(res.headers.get("PAYMENT-RESPONSE"), null);
  const body = await res.json();
  assert.equal(body.code, "EMPTY_RESULT");
});

test("CRITICAL fail-closed: date filter matching nothing returns 503 with settleCalls === 0", async () => {
  const fac = makeMockFacilitator();
  const res = await handleWorkerRequest(paid(ORIGIN + "/v1/filings?tickers=AAPL&dateFrom=1990-01-01&dateTo=1990-01-02"), BASE_ENV, { facilitatorFetch: fac.fetchImpl });
  assert.equal(res.status, 503);
  assert.equal(fac.getSettleCalls(), 0);
  assert.equal((await res.json()).code, "EMPTY_RESULT");
});

test("CRITICAL fail-closed: upstream SEC error returns HTTP 503 with settleCalls === 0", async () => {
  clearTickerCache();
  const fac = makeMockFacilitator();
  const failingUpstream = async () => new Response("down", { status: 503 });
  const res = await handleWorkerRequest(paid(ORIGIN + "/v1/filings?tickers=AAPL"), BASE_ENV, { facilitatorFetch: fac.fetchImpl, upstreamFetch: failingUpstream });
  assert.equal(res.status, 503);
  assert.equal(fac.getVerifyCalls(), 1);
  assert.equal(fac.getSettleCalls(), 0, "MUST NOT settle when upstream fails");
  assert.equal(res.headers.get("PAYMENT-RESPONSE"), null);
  assert.equal((await res.json()).code, "UPSTREAM_UNAVAILABLE");

  // submissions endpoint failing while ticker list works
  clearTickerCache();
  const fac2 = makeMockFacilitator();
  const partialFail = async (input, init) => {
    const url = String(input);
    if (url.includes("company_tickers.json")) return fetch(input, init);
    return new Response("blocked", { status: 403 });
  };
  const res2 = await handleWorkerRequest(paid(ORIGIN + "/v1/filings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tickers: ["AAPL"] }) }), BASE_ENV, { facilitatorFetch: fac2.fetchImpl, upstreamFetch: partialFail });
  assert.equal(res2.status, 503);
  assert.equal(fac2.getSettleCalls(), 0);
  assert.equal((await res2.json()).code, "UPSTREAM_UNAVAILABLE");

  // network throw
  clearTickerCache();
  const fac3 = makeMockFacilitator();
  const throwing = async () => { throw new TypeError("fetch failed"); };
  const res3 = await handleWorkerRequest(paid(ORIGIN + "/v1/filings?cik=320193"), BASE_ENV, { facilitatorFetch: fac3.fetchImpl, upstreamFetch: throwing });
  assert.equal(res3.status, 503);
  assert.equal(fac3.getSettleCalls(), 0);
});

test("SEC User-Agent header is sent (SEC_USER_AGENT env override respected)", async () => {
  clearTickerCache();
  const seen = [];
  const spy = async (input, init) => {
    seen.push(init?.headers?.["User-Agent"]);
    return fetch(input, init);
  };
  const fac = makeMockFacilitator();
  const res = await handleWorkerRequest(paid(ORIGIN + "/v1/filings?cik=320193&maxItems=2"), { ...BASE_ENV, SEC_USER_AGENT: "Example Research bot contact@example.com" }, { facilitatorFetch: fac.fetchImpl, upstreamFetch: spy });
  assert.equal(res.status, 200);
  assert.ok(seen.length >= 1);
  assert.ok(seen.every((ua) => ua === "Example Research bot contact@example.com"));
});

test("MCP endpoint: initialize & tools/list free; tools/call 402 unpaid, 200 paid live, 503 fail-closed $0 settled on empty", async () => {
  const rpc = (body, headers = {}) => new Request(ORIGIN + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  const initRes = await handleWorkerRequest(rpc({ jsonrpc: "2.0", id: 1, method: "initialize" }), BASE_ENV);
  assert.equal(initRes.status, 200);
  assert.equal((await initRes.json()).result.serverInfo.name, "sec-edgar-company-filings");

  const listRes = await handleWorkerRequest(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }), BASE_ENV);
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.result.tools.length, 1);
  assert.equal(listBody.result.tools[0].name, "get_sec_filings");

  const unpaid = await handleWorkerRequest(rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_sec_filings", arguments: { tickers: ["AAPL"], maxItems: 3 } } }), BASE_ENV);
  assert.equal(unpaid.status, 402);
  assert.ok(unpaid.headers.get("PAYMENT-REQUIRED"));

  const facOk = makeMockFacilitator();
  const paidRes = await handleWorkerRequest(rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_sec_filings", arguments: { tickers: ["MSFT"], maxItems: 3 } } }, { "PAYMENT-SIGNATURE": makeMockPaymentHeader() }), BASE_ENV, { facilitatorFetch: facOk.fetchImpl });
  const paidBody = await paidRes.json();
  assert.equal(paidRes.status, 200, JSON.stringify(paidBody));
  assert.equal(facOk.getSettleCalls(), 1);
  assert.ok(paidRes.headers.get("PAYMENT-RESPONSE"));
  assert.equal(paidBody.jsonrpc, "2.0");
  assert.ok(paidBody.result.structuredContent.items.length > 0);
  assert.ok(paidBody.result.structuredContent.items.every((i) => i.ticker === "MSFT"));
  console.log("LIVE MCP MSFT:", JSON.stringify(paidBody.result.structuredContent.items.map((i) => i.product + " " + i.filing_date)));

  const facEmpty = makeMockFacilitator();
  const emptyRes = await handleWorkerRequest(rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_sec_filings", arguments: { tickers: ["ZZZZZZ"] } } }, { "PAYMENT-SIGNATURE": makeMockPaymentHeader() }), BASE_ENV, { facilitatorFetch: facEmpty.fetchImpl });
  assert.equal(emptyRes.status, 503);
  assert.equal(facEmpty.getSettleCalls(), 0);

  const unknownMethod = await handleWorkerRequest(rpc({ jsonrpc: "2.0", id: 6, method: "nope" }), BASE_ENV);
  assert.equal(unknownMethod.status, 404);
});


// ---- x402-worker-guard upgrade tests ----

test("fail-closed X402_PAY_TO rejects placeholder, zero, burn, and malformed addresses with HTTP 503 and 0 facilitator calls", async () => {
  for (const badPayTo of [
    "",
    "   ",
    "YOUR_WALLET_ADDRESS",
    "0x0000000000000000000000000000000000000000",
    "0x000000000000000000000000000000000000dead",
    "not-an-address",
  ]) {
    const fac = makeMockFacilitator();
    const res = await handleWorkerRequest(
      paid(ORIGIN + "/v1/filings?tickers=AAPL&maxItems=2"),
      { ...BASE_ENV, X402_PAY_TO: badPayTo },
      { facilitatorFetch: fac.fetchImpl }
    );
    assert.equal(res.status, 503, `Expected 503 for X402_PAY_TO=${badPayTo}`);
    assert.equal(fac.getVerifyCalls(), 0);
    assert.equal(fac.getSettleCalls(), 0);
  }
});

test("CDP Facilitator JWT auth signs /verify and /settle with Ed25519 (EdDSA) and P-256 (ES256)", async () => {
  const edKp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const edPrivJwk = await crypto.subtle.exportKey("jwk", edKp.privateKey);
  const edPubJwk = await crypto.subtle.exportKey("jwk", edKp.publicKey);

  const ecKp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const ecPrivJwk = await crypto.subtle.exportKey("jwk", ecKp.privateKey);
  const ecPubJwk = await crypto.subtle.exportKey("jwk", ecKp.publicKey);

  for (const [label, privJwk, pubJwk, expectedAlg] of [
    ["Ed25519", edPrivJwk, edPubJwk, "EdDSA"],
    ["P-256", ecPrivJwk, ecPubJwk, "ES256"],
  ]) {
    const authSeen = { verify: null, settle: null };
    const facilitatorFetch = async (url, init) => {
      const u = String(url);
      const auth = init?.headers?.Authorization ?? init?.headers?.authorization ?? null;
      if (u.endsWith("/verify")) {
        authSeen.verify = auth;
        return new Response(JSON.stringify({ isValid: true, payer: "0x2222222222222222222222222222222222222222" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/settle")) {
        authSeen.settle = auth;
        return new Response(
          JSON.stringify({
            success: true,
            transaction: "0x" + "ef".repeat(32),
            network: "eip155:8453",
            payer: "0x2222222222222222222222222222222222222222",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const res = await handleWorkerRequest(
      paid(ORIGIN + "/v1/filings?tickers=AAPL&maxItems=2"),
      {
        ...BASE_ENV,
        CDP_API_KEY_ID: `test-cdp-key-${label}`,
        CDP_API_KEY_SECRET: JSON.stringify(privJwk),
      },
      { facilitatorFetch }
    );
    assert.equal(res.status, 200);
    assert.ok(authSeen.verify?.startsWith("Bearer "), `${label} /verify missing Bearer JWT`);
    assert.ok(authSeen.settle?.startsWith("Bearer "), `${label} /settle missing Bearer JWT`);

    const vCheck = await verifyCdpJwt(authSeen.verify.slice(7), pubJwk);
    assert.equal(vCheck.ok, true, vCheck.error);
    assert.equal(vCheck.header.alg, expectedAlg);

    const sCheck = await verifyCdpJwt(authSeen.settle.slice(7), pubJwk);
    assert.equal(sCheck.ok, true, sCheck.error);
    assert.equal(sCheck.header.alg, expectedAlg);
  }
});

test("Ed25519 signed receipt is attached and verifiable against /.well-known/x402.json", async () => {
  const kp = await generateReceiptKeyPair();
  const env = { ...BASE_ENV, X402_RECEIPT_PRIVATE_KEY: kp.privateKeyPem };

  const wkRes = await handleWorkerRequest(new Request(ORIGIN + "/.well-known/x402.json"), env);
  assert.equal(wkRes.status, 200);
  const wk = await wkRes.json();
  assert.ok(Array.isArray(wk.signingKeys) && wk.signingKeys.length === 1);

  const fac = makeMockFacilitator();
  const paidRes = await handleWorkerRequest(
    paid(ORIGIN + "/v1/filings?tickers=AAPL&maxItems=2"),
    env,
    { facilitatorFetch: fac.fetchImpl }
  );
  assert.equal(paidRes.status, 200);
  const body = await paidRes.text();
  const receiptHdr = paidRes.headers.get(RECEIPT_HEADER);
  const sigHdr = paidRes.headers.get(RECEIPT_SIG_HEADER);
  assert.ok(receiptHdr);
  assert.ok(sigHdr);

  const check = await verifySignedReceipt(receiptHdr, sigHdr, wk.signingKeys[0], {
    expectedResponseBody: body,
    expectedRoute: "/v1/filings",
    expectedPayTo: BASE_ENV.X402_PAY_TO,
    expectedNetwork: "eip155:8453",
    expectedAmount: "4000",
  });
  assert.equal(check.ok, true, check.error);
});

test("x402-preflight cross-verification scores 100/100 discovery, Grade A badge, and conformant settlement", async (t) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const preflightEntry = path.resolve(here, "../../../../onchain/x402-preflight/src/index.js");
  if (!existsSync(preflightEntry)) {
    t.skip("x402-preflight not found");
    return;
  }
  const preflight = await import(pathToFileURL(preflightEntry).href);
  const kp = await generateReceiptKeyPair();
  const env = { ...BASE_ENV, X402_RECEIPT_PRIVATE_KEY: kp.privateKeyPem };

  const facFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/verify")) {
      return new Response(JSON.stringify({ isValid: true, payer: "0x2222222222222222222222222222222222222222" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/settle")) {
      return new Response(
        JSON.stringify({
          success: true,
          transaction: "0x" + "ef".repeat(32),
          network: "eip155:8453",
          payer: "0x2222222222222222222222222222222222222222",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("not found", { status: 404 });
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    }
    const webReq = new Request(new URL(req.url, origin).toString(), {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
    });
    const webRes = await handleWorkerRequest(webReq, env, { facilitatorFetch: facFetch });
    res.statusCode = webRes.status;
    webRes.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await webRes.arrayBuffer()));
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const audit = await preflight.auditEndpoint(`${origin}/v1/filings?tickers=AAPL&maxItems=2`, { discover: true });
    assert.equal(audit.verdict, "pass", JSON.stringify(audit.checks, null, 2));
    assert.equal(audit.discovery.score, 100, JSON.stringify(audit.discovery.checks, null, 2));

    const badge = preflight.generateTrustBadge(audit);
    assert.equal(badge.json.grade, "A");
    assert.equal(badge.json.score, 100);
    assert.equal(badge.json.status, "verified");

    const paidRes = await fetch(`${origin}/v1/filings?tickers=AAPL&maxItems=2`, {
      headers: { "PAYMENT-SIGNATURE": makeMockPaymentHeader() },
    });
    assert.equal(paidRes.status, 200);
    const paidBody = await paidRes.text();
    const conformance = preflight.checkSettlementConformance({
      status: paidRes.status,
      headers: paidRes.headers,
      body: paidBody,
      expectedNetwork: "eip155:8453",
      expectedPayTo: BASE_ENV.X402_PAY_TO,
      expectJson: true,
    });
    assert.equal(conformance.conformant, true, JSON.stringify(conformance.checks, null, 2));
  } finally {
    await new Promise((r) => server.close(r));
  }
});
