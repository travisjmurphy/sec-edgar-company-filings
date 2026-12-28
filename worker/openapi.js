// OpenAPI 3.1.0, /.well-known/x402, /.well-known/mcp/server-card.json, and /llms.txt builders
// for the SEC EDGAR Company Filings x402 v2 + MCP Worker. Mirrors gpu-llm-inference-pricing.

import { SCHEMA_VERSION, DEFAULT_FORMS, HARD_CAP, MAX_COMPANIES } from "./edgar.js";

export const SERVICE_NAME = "sec-edgar-company-filings";
export const SERVICE_TITLE = "SEC EDGAR Company Filings - US 10-K, 10-Q, 8-K Index for Agents";
export const SERVICE_VERSION = "0.1.0";
export const SERVICE_DESCRIPTION =
  "Recent SEC EDGAR filing-index records for US public companies by ticker or CIK, from the official public SEC JSON APIs (company_tickers.json and data.sec.gov submissions). One row per filing with form, filing date, report date, accession number and filing links. Insider forms (3, 4, 5, 144) are off by default. Strict schema_version 1.0.0, per-source fetched_at ISO timestamps, fail-closed HTTP 503 with $0 settled on upstream failure or 0 filings.";

export const MCP_TOOL_NAME = "get_sec_filings";

export const FILINGS_INPUT_SCHEMA = {
  type: "object",
  properties: {
    tickers: { type: "array", items: { type: "string" }, description: "US ticker symbols, e.g. [\"AAPL\", \"MSFT\"]. Defaults to [\"AAPL\"] when no ticker or CIK is given." },
    cik: { type: "string", description: "SEC CIK, with or without leading zeros. \"ciks\" (array) is also accepted." },
    forms: { type: "array", items: { type: "string" }, description: "Form types to keep. Default " + JSON.stringify(DEFAULT_FORMS) + ". Use [\"ALL\"] for every non-insider form." },
    dateFrom: { type: "string", description: "Filed on or after, YYYY-MM-DD." },
    dateTo: { type: "string", description: "Filed on or before, YYYY-MM-DD." },
    maxItems: { type: "integer", minimum: 1, maximum: HARD_CAP, description: "Maximum filing rows. Default 20." },
    includeInsiderForms: { type: "boolean", default: false, description: "Off by default. When true, index rows for Forms 3, 4, 5 and 144 are included. Names and transaction details are never returned." },
  },
};

const QUERY_PARAMS = [
  { name: "tickers", in: "query", schema: { type: "string" }, description: "Comma-separated tickers, e.g. AAPL,MSFT" },
  { name: "cik", in: "query", schema: { type: "string" }, description: "Comma-separated CIKs" },
  { name: "forms", in: "query", schema: { type: "string" }, description: "Comma-separated form types (default 10-K,10-Q,8-K) or ALL" },
  { name: "dateFrom", in: "query", schema: { type: "string", format: "date" } },
  { name: "dateTo", in: "query", schema: { type: "string", format: "date" } },
  { name: "maxItems", in: "query", schema: { type: "integer", minimum: 1, maximum: HARD_CAP } },
  { name: "includeInsiderForms", in: "query", schema: { type: "boolean", default: false } },
];

const PAID_RESPONSES = {
  "200": { description: "SEC EDGAR filing rows with PAYMENT-RESPONSE receipt header" },
  "400": { description: "Invalid input (free; nothing settled)" },
  "402": { description: "Payment Required with PAYMENT-REQUIRED header" },
  "503": { description: "Fail-closed: missing X402_PAY_TO, upstream SEC failure, or 0 filings ($0 settled)" },
};

function paidEndpoint(method, path, baseUrl, description) {
  return { method, path, url: baseUrl + path, description, priceUsd: null, amountAtomic: null, network: null, asset: null };
}

export function buildOpenApiSpec(origin, config) {
  const baseUrl = origin.replace(/\/$/, "");
  return {
    openapi: "3.1.0",
    info: { title: SERVICE_TITLE, version: SERVICE_VERSION, description: SERVICE_DESCRIPTION },
    servers: [{ url: baseUrl }],
    "x-x402": {
      version: 2,
      network: config.network,
      asset: config.asset,
      assetSymbol: config.assetSymbol,
      priceUsd: config.priceUsd,
      amountAtomic: config.amount,
      facilitatorUrl: config.facilitatorUrl,
      payTo: config.payTo || null,
      discoveryUrl: baseUrl + "/.well-known/x402",
    },
    paths: {
      "/health": { get: { summary: "Free health check", operationId: "getHealth", responses: { "200": { description: "Service health status" } } } },
      "/": { get: { summary: "Free service discovery document", operationId: "getRoot", responses: { "200": { description: "Endpoints, pricing, and links" } } } },
      "/openapi.json": { get: { summary: "OpenAPI 3.1.0 specification", operationId: "getOpenApi", responses: { "200": { description: "OpenAPI 3.1.0 JSON" } } } },
      "/.well-known/x402": { get: { summary: "x402 v2 discovery document", operationId: "getWellKnownX402", responses: { "200": { description: "Paid endpoints, network, asset, price, and schema_version" } } } },
      "/.well-known/mcp/server-card.json": { get: { summary: "MCP Server Card", operationId: "getMcpServerCard", responses: { "200": { description: "MCP Server Card JSON" } } } },
      "/llms.txt": { get: { summary: "Agent-readable Markdown summary", operationId: "getLlmsTxt", responses: { "200": { description: "text/plain Markdown guide" } } } },
      "/v1/filings": {
        get: {
          summary: "SEC EDGAR company filings by ticker or CIK (x402 v2 paid)",
          operationId: "getFilings",
          parameters: QUERY_PARAMS,
          responses: PAID_RESPONSES,
        },
        post: {
          summary: "SEC EDGAR company filings via JSON body (x402 v2 paid)",
          operationId: "postFilings",
          requestBody: { required: false, content: { "application/json": { schema: FILINGS_INPUT_SCHEMA } } },
          responses: PAID_RESPONSES,
        },
      },
      "/mcp": {
        post: {
          summary: "JSON-RPC 2.0 MCP endpoint (initialize & tools/list free; tools/call x402 v2 paid)",
          operationId: "postMcp",
          responses: {
            "200": { description: "JSON-RPC 2.0 response" },
            "402": { description: "Payment Required for tools/call" },
            "503": { description: "Fail-closed upstream or empty result error ($0 settled)" },
          },
        },
      },
    },
  };
}

export function buildWellKnownX402(origin, config, signingKeys = []) {
  const baseUrl = origin.replace(/\/$/, "");
  const fill = (e) => ({ ...e, priceUsd: config.priceUsd, amountAtomic: config.amount, network: config.network, asset: config.asset });
  return {
    x402Version: 2,
    service: SERVICE_NAME,
    title: SERVICE_TITLE,
    version: SERVICE_VERSION,
    schema_version: SCHEMA_VERSION,
    network: config.network,
    asset: config.asset,
    assetSymbol: config.assetSymbol,
    priceUsd: config.priceUsd,
    amountAtomic: config.amount,
    payTo: config.payTo || null,
    configured: Boolean(config.payTo && /^0x[a-fA-F0-9]{40}$/.test(config.payTo)),
    facilitatorUrl: config.facilitatorUrl,
    failClosedPolicy: "HTTP 503 with $0 settled on upstream SEC failure or 0 filings (never returns empty 200)",
    endpoints: [
      fill(paidEndpoint("GET", "/v1/filings", baseUrl, "SEC EDGAR company filings by ticker or CIK")),
      fill(paidEndpoint("POST", "/v1/filings", baseUrl, "SEC EDGAR company filings by ticker or CIK (JSON body)")),
      fill(paidEndpoint("POST", "/mcp", baseUrl, "MCP JSON-RPC 2.0 tools/call get_sec_filings (initialize and tools/list are free)")),
    ],
    links: {
      openapi: baseUrl + "/openapi.json",
      mcpDiscovery: baseUrl + "/.well-known/mcp.json",
      mcpServerCard: baseUrl + "/.well-known/mcp/server-card.json",
      llmsTxt: baseUrl + "/llms.txt",
    },
    ...(signingKeys.length > 0 ? { signingKeys } : {}),
  };
}

export function buildMcpServerCard(origin, config) {
  const baseUrl = origin.replace(/\/$/, "");
  return {
    schemaVersion: "1.0",
    serverInfo: { name: SERVICE_NAME, title: SERVICE_TITLE, version: SERVICE_VERSION, description: SERVICE_DESCRIPTION },
    protocolVersion: "2024-11-05",
    transport: { type: "streamable-http", endpoint: baseUrl + "/mcp" },
    capabilities: { tools: { listChanged: false } },
    pricing: {
      protocol: "x402",
      version: 2,
      priceUsd: config.priceUsd,
      amountAtomic: config.amount,
      network: config.network,
      asset: config.asset,
      assetSymbol: config.assetSymbol,
      freeMethods: ["initialize", "tools/list"],
      paidMethods: ["tools/call"],
      failClosed: "HTTP 503 with $0 settled on upstream SEC failure or 0 filings",
    },
    tools: [
      { name: MCP_TOOL_NAME, description: "Fetch recent SEC EDGAR filing-index rows for US public companies by ticker or CIK, filtered by form, date range and maxItems." },
    ],
    links: {
      openapi: baseUrl + "/openapi.json",
      x402: baseUrl + "/.well-known/x402",
      llmsTxt: baseUrl + "/llms.txt",
      health: baseUrl + "/health",
    },
  };
}

export function buildLlmsTxt(origin, config) {
  const baseUrl = origin.replace(/\/$/, "");
  return [
    "# " + SERVICE_TITLE,
    "",
    "> " + SERVICE_DESCRIPTION,
    "",
    "## Pricing & Payment (x402 v2)",
    "- Price: $" + config.priceUsd + " USD per paid call (" + config.amount + " atomic " + config.assetSymbol + ")",
    "- Network: " + config.network + " (" + config.networkLabel + ")",
    "- Asset: " + config.asset + " (" + config.assetSymbol + ")",
    "- Facilitator: " + config.facilitatorUrl,
    "- Headers: 402 returns PAYMENT-REQUIRED; retry with PAYMENT-SIGNATURE; 200 returns PAYMENT-RESPONSE receipt.",
    "- Fail-closed guarantee: upstream SEC failure or 0 filings returns HTTP 503 with $0 settled (never empty 200).",
    "- Invalid input returns HTTP 400 for free.",
    "",
    "## Free Discovery Endpoints",
    "- GET " + baseUrl + "/health - service health",
    "- GET " + baseUrl + "/ - service summary",
    "- GET " + baseUrl + "/openapi.json - OpenAPI 3.1.0 specification",
    "- GET " + baseUrl + "/.well-known/x402.json (and /.well-known/x402) - x402 v2 discovery document",
    "- GET " + baseUrl + "/.well-known/mcp.json (and /.well-known/mcp/server-card.json) - MCP Server Card",
    "- GET " + baseUrl + "/llms.txt - this guide",
    "",
    "## Paid Data Endpoints (x402 v2)",
    "- GET / POST " + baseUrl + "/v1/filings - SEC EDGAR company filings",
    "- POST " + baseUrl + "/mcp - JSON-RPC 2.0 MCP (initialize and tools/list are free; tools/call get_sec_filings is paid)",
    "",
    "## Query Parameters",
    "- tickers: comma-separated US tickers (e.g. AAPL,MSFT). Default AAPL when no ticker or CIK is given.",
    "- cik / ciks: SEC CIK numbers, with or without leading zeros",
    "- forms: comma-separated form types (default 10-K,10-Q,8-K) or ALL for every non-insider form",
    "- dateFrom / dateTo: filing date range, YYYY-MM-DD",
    "- maxItems: 1.." + HARD_CAP + " (default 20)",
    "- includeInsiderForms: false by default; true adds index rows for Forms 3, 4, 5, 144 (no names or transaction details)",
    "- At most " + MAX_COMPANIES + " companies per call.",
    "",
    "## Response Schema",
    "- Top-level: schema_version (" + SCHEMA_VERSION + "), generated_at (ISO-8601), query, sources (per-source url, fetched_at, status, item_count), count, items, errors.",
    "- Item fields: product, price, currency, store, country, url, timestamp, ticker, cik, company_name, form, filing_date, report_date, accession_number, primary_document, index_url, fetched_at, schema_version, plus exchange, sic, sic_description, acceptance_datetime, primary_doc_description, items, is_xbrl, insider_form.",
    "",
    "## Data & Privacy",
    "- Source: official public SEC EDGAR JSON (https://www.sec.gov/files/company_tickers.json, https://data.sec.gov/submissions/).",
    "- Filing-index metadata and links only. No personal contact fields.",
    "",
  ].join("\n");
}
