// SEC EDGAR Company Filings: Cloudflare Worker with x402 v2 + /openapi.json + /.well-known/x402 + /mcp + discovery.
// Mirrors the gpu-llm-inference-pricing Worker pattern.
// Fail-closed HTTP 503 with $0 settled on upstream SEC failure, 0 filings, or missing/invalid X402_PAY_TO.
// Invalid input returns a free HTTP 400 before the payment gate.

import {
  EdgarError,
  SCHEMA_VERSION,
  getSecFilings,
  inputFromSearchParams,
  normalizeInput,
} from "./edgar.js";
import { handleMcpRequest } from "./mcp.js";
import {
  SERVICE_DESCRIPTION,
  SERVICE_NAME,
  SERVICE_TITLE,
  SERVICE_VERSION,
  buildLlmsTxt,
  buildMcpServerCard,
  buildOpenApiSpec,
  buildWellKnownX402,
} from "./openapi.js";
import { CORS_HEADERS, jsonResponse, resolveReceiptSigningKeys, resolveX402Config, withX402Payment } from "./x402.js";

function userAgentFrom(env) {
  return env && typeof env.SEC_USER_AGENT === "string" ? env.SEC_USER_AGENT : undefined;
}

export async function handleWorkerRequest(request, env = {}, runtimeOpts = {}) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  const path = url.pathname;
  const origin = url.origin;
  let config;
  try {
    config = resolveX402Config(env);
  } catch (err) {
    config = null;
    if (path === "/v1/filings" || path === "/mcp") {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err), code: "CONFIG_ERROR", settled: false }, 503);
    }
  }
  if (!config) {
    // Discovery still answers with safe defaults when price/network config is invalid.
    config = resolveX402Config({ X402_PAY_TO: env.X402_PAY_TO });
  }

  if (request.method === "GET" && path === "/health") {
    return jsonResponse({
      status: "ok",
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      schema_version: SCHEMA_VERSION,
      x402_configured: config.payToCheck.ok,
      network: config.network,
      timestamp: new Date().toISOString(),
    });
  }

  if (request.method === "GET" && path === "/") {
    return jsonResponse({
      service: SERVICE_NAME,
      title: SERVICE_TITLE,
      version: SERVICE_VERSION,
      schema_version: SCHEMA_VERSION,
      description: SERVICE_DESCRIPTION,
      pricing: {
        protocol: "x402",
        version: 2,
        priceUsd: config.priceUsd,
        amountAtomic: config.amount,
        network: config.network,
        asset: config.asset,
        assetSymbol: config.assetSymbol,
        facilitatorUrl: config.facilitatorUrl,
      },
      endpoints: {
        health: "/health",
        openapi: "/openapi.json",
        x402Discovery: "/.well-known/x402",
        mcpServerCard: "/.well-known/mcp/server-card.json",
        llmsTxt: "/llms.txt",
        filings: "/v1/filings",
        mcp: "/mcp",
      },
    });
  }

  if (request.method === "GET" && path === "/openapi.json") return jsonResponse(buildOpenApiSpec(origin, config));
  if (request.method === "GET" && (path === "/.well-known/x402.json" || path === "/.well-known/x402")) {
    const signingKeys = await resolveReceiptSigningKeys(env);
    return jsonResponse(buildWellKnownX402(origin, config, signingKeys));
  }
  if (request.method === "GET" && (path === "/.well-known/mcp.json" || path === "/.well-known/mcp/server-card.json")) return jsonResponse(buildMcpServerCard(origin, config));
  if (request.method === "GET" && path === "/llms.txt") {
    return new Response(buildLlmsTxt(origin, config), {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300", ...CORS_HEADERS },
    });
  }

  const userAgent = userAgentFrom(env);

  if (request.method === "POST" && path === "/mcp") {
    return handleMcpRequest({
      request,
      env,
      fetchImpl: runtimeOpts.upstreamFetch,
      facilitatorFetchImpl: runtimeOpts.facilitatorFetch,
      userAgent,
    });
  }

  if ((request.method === "GET" || request.method === "POST") && path === "/v1/filings") {
    let raw = inputFromSearchParams(url.searchParams);
    if (request.method === "POST") {
      const text = await request.text();
      if (text.trim()) {
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          return jsonResponse({ error: "Invalid JSON body", code: "INVALID_QUERY", settled: false }, 400);
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return jsonResponse({ error: "JSON body must be an object", code: "INVALID_QUERY", settled: false }, 400);
        }
        raw = { ...raw, ...body };
      }
    }

    // Free validation before the payment gate.
    try {
      normalizeInput(raw);
    } catch (err) {
      if (err instanceof EdgarError) return jsonResponse(err.toJSON(), err.httpStatus);
      throw err;
    }

    return withX402Payment({
      request,
      env,
      resource: { url: request.url, description: "SEC EDGAR company filings", mimeType: "application/json" },
      fetchImpl: runtimeOpts.facilitatorFetch ?? fetch,
      executeResource: async () => {
        try {
          const data = await getSecFilings(raw, { fetchImpl: runtimeOpts.upstreamFetch, userAgent });
          if (!data || !Array.isArray(data.items) || data.items.length === 0) {
            // Belt and braces: never return or settle an empty 200.
            return { skipSettle: true, response: jsonResponse({ error: "0 filings", code: "EMPTY_RESULT", settled: false }, 503) };
          }
          return { response: jsonResponse(data, 200) };
        } catch (err) {
          if (err instanceof EdgarError) {
            return { skipSettle: true, response: jsonResponse(err.toJSON(), err.httpStatus) };
          }
          return {
            skipSettle: true,
            response: jsonResponse(
              { error: err instanceof Error ? err.message : String(err), code: "UPSTREAM_UNAVAILABLE", schema_version: SCHEMA_VERSION, generated_at: new Date().toISOString(), settled: false },
              503
            ),
          };
        }
      },
    });
  }

  return jsonResponse({ error: "Not found", path }, 404);
}

export default {
  fetch(request, env) {
    return handleWorkerRequest(request, env);
  },
};
