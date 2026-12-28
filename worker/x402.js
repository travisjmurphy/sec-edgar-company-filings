// Zero-dependency x402 v2 HTTP transport backed by x402-worker-guard (pure Web Crypto).
// Features:
//   - Fail-closed X402_PAY_TO validation (HTTP 503, $0 settled)
//   - Pure Web-Crypto CDP Facilitator JWT auth (Ed25519 EdDSA + P-256 ES256)
//   - Post-fetch settlement (/verify upfront -> handler -> /settle ONLY on 2xx valid non-empty JSON)
//   - Verifiable Ed25519 signed receipts (X-X402-Receipt + X-X402-Receipt-Sig)
//   - 100/100 x402-preflight CORS exposure

import {
  createCdpAuthHeaders,
  DEFAULT_ALLOW_HEADERS,
  DEFAULT_ALLOW_METHODS,
  DEFAULT_EXPOSE_HEADERS,
  decodeJsonBase64,
  encodeJsonBase64,
  exportPublicKeyDescriptor,
  RECEIPT_HEADER,
  RECEIPT_SIG_HEADER,
  sha256Hex,
  signReceipt,
  validatePayTo,
} from "./guard/index.js";

export const DEFAULT_FACILITATOR_URL = "https://api.cdp.coinbase.com/platform/v2/x402";
export const DEFAULT_PRICE_USD = "0.004";

export const NETWORK_CONFIG = {
  "eip155:8453": {
    caip2: "eip155:8453",
    alias: "base",
    label: "Base Mainnet",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    assetSymbol: "USDC",
    decimals: 6,
    extra: { name: "USD Coin", version: "2" },
    defaultFacilitator: DEFAULT_FACILITATOR_URL,
  },
  "eip155:84532": {
    caip2: "eip155:84532",
    alias: "base-sepolia",
    label: "Base Sepolia",
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    assetSymbol: "USDC",
    decimals: 6,
    extra: { name: "USDC", version: "2" },
    defaultFacilitator: DEFAULT_FACILITATOR_URL,
  },
};

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": DEFAULT_ALLOW_METHODS,
  "Access-Control-Allow-Headers": DEFAULT_ALLOW_HEADERS,
  "Access-Control-Expose-Headers": DEFAULT_EXPOSE_HEADERS,
};

export function encodeBase64Json(obj) {
  return encodeJsonBase64(obj);
}

export function decodeBase64Json(b64) {
  return decodeJsonBase64(b64);
}

export function usdToUsdcAtomic(priceUsd) {
  const num = Number(priceUsd);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid X402_PRICE_USD: ${priceUsd}`);
  }
  return String(Math.round(num * 1_000_000));
}

export function resolveX402Config(env = {}) {
  const rawNet = String(env.X402_NETWORK ?? "eip155:8453").trim().toLowerCase();
  const netDef =
    NETWORK_CONFIG[rawNet] ??
    Object.values(NETWORK_CONFIG).find((n) => n.alias === rawNet) ??
    NETWORK_CONFIG["eip155:8453"];

  const priceUsd = String(env.X402_PRICE_USD ?? DEFAULT_PRICE_USD);
  const amount = usdToUsdcAtomic(priceUsd);
  const rawPayTo = env.X402_PAY_TO !== undefined && env.X402_PAY_TO !== null ? String(env.X402_PAY_TO) : "";
  const payToCheck = validatePayTo(rawPayTo, { network: netDef.caip2 });
  const facilitatorUrl = String(env.X402_FACILITATOR_URL ?? netDef.defaultFacilitator).replace(/\/+$/, "");

  return {
    network: netDef.caip2,
    networkLabel: netDef.label,
    asset: netDef.asset,
    assetSymbol: netDef.assetSymbol,
    extra: netDef.extra,
    priceUsd,
    amount,
    payTo: payToCheck.ok ? payToCheck.payTo : "",
    payToCheck,
    facilitatorUrl,
    maxTimeoutSeconds: Number(env.X402_MAX_TIMEOUT_SECONDS ?? 300),
  };
}

export async function resolveReceiptSigningKeys(env = {}) {
  const key = env?.X402_RECEIPT_PRIVATE_KEY;
  if (!key) return [];
  try {
    const desc = await exportPublicKeyDescriptor(key);
    return desc ? [desc] : [];
  } catch {
    return [];
  }
}

export function buildPaymentRequirements(config) {
  return {
    scheme: "exact",
    network: config.network,
    amount: config.amount,
    asset: config.asset,
    payTo: config.payTo,
    maxTimeoutSeconds: config.maxTimeoutSeconds,
    extra: config.extra,
  };
}

export function buildPaymentRequired(input) {
  const payload = {
    x402Version: 2,
    resource: {
      url: input.url,
      description: input.description,
      mimeType: input.mimeType ?? "application/json",
    },
    accepts: [buildPaymentRequirements(input.config)],
  };
  if (input.error) payload.error = input.error;
  return payload;
}

export function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export function create402Response(paymentRequired) {
  return jsonResponse(paymentRequired, 402, {
    "PAYMENT-REQUIRED": encodeBase64Json(paymentRequired),
  });
}

function isUsableJsonResponse(status, contentType, bodyText) {
  if (typeof status !== "number" || status < 200 || status >= 300) {
    return { ok: false, reason: `Handler returned HTTP ${status}` };
  }
  const trimmed = bodyText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    return { ok: false, reason: "Handler returned an empty body" };
  }
  const ct = String(contentType || "").toLowerCase();
  if (/text\/html|application\/xhtml/.test(ct) || /^\s*(<!doctype\s+html|<html[\s>])/i.test(trimmed)) {
    return { ok: false, reason: "Handler returned HTML instead of JSON" };
  }
  try {
    JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: "Handler returned invalid JSON" };
  }
  return { ok: true };
}

async function buildFacilitatorHeaders(env, targetUrl) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (env?.CDP_API_KEY_ID && env?.CDP_API_KEY_SECRET) {
    const authHeaders = await createCdpAuthHeaders({
      keyId: env.CDP_API_KEY_ID,
      keySecret: env.CDP_API_KEY_SECRET,
      method: "POST",
      url: targetUrl,
    });
    Object.assign(headers, authHeaders);
  }
  return headers;
}

function randomNonceHex() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Wraps a protected resource handler with x402 v2 payment verification,
 * fail-closed X402_PAY_TO guard, CDP JWT facilitator auth, post-fetch settlement,
 * and optional Ed25519 signed receipts.
 */
export async function withX402Payment(input) {
  const { request, resource, env, executeResource, fetchImpl = globalThis.fetch, requestBodyBytes } = input;
  const config = resolveX402Config(env);

  // Fail-closed: never issue 402 or call facilitator without a valid X402_PAY_TO
  if (!config.payToCheck.ok) {
    return jsonResponse(
      {
        error: "payment_configuration_unavailable",
        code: "PAY_TO_UNSET",
        reason: config.payToCheck.reason,
        payToCode: config.payToCheck.code,
        settled: false,
      },
      503
    );
  }

  const paymentHeader = request.headers.get("PAYMENT-SIGNATURE") ?? request.headers.get("X-PAYMENT");
  if (!paymentHeader) {
    return create402Response(
      buildPaymentRequired({
        url: resource.url,
        description: resource.description,
        mimeType: resource.mimeType,
        config,
      })
    );
  }

  let paymentPayload;
  try {
    const decoded = decodeBase64Json(paymentHeader);
    if (!decoded || typeof decoded !== "object") {
      throw new Error("Payment payload must be a JSON object");
    }
    paymentPayload = decoded;
  } catch (err) {
    return create402Response(
      buildPaymentRequired({
        url: resource.url,
        description: resource.description,
        mimeType: resource.mimeType,
        config,
        error: "Malformed PAYMENT-SIGNATURE header: " + (err instanceof Error ? err.message : String(err)),
      })
    );
  }

  let reqBytes;
  if (requestBodyBytes !== undefined) {
    reqBytes = typeof requestBodyBytes === "string" ? new TextEncoder().encode(requestBodyBytes) : requestBodyBytes;
  } else if (request.method !== "GET" && request.method !== "HEAD" && !request.bodyUsed) {
    try {
      reqBytes = new Uint8Array(await request.clone().arrayBuffer());
    } catch {
      reqBytes = new Uint8Array(0);
    }
  } else {
    reqBytes = new Uint8Array(0);
  }

  const paymentRequirements = buildPaymentRequirements(config);

  // Step 1: Verify payment with facilitator (with CDP JWT auth when configured)
  let verifyData = null;
  const verifyUrl = config.facilitatorUrl + "/verify";
  try {
    const verifyHeaders = await buildFacilitatorHeaders(env, verifyUrl);
    const verifyRes = await fetchImpl(verifyUrl, {
      method: "POST",
      headers: verifyHeaders,
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }),
    });
    verifyData = await verifyRes.json().catch(() => null);
    if (!verifyRes.ok || !verifyData?.isValid) {
      return create402Response(
        buildPaymentRequired({
          url: resource.url,
          description: resource.description,
          mimeType: resource.mimeType,
          config,
          error: verifyData?.invalidReason ?? verifyData?.error ?? "Payment verification failed",
        })
      );
    }
  } catch (err) {
    return jsonResponse(
      { error: "Facilitator verification error: " + (err instanceof Error ? err.message : String(err)), settled: false },
      503
    );
  }

  // Step 2: Execute protected resource BEFORE settling
  let resourceOutcome;
  try {
    resourceOutcome = await executeResource();
  } catch (err) {
    return jsonResponse(
      { error: "Upstream handler failed: " + (err instanceof Error ? err.message : String(err)), settled: false },
      503
    );
  }

  if (resourceOutcome.skipSettle) {
    return resourceOutcome.response;
  }

  const responseBytes = new Uint8Array(await resourceOutcome.response.arrayBuffer());
  const responseText = new TextDecoder().decode(responseBytes);
  const usability = isUsableJsonResponse(
    resourceOutcome.response.status,
    resourceOutcome.response.headers.get("content-type"),
    responseText
  );
  if (!usability.ok) {
    return jsonResponse(
      { error: "upstream_unusable_response", reason: usability.reason, settled: false },
      503
    );
  }

  // Step 3: Settle payment with facilitator (with CDP JWT auth when configured)
  let settleData = null;
  const settleUrl = config.facilitatorUrl + "/settle";
  try {
    const settleHeaders = await buildFacilitatorHeaders(env, settleUrl);
    const settleRes = await fetchImpl(settleUrl, {
      method: "POST",
      headers: settleHeaders,
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }),
    });
    settleData = await settleRes.json().catch(() => null);
    if (!settleRes.ok || !settleData?.success) {
      return create402Response(
        buildPaymentRequired({
          url: resource.url,
          description: resource.description,
          mimeType: resource.mimeType,
          config,
          error: settleData?.errorReason ?? settleData?.error ?? "Payment settlement failed",
        })
      );
    }
  } catch (err) {
    return jsonResponse(
      { error: "Facilitator settlement error: " + (err instanceof Error ? err.message : String(err)), settled: false },
      503
    );
  }

  // Step 4: Attach canonical x402 v2 PAYMENT-RESPONSE + optional Ed25519 signed receipt
  const settlement = {
    success: true,
    transaction: settleData.transaction ?? settleData.txHash ?? "",
    network: settleData.network ?? config.network,
    payer: settleData.payer ?? verifyData.payer ?? paymentPayload?.payload?.authorization?.from ?? "",
    payTo: config.payTo,
  };

  const headers = new Headers(resourceOutcome.response.headers);
  headers.set("PAYMENT-RESPONSE", encodeBase64Json(settlement));
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }

  const signingKey = env?.X402_RECEIPT_PRIVATE_KEY;
  if (signingKey) {
    const urlObj = new URL(request.url);
    const signingDesc = await exportPublicKeyDescriptor(signingKey).catch(() => null);
    const signed = await signReceipt(
      {
        route: urlObj.pathname,
        method: request.method,
        requestHash: await sha256Hex(reqBytes),
        responseHash: await sha256Hex(responseBytes),
        timestamp: new Date().toISOString(),
        amount: config.amount,
        network: config.network,
        payTo: config.payTo,
        payer: settlement.payer || undefined,
        txOrNonce: settlement.transaction || randomNonceHex(),
      },
      signingKey,
      { kid: signingDesc?.kid }
    );
    headers.set(RECEIPT_HEADER, signed.receiptHeader);
    headers.set(RECEIPT_SIG_HEADER, signed.signatureHeader);
  }

  return new Response(responseBytes, {
    status: resourceOutcome.response.status,
    headers,
  });
}
