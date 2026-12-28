// Zero-dependency pure ESM SEC EDGAR core for the Cloudflare Worker (and Node 18+).
// Standard fetch only; no Node-only imports.
//
// Sources (official public SEC JSON, no login, no key):
//   - https://www.sec.gov/files/company_tickers.json   (ticker -> CIK, cached in memory per isolate)
//   - https://data.sec.gov/submissions/CIK##########.json
//
// D-034: public government filing-index metadata only. Insider forms (3, 4, 5, 144) are off
// unless includeInsiderForms is explicitly true, and even then only index rows are returned.
// Company phone numbers, street addresses, and insider names are never copied.
// SEC fair access requires a descriptive User-Agent: SEC_USER_AGENT env var, clean default.

export const SCHEMA_VERSION = "1.0.0";
export const TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
export const SUBMISSIONS_URL = "https://data.sec.gov/submissions/CIK{cik}.json";
export const DEFAULT_SEC_USER_AGENT = "LOUDTZU sec-edgar-company-filings/0.1 (public EDGAR JSON; research prototype)";
export const INSIDER_FORMS = new Set(["3", "3/A", "4", "4/A", "5", "5/A", "144", "144/A"]);
export const DEFAULT_FORMS = ["10-K", "10-Q", "8-K"];
export const DEFAULT_MAX_ITEMS = 20;
export const HARD_CAP = 1000;
export const MAX_COMPANIES = 10;
const MIN_GAP_MS = 150; // SEC fair access: no more than 10 requests per second.
const TICKER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export class EdgarError extends Error {
  constructor(code, message, opts = {}) {
    super(message);
    this.name = "EdgarError";
    this.code = code;
    this.httpStatus = opts.httpStatus ?? (code === "INVALID_QUERY" ? 400 : 503);
    this.sources = opts.sources;
    this.errors = opts.errors;
  }
  toJSON() {
    const out = {
      error: this.message,
      code: this.code,
      schema_version: SCHEMA_VERSION,
      generated_at: new Date().toISOString(),
      settled: false,
    };
    if (this.sources) out.sources = this.sources;
    if (this.errors && this.errors.length) out.errors = this.errors;
    return out;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function padCik(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!digits || digits.length > 10) return null;
  return digits.padStart(10, "0");
}

function filingUrl(cik, accession, primary) {
  const cikN = String(parseInt(cik, 10));
  const acc = accession.replace(/-/g, "");
  const doc = String(primary || "").replace(/^\/+/, "");
  if (doc) return "https://www.sec.gov/Archives/edgar/data/" + cikN + "/" + acc + "/" + doc;
  return "https://www.sec.gov/Archives/edgar/data/" + cikN + "/" + acc + "/" + accession + "-index.html";
}

function indexUrl(cik, accession) {
  const cikN = String(parseInt(cik, 10));
  const acc = accession.replace(/-/g, "");
  return "https://www.sec.gov/Archives/edgar/data/" + cikN + "/" + acc + "/" + accession + "-index.html";
}

// ---------- input parsing / validation ----------

function toList(value) {
  if (value === undefined || value === null || value === "") return [];
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string" || typeof value === "number") {
    return String(value).split(",").map((v) => v.trim()).filter(Boolean);
  }
  throw new EdgarError("INVALID_QUERY", "Expected a string or array, got " + typeof value);
}

function toBool(value) {
  if (value === undefined || value === null || value === "") return false;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  throw new EdgarError("INVALID_QUERY", "includeInsiderForms must be a boolean");
}

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function normalizeInput(raw = {}) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new EdgarError("INVALID_QUERY", "Input must be a JSON object");
  }
  const tickers = toList(raw.tickers ?? raw.ticker).map((t) => t.toUpperCase());
  for (const t of tickers) {
    if (!/^[A-Z0-9.\-]{1,12}$/.test(t)) throw new EdgarError("INVALID_QUERY", "Invalid ticker " + JSON.stringify(t));
  }
  const cikRaw = toList(raw.ciks ?? raw.cik);
  const ciks = [];
  for (const c of cikRaw) {
    const p = padCik(c);
    if (!p) throw new EdgarError("INVALID_QUERY", "Not a CIK: " + JSON.stringify(c));
    ciks.push(p);
  }
  if (tickers.length + ciks.length > MAX_COMPANIES) {
    throw new EdgarError("INVALID_QUERY", "At most " + MAX_COMPANIES + " companies per call");
  }

  let forms;
  if (raw.forms === undefined || raw.forms === null || raw.forms === "") {
    forms = [...DEFAULT_FORMS];
  } else {
    const list = toList(raw.forms).map((f) => f.toUpperCase());
    for (const f of list) {
      if (!/^[A-Z0-9 \-/]{1,20}$/.test(f)) throw new EdgarError("INVALID_QUERY", "Invalid form type " + JSON.stringify(f));
    }
    forms = !list.length || list.includes("ALL") ? null : list; // null = every non-insider form
  }

  const dateFrom = String(raw.dateFrom ?? raw.filedAfter ?? "").trim() || null;
  const dateTo = String(raw.dateTo ?? raw.filedBefore ?? "").trim() || null;
  if (dateFrom && !validDate(dateFrom)) throw new EdgarError("INVALID_QUERY", "dateFrom must be YYYY-MM-DD");
  if (dateTo && !validDate(dateTo)) throw new EdgarError("INVALID_QUERY", "dateTo must be YYYY-MM-DD");
  if (dateFrom && dateTo && dateFrom > dateTo) throw new EdgarError("INVALID_QUERY", "dateFrom must be on or before dateTo");

  let maxItems = DEFAULT_MAX_ITEMS;
  if (raw.maxItems !== undefined && raw.maxItems !== null && raw.maxItems !== "") {
    const n = Number(raw.maxItems);
    if (!Number.isInteger(n) || n < 1 || n > HARD_CAP) {
      throw new EdgarError("INVALID_QUERY", "maxItems must be an integer from 1 to " + HARD_CAP);
    }
    maxItems = n;
  }

  const includeInsiderForms = toBool(raw.includeInsiderForms);

  // Default company when nothing is given, matching the Python Actor default (AAPL).
  if (!tickers.length && !ciks.length) tickers.push("AAPL");

  return { tickers, ciks, forms, dateFrom, dateTo, maxItems, includeInsiderForms };
}

export function inputFromSearchParams(params) {
  const out = {};
  for (const key of ["tickers", "ticker", "ciks", "cik", "forms", "dateFrom", "dateTo", "filedAfter", "filedBefore", "maxItems", "includeInsiderForms"]) {
    const v = params.get(key);
    if (v !== null) out[key] = v;
  }
  return out;
}

// ---------- fetching ----------

let tickerCache = null; // { index, fetched_at, at }

export function clearTickerCache() {
  tickerCache = null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClient(fetchImpl, userAgent) {
  let last = 0;
  return async function getJson(url) {
    const wait = MIN_GAP_MS - (Date.now() - last);
    if (wait > 0) await sleep(wait);
    last = Date.now();
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { "User-Agent": userAgent, Accept: "application/json" },
      });
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err), fetched_at: nowIso() };
    }
    const fetched_at = nowIso();
    if (!res.ok) return { ok: false, status: res.status, error: "HTTP " + res.status, fetched_at };
    try {
      return { ok: true, status: res.status, data: await res.json(), fetched_at };
    } catch {
      return { ok: false, status: res.status, error: "invalid JSON", fetched_at };
    }
  };
}

export function tickerIndex(payload) {
  const out = new Map();
  if (!payload || typeof payload !== "object") return out;
  for (const row of Object.values(payload)) {
    if (!row || typeof row !== "object") continue;
    const ticker = String(row.ticker ?? "").trim().toUpperCase();
    const cik = padCik(row.cik_str);
    if (ticker && cik) out.set(ticker, { cik, title: String(row.title ?? "").trim(), ticker });
  }
  return out;
}

async function loadTickerIndex(getJson, sources) {
  if (tickerCache && Date.now() - tickerCache.at < TICKER_CACHE_TTL_MS) {
    sources.push({ source: "sec_company_tickers", url: TICKERS_URL, fetched_at: tickerCache.fetched_at, status: "cached", item_count: tickerCache.index.size });
    return tickerCache.index;
  }
  const r = await getJson(TICKERS_URL);
  const index = r.ok ? tickerIndex(r.data) : new Map();
  if (!r.ok || index.size === 0) {
    sources.push({ source: "sec_company_tickers", url: TICKERS_URL, fetched_at: r.fetched_at, status: "error", error: r.error ?? "empty ticker list", item_count: 0 });
    throw new EdgarError("UPSTREAM_UNAVAILABLE", "SEC company ticker list was not available", { sources });
  }
  tickerCache = { index, fetched_at: r.fetched_at, at: Date.now() };
  sources.push({ source: "sec_company_tickers", url: TICKERS_URL, fetched_at: r.fetched_at, status: "ok", item_count: index.size });
  return index;
}

// ---------- shaping ----------

function at(arr, i) {
  return Array.isArray(arr) && i < arr.length ? arr[i] : undefined;
}

export function rowsFromSubmissions(payload, q, scrapedAt, tickerHint) {
  if (!payload || typeof payload !== "object") return [];
  const recent = (payload.filings && payload.filings.recent) || {};
  const accessions = Array.isArray(recent.accessionNumber) ? recent.accessionNumber : [];
  const cik = padCik(payload.cik) || "";
  const name = String(payload.name ?? "").trim();
  const tickers = (Array.isArray(payload.tickers) ? payload.tickers : []).map((t) => String(t).toUpperCase()).filter(Boolean);
  const ticker = tickerHint || tickers[0] || null;
  const exchanges = (Array.isArray(payload.exchanges) ? payload.exchanges : []).filter(Boolean).map(String);
  const rows = [];
  for (let i = 0; i < accessions.length; i++) {
    const accession = String(accessions[i] ?? "");
    const form = String(at(recent.form, i) ?? "").trim();
    const formU = form.toUpperCase();
    const insider = INSIDER_FORMS.has(formU);
    if (insider && !q.includeInsiderForms) continue;
    if (q.forms !== null && !q.forms.includes(formU)) continue;
    const filingDate = String(at(recent.filingDate, i) ?? "");
    if (q.dateFrom && filingDate && filingDate < q.dateFrom) continue;
    if (q.dateTo && filingDate && filingDate > q.dateTo) continue;
    if (!cik || !accession) continue;
    const primary = String(at(recent.primaryDocument, i) ?? "");
    const desc = String(at(recent.primaryDocDescription, i) ?? "");
    const reportDate = String(at(recent.reportDate, i) ?? "") || null;
    const accepted = String(at(recent.acceptanceDateTime, i) ?? "") || null;
    const items = String(at(recent.items, i) ?? "") || null;
    const isXbrl = at(recent.isXBRL, i);
    const idx = indexUrl(cik, accession);
    rows.push({
      product: [ticker || name, form].filter(Boolean).join(" "),
      price: null,
      currency: null,
      store: "SEC EDGAR",
      country: "US",
      url: filingUrl(cik, accession, primary),
      timestamp: scrapedAt,
      ticker,
      cik,
      company_name: name || null,
      form: form || null,
      filing_date: filingDate || null,
      report_date: reportDate,
      accession_number: accession,
      primary_document: primary || null,
      index_url: idx,
      exchange: exchanges[0] ?? null,
      sic: String(payload.sic ?? "") || null,
      sic_description: String(payload.sicDescription ?? "") || null,
      acceptance_datetime: accepted,
      primary_doc_description: desc || null,
      items,
      is_xbrl: isXbrl === undefined || isXbrl === null ? null : Boolean(isXbrl),
      insider_form: insider,
      fetched_at: scrapedAt,
      schema_version: SCHEMA_VERSION,
    });
  }
  return rows;
}

/**
 * Fetch and shape SEC EDGAR filing index rows.
 * Throws EdgarError INVALID_QUERY (400), UPSTREAM_UNAVAILABLE (503) or EMPTY_RESULT (503).
 */
export async function getSecFilings(rawInput = {}, opts = {}) {
  const q = normalizeInput(rawInput);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const userAgent = String(opts.userAgent ?? "").trim() || DEFAULT_SEC_USER_AGENT;
  const getJson = makeClient(fetchImpl, userAgent);
  const generatedAt = nowIso();
  const sources = [];
  const errors = [];

  const targets = [];
  const seen = new Set();
  if (q.tickers.length) {
    const index = await loadTickerIndex(getJson, sources);
    for (const t of q.tickers) {
      const hit = index.get(t);
      if (!hit) {
        errors.push("Ticker not in the SEC company list: " + JSON.stringify(t));
        continue;
      }
      if (!seen.has(hit.cik)) {
        seen.add(hit.cik);
        targets.push({ cik: hit.cik, ticker: hit.ticker });
      }
    }
  }
  for (const cik of q.ciks) {
    if (!seen.has(cik)) {
      seen.add(cik);
      targets.push({ cik, ticker: null });
    }
  }

  // Fetch every requested company (at most MAX_COMPANIES), then merge newest-first so a
  // multi-company query (e.g. AAPL,MSFT) returns rows for each company, not just the first.
  const batches = [];
  let upstreamFailures = 0;
  for (const target of targets) {
    const url = SUBMISSIONS_URL.replace("{cik}", target.cik);
    const r = await getJson(url);
    const src = { source: "sec_submissions", cik: target.cik, url, fetched_at: r.fetched_at };
    if (!r.ok || !r.data || typeof r.data !== "object") {
      upstreamFailures++;
      errors.push("No submissions JSON for CIK " + target.cik + (r.error ? " (" + r.error + ")" : "") + ".");
      sources.push({ ...src, status: "error", error: r.error ?? "unexpected payload", item_count: 0 });
      continue;
    }
    const batch = rowsFromSubmissions(r.data, q, generatedAt, target.ticker);
    batches.push(batch);
    sources.push({ ...src, status: "ok", item_count: 0, _batch: batch });
  }
  const merged = batches.flat().sort((a, b) => String(b.filing_date ?? "").localeCompare(String(a.filing_date ?? "")));
  const items = [];
  const seenAcc = new Set();
  for (const row of merged) {
    if (seenAcc.has(row.accession_number)) continue;
    seenAcc.add(row.accession_number);
    items.push(row);
    if (items.length >= q.maxItems) break;
  }
  for (const s of sources) {
    if (s._batch) {
      s.item_count = items.filter((row) => s._batch.includes(row)).length;
      delete s._batch;
    }
  }

  if (items.length === 0) {
    if (targets.length > 0 && upstreamFailures === targets.length) {
      throw new EdgarError("UPSTREAM_UNAVAILABLE", "SEC EDGAR submissions were not available; failing closed with HTTP 503 and $0 settled", { sources, errors });
    }
    throw new EdgarError("EMPTY_RESULT", "SEC EDGAR query returned 0 filings; failing closed with HTTP 503 and $0 settled", { sources, errors });
  }

  return {
    schema_version: SCHEMA_VERSION,
    generated_at: generatedAt,
    query: {
      tickers: q.tickers,
      ciks: q.ciks,
      forms: q.forms ?? ["ALL"],
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      maxItems: q.maxItems,
      includeInsiderForms: q.includeInsiderForms,
    },
    sources,
    count: items.length,
    items,
    errors,
    note: "Public SEC EDGAR filing index metadata. Links only. Check the source filing. No guarantee.",
  };
}
