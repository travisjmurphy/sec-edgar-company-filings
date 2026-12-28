// JSON-RPC 2.0 MCP handler for the SEC EDGAR Cloudflare Worker.
// Free methods: initialize, notifications/initialized, ping, tools/list
// Paid method: tools/call (x402 v2 gated). Tool: get_sec_filings.

import { EdgarError, getSecFilings, normalizeInput } from "./edgar.js";
import { FILINGS_INPUT_SCHEMA, MCP_TOOL_NAME, SERVICE_NAME, SERVICE_VERSION } from "./openapi.js";
import { jsonResponse, withX402Payment } from "./x402.js";

export const MCP_TOOLS = [
  {
    name: MCP_TOOL_NAME,
    description: "Fetch recent SEC EDGAR filing-index rows for US public companies by ticker or CIK from official public SEC JSON. Insider forms are off by default.",
    inputSchema: FILINGS_INPUT_SCHEMA,
  },
];

function rpcError(id, code, message, status, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return jsonResponse({ jsonrpc: "2.0", id, error }, status);
}

export async function handleMcpRequest(input) {
  const { request, env, fetchImpl, facilitatorFetchImpl, userAgent } = input;
  let body;
  try {
    body = await request.json();
  } catch {
    return rpcError(null, -32700, "Parse error: invalid JSON", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return rpcError(null, -32600, "Invalid Request", 400);
  }

  const id = body.id ?? null;
  const method = body.method;

  if (method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVICE_NAME, version: SERVICE_VERSION },
      },
    });
  }

  if (method === "notifications/initialized" || method === "ping") {
    return jsonResponse({ jsonrpc: "2.0", id, result: {} });
  }

  if (method === "tools/list") {
    return jsonResponse({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
  }

  if (method === "tools/call") {
    const params = body.params ?? {};
    const toolName = String(params.name ?? "");
    const toolArgs = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};

    // Free validation before the payment gate: invalid input is a free 400.
    if (toolName !== MCP_TOOL_NAME) {
      return rpcError(id, -32602, "Unknown MCP tool " + JSON.stringify(toolName), 400);
    }
    try {
      normalizeInput(toolArgs);
    } catch (err) {
      if (err instanceof EdgarError) return rpcError(id, -32602, err.message, 400, err.toJSON());
      throw err;
    }

    return withX402Payment({
      request,
      env,
      resource: { url: request.url, description: "MCP tools/call: " + toolName, mimeType: "application/json" },
      fetchImpl: facilitatorFetchImpl ?? fetch,
      executeResource: async () => {
        try {
          const data = await getSecFilings(toolArgs, { fetchImpl, userAgent });
          return {
            response: jsonResponse({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(data) }],
                structuredContent: data,
              },
            }),
          };
        } catch (err) {
          if (err instanceof EdgarError) {
            return {
              skipSettle: true,
              response: rpcError(id, err.httpStatus === 400 ? -32602 : -32000, err.message, err.httpStatus, err.toJSON()),
            };
          }
          return {
            skipSettle: true,
            response: rpcError(id, -32000, err instanceof Error ? err.message : String(err), 503),
          };
        }
      },
    });
  }

  return rpcError(id, -32601, "Method not found: " + String(method), 404);
}
