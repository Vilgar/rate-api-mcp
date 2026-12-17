#!/usr/bin/env node
/**
 * Rate-API.com MCP server.
 *
 * Exposes the exchange-rate API as Model Context Protocol tools so Claude (or
 * any MCP client) can fetch FX rates, convert amounts, pull historical data,
 * time series and crypto prices on the user's behalf.
 *
 * Config (env):
 *   RATE_API_KEY        your API key from https://rate-api.com/api-keys  (required for keyed tools)
 *   RATE_API_BASE_URL   override base URL (default https://rate-api.com)
 *   RATE_API_TIMEOUT_MS per-request timeout in ms (default 15000)
 *
 * Run:    RATE_API_KEY=... npx -y @rate-api/mcp
 * Claude: claude mcp add rate-api -e RATE_API_KEY=... -- npx -y @rate-api/mcp
 *
 * Uses the low-level Server API with JSON-Schema tool inputs — no zod, so it
 * stays compatible across SDK versions and ships with a single dependency.
 */
import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const BASE = (process.env.RATE_API_BASE_URL || "https://rate-api.com").replace(/\/+$/, "");
const KEY = (process.env.RATE_API_KEY || "").trim();
// Report the package's own version (package.json ships next to index.js in the npm tarball).
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
const TIMEOUT_MS = parseInt(process.env.RATE_API_TIMEOUT_MS || "15000", 10) || 15000;

/** Call the API. `{key}` in the path is replaced with the API key. Supports GET + POST bodies, with a timeout. */
async function apiCall(path, { query = {}, method = "GET", body = null } = {}) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
  }
  const qs = params.toString();
  const url = `${BASE}${path.replace("{key}", encodeURIComponent(KEY))}${qs ? "?" + qs : ""}`;

  const headers = { Accept: "application/json", "User-Agent": `rate-api-mcp/${VERSION}` };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const init = { method, headers, signal: controller.signal };
  if (body != null) { headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }

  let res, text;
  try {
    res = await fetch(url, init);
    text = await res.text();
  } catch (e) {
    const msg = e.name === "AbortError" ? `Request timed out after ${TIMEOUT_MS}ms` : `Network error: ${e.message}`;
    return { ok: false, status: 0, json: { error: { message: msg } } };
  } finally {
    clearTimeout(timer);
  }
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { ok: res.ok, status: res.status, json };
}

/** Convenience GET wrapper. */
const apiGet = (path, query = {}) => apiCall(path, { query });

/** Tool definitions: name, JSON-Schema input, whether it needs a key, and how to call. */
const TOOLS = [
  {
    name: "get_latest_rates",
    description: "Get the latest exchange rates for a base currency. Returns rates for all currencies (or a filtered subset).",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        base: { type: "string", description: "Base currency ISO code (e.g. USD, EUR). Defaults to USD." },
        symbols: { type: "string", description: "Comma-separated target codes to limit the result (e.g. 'EUR,GBP,JPY')." },
      },
    },
    call: (a) => apiGet("/api/v1/{key}/latest", { base: a.base, symbols: a.symbols }),
  },
  {
    name: "convert_currency",
    description: "Convert an amount from one currency to another at the latest rate. Requires Pro plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Source currency ISO code (e.g. USD)." },
        to: { type: "string", description: "Target currency ISO code (e.g. EUR)." },
        amount: { type: "number", description: "Amount to convert (positive number)." },
      },
      required: ["from", "to", "amount"],
    },
    call: (a) => apiGet("/api/v1/{key}/convert", { from: a.from, to: a.to, amount: a.amount }),
  },
  {
    name: "get_pair_rate",
    description: "Get the exchange rate for a single currency pair, with optional precision. Available on all plans; the converted amount (amount/result) is included on Pro plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Source currency ISO code." },
        to: { type: "string", description: "Target currency ISO code." },
        amount: { type: "number", description: "Amount to convert (default 1)." },
        precision: { type: "integer", description: "Decimal places (2–6, default 4)." },
      },
      required: ["from", "to"],
    },
    call: (a) => apiGet(`/api/v1/{key}/pair/${encodeURIComponent(String(a.from || "").toUpperCase())}/${encodeURIComponent(String(a.to || "").toUpperCase())}`, { amount: a.amount, precision: a.precision }),
  },
  {
    name: "get_historical_rates",
    description: "Get exchange rates for a past date (YYYY-MM-DD). Weekends and holidays have no rates of their own, so those return the nearest earlier business day: `date` is the day the rates are for, and `requested_date` is the day asked about. Requires Pro plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date in YYYY-MM-DD format." },
        base: { type: "string", description: "Base currency ISO code (default USD)." },
        symbols: { type: "string", description: "Comma-separated target codes to filter." },
      },
      required: ["date"],
    },
    call: (a) => apiGet("/api/v1/{key}/historical", { date: a.date, base: a.base, symbols: a.symbols, fallback: "previous" }),
  },
  {
    name: "get_timeseries_rates",
    description: "Get daily exchange rates for every day between two dates (YYYY-MM-DD, range of at most 366 days), keyed by date. Days without published data are omitted. Pass symbols to keep the response small. Requires Business plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "First date in YYYY-MM-DD format." },
        end_date: { type: "string", description: "Last date in YYYY-MM-DD format (not before start_date)." },
        base: { type: "string", description: "Base currency ISO code (default USD)." },
        symbols: { type: "string", description: "Comma-separated target codes to filter (e.g. 'EUR,GBP'). Omit for all currencies." },
      },
      required: ["start_date", "end_date"],
    },
    call: (a) => apiGet("/api/v1/{key}/timeseries", { start_date: a.start_date, end_date: a.end_date, base: a.base, symbols: a.symbols }),
  },
  {
    name: "get_rate_fluctuation",
    description: "Get how exchange rates moved between two dates (YYYY-MM-DD, range of at most 366 days): start rate, end rate, absolute change and percent change per currency. Requires Business plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "Start date in YYYY-MM-DD format." },
        end_date: { type: "string", description: "End date in YYYY-MM-DD format (not before start_date)." },
        base: { type: "string", description: "Base currency ISO code (default USD)." },
        symbols: { type: "string", description: "Comma-separated target codes to filter (e.g. 'EUR,GBP'). Omit for all currencies." },
      },
      required: ["start_date", "end_date"],
    },
    call: (a) => apiGet("/api/v1/{key}/fluctuation", { start_date: a.start_date, end_date: a.end_date, base: a.base, symbols: a.symbols }),
  },
  {
    name: "get_crypto_rates",
    description: "Get cryptocurrency prices in USD (top coins). Requires Pro plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        symbols: { type: "string", description: "Comma-separated crypto symbols (e.g. 'BTC,ETH,SOL'). Omit for all tracked coins." },
      },
    },
    call: (a) => apiGet("/api/v1/{key}/crypto", { symbols: a.symbols }),
  },
  {
    name: "get_stock_prices",
    description: "Get the latest closing prices for tracked equities, in USD. End-of-day and indicative, not exchange-licensed and not for trading. Requires Pro plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        symbols: { type: "string", description: "Comma-separated tickers (e.g. 'AAPL,MSFT,NVDA'). Omit for all tracked companies." },
      },
    },
    call: (a) => apiGet("/api/v1/{key}/stocks", { symbols: a.symbols }),
  },
  {
    name: "get_metal_prices",
    description: "Get precious-metal prices per troy ounce in USD: gold (XAU), silver (XAG), platinum (XPT), palladium (XPD). Requires Pro plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        symbols: { type: "string", description: "Comma-separated metal codes (e.g. 'XAU,XAG'). Omit for all four." },
      },
    },
    call: (a) => apiGet("/api/v1/{key}/metals", { symbols: a.symbols }),
  },
  {
    name: "get_key_status",
    description: "Confirm the API key works and report the API status and version. Use get_usage to see the key's plan.",
    needsKey: true,
    inputSchema: { type: "object", properties: {} },
    call: () => apiGet("/api/v1/{key}/status"),
  },
  {
    name: "list_currencies",
    description: "List all supported currencies (codes and names).",
    needsKey: true,
    inputSchema: { type: "object", properties: {} },
    call: () => apiGet("/api/v1/{key}/currencies"),
  },
  {
    name: "get_usage",
    description: "Get this API key's plan and current-month usage against its quota (used, limit, remaining, reset date).",
    needsKey: true,
    inputSchema: { type: "object", properties: {} },
    call: () => apiGet("/api/v1/{key}/usage"),
  },
  {
    name: "get_quota",
    description: "Get a lean view of the plan quota and remaining requests for this API key.",
    needsKey: true,
    inputSchema: { type: "object", properties: {} },
    call: () => apiGet("/api/v1/{key}/quota"),
  },
  {
    name: "list_rate_alerts",
    description: "List the rate alerts configured on this API key. Requires Business plan or higher.",
    needsKey: true,
    inputSchema: { type: "object", properties: {} },
    call: () => apiGet("/api/v1/{key}/alerts"),
  },
  {
    name: "create_rate_alert",
    description: "Create a rate alert that fires (by email and optional webhook) when a pair crosses a threshold. Requires Business plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Source currency ISO code (e.g. USD)." },
        to: { type: "string", description: "Target currency ISO code (e.g. EUR)." },
        direction: { type: "string", enum: ["above", "below"], description: "Fire when the rate goes above or below the threshold." },
        threshold: { type: "number", description: "Rate threshold (positive number)." },
        notify_url: { type: "string", description: "Optional public https URL to receive a signed webhook when the alert fires." },
      },
      required: ["from", "to", "direction", "threshold"],
    },
    call: (a) => apiCall("/api/v1/{key}/alerts", {
      method: "POST",
      body: { from: a.from, to: a.to, direction: a.direction, threshold: a.threshold, notify_url: a.notify_url },
    }),
  },
  {
    name: "delete_rate_alert",
    description: "Delete a rate alert by its id. Requires Business plan or higher.",
    needsKey: true,
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer", description: "The alert id to delete." } },
      required: ["id"],
    },
    call: (a) => apiCall(`/api/v1/{key}/alerts/${encodeURIComponent(String(a.id))}`, { method: "DELETE" }),
  },
  {
    name: "get_api_status",
    description: "Get Rate-API service status and rate-data freshness (currency count, last update, age). No API key required.",
    needsKey: false,
    inputSchema: { type: "object", properties: {} },
    call: () => apiGet("/api/v1/health"),
  },
];

const TOOL_BY_NAME = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

const server = new Server(
  { name: "rate-api", version: VERSION },
  { capabilities: { tools: {}, resources: {}, prompts: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = TOOL_BY_NAME[request.params.name];
  if (!tool) {
    return { content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }], isError: true };
  }
  if (tool.needsKey && !KEY) {
    return {
      content: [{ type: "text", text: "No API key configured. Set the RATE_API_KEY environment variable (free key at https://rate-api.com/register)." }],
      isError: true,
    };
  }

  const args = request.params.arguments || {};
  const { ok, status, json } = await tool.call(args);
  const isError = !ok || json?.success === false;
  const text = JSON.stringify(json, null, 2);
  return {
    content: [{ type: "text", text: isError ? `Request failed (HTTP ${status}):\n${text}` : text }],
    isError,
  };
});

// ---- Resources: the supported currency list ----
server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    { uri: "rate-api://currencies", name: "Supported currencies", description: "All supported currency codes with name, symbol and decimal places.", mimeType: "application/json" },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri;
  if (uri !== "rate-api://currencies") {
    throw new Error(`Unknown resource: ${uri}`);
  }
  if (!KEY) {
    return { contents: [{ uri, mimeType: "text/plain", text: "Set RATE_API_KEY to read the currency list." }] };
  }
  const { json } = await apiGet("/api/v1/{key}/currencies");
  return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(json?.currencies ?? json, null, 2) }] };
});

// ---- Prompts: common FX workflows ----
const PROMPTS = {
  convert_amount: {
    description: "Convert an amount from one currency to another.",
    arguments: [
      { name: "amount", description: "Amount to convert", required: true },
      { name: "from", description: "Source currency code", required: true },
      { name: "to", description: "Target currency code", required: true },
    ],
    build: (a) => `Convert ${a.amount ?? "<amount>"} ${a.from ?? "<FROM>"} to ${a.to ?? "<TO>"} using the rate-api tools, and show the rate used and the result.`,
  },
  currency_movement: {
    description: "Summarise how a currency pair has moved recently.",
    arguments: [
      { name: "pair", description: "e.g. USD/TRY", required: true },
      { name: "days", description: "Look-back window in days (default 30)", required: false },
    ],
    build: (a) => `Using the rate-api tools, report how ${a.pair ?? "<PAIR>"} has moved over the last ${a.days ?? 30} days (current rate, change, % change) and briefly note the trend. Prefer get_rate_fluctuation; if the plan does not include it, compare get_historical_rates for the start date with get_pair_rate.`,
  },
};

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: Object.entries(PROMPTS).map(([name, p]) => ({ name, description: p.description, arguments: p.arguments })),
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  const p = PROMPTS[request.params.name];
  if (!p) throw new Error(`Unknown prompt: ${request.params.name}`);
  return {
    description: p.description,
    messages: [{ role: "user", content: { type: "text", text: p.build(request.params.arguments || {}) } }],
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr is safe for logs; stdout is the JSON-RPC channel.
  process.stderr.write(`rate-api MCP server v${VERSION} ready (base: ${BASE}, key: ${KEY ? "set" : "MISSING"})\n`);
}

main().catch((e) => {
  process.stderr.write(`Fatal: ${e?.stack || e}\n`);
  process.exit(1);
});
