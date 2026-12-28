"""SEC EDGAR company filings from the official public JSON APIs.

Sources (no login, no key):
- https://www.sec.gov/files/company_tickers.json
- https://data.sec.gov/submissions/CIK##########.json

Only filing-index metadata is exported. Insider forms (3, 4, 5, 144) are skipped
unless the caller opts in, and even then no insider name, address, or transaction
detail is parsed. Company phone numbers and street addresses are never copied.
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

TICKERS_URL = "https://www.sec.gov/files/company_tickers.json"
SUBMISSIONS_URL = "https://data.sec.gov/submissions/CIK{cik}.json"
USER_AGENT = "LOUDTZU sec-edgar-company-filings/0.1 (public EDGAR JSON; research prototype)"
MIN_GAP_S = 0.25  # SEC fair access asks for no more than 10 requests per second.

INSIDER_FORMS = {"3", "3/A", "4", "4/A", "5", "5/A", "144", "144/A"}
DEFAULT_FORMS = ["10-K", "10-Q", "8-K", "DEF 14A", "20-F", "6-K", "S-1", "S-3"]
HARD_CAP = 1000

CORE_FIELDS = ("product", "price", "currency", "store", "country", "url", "timestamp")


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def pad_cik(value) -> str | None:
    digits = "".join(ch for ch in str(value or "") if ch.isdigit())
    if not digits or len(digits) > 10:
        return None
    return digits.zfill(10)


class Client:
    def __init__(self, min_gap: float = MIN_GAP_S, opener=None):
        self.min_gap = min_gap
        self._last = 0.0
        self.opener = opener
        self.notes: list[tuple[str, str]] = []
        self.requests = 0

    def get_json(self, url: str):
        wait = self.min_gap - (time.monotonic() - self._last)
        if wait > 0:
            time.sleep(wait)
        self._last = time.monotonic()
        self.requests += 1
        if self.opener is not None:
            return self.opener(url)
        req = urllib.request.Request(
            url,
            headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                if resp.status != 200:
                    self.notes.append((url, f"HTTP {resp.status}"))
                    return None
        except urllib.error.HTTPError as e:
            self.notes.append((url, f"HTTP {e.code}"))
            return None
        except Exception as e:
            self.notes.append((url, type(e).__name__))
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            self.notes.append((url, "invalid JSON"))
            return None


def ticker_index(payload) -> dict[str, dict]:
    out = {}
    if not isinstance(payload, dict):
        return out
    for row in payload.values():
        if not isinstance(row, dict):
            continue
        ticker = str(row.get("ticker") or "").strip().upper()
        cik = pad_cik(row.get("cik_str"))
        if ticker and cik:
            out[ticker] = {"cik": cik, "title": str(row.get("title") or "").strip(), "ticker": ticker}
    return out


def filing_url(cik: str, accession: str, primary: str) -> str:
    cik_n = str(int(cik))
    acc = accession.replace("-", "")
    doc = (primary or "").lstrip("/")
    if doc:
        return f"https://www.sec.gov/Archives/edgar/data/{cik_n}/{acc}/{doc}"
    return f"https://www.sec.gov/Archives/edgar/data/{cik_n}/{acc}/{accession}-index.html"


def index_url(cik: str, accession: str) -> str:
    cik_n = str(int(cik))
    acc = accession.replace("-", "")
    return f"https://www.sec.gov/Archives/edgar/data/{cik_n}/{acc}/{accession}-index.html"


def _norm_forms(forms) -> list[str] | None:
    if forms is None:
        return list(DEFAULT_FORMS)
    if isinstance(forms, str):
        forms = [p.strip() for p in forms.split(",") if p.strip()]
    cleaned = [str(f).strip().upper() for f in forms if str(f).strip()]
    if not cleaned or cleaned == ["ALL"] or "ALL" in cleaned:
        return None  # all non-insider forms, unless insider opt-in handled by caller
    return cleaned


def rows_from_submissions(
    payload: dict,
    *,
    forms,
    include_insider: bool,
    filed_after: str | None,
    filed_before: str | None,
    limit: int,
    scraped_at: str,
    ticker_hint: str | None = None,
) -> list[dict]:
    if not isinstance(payload, dict):
        return []
    recent = ((payload.get("filings") or {}).get("recent")) or {}
    accessions = recent.get("accessionNumber") or []
    cik = pad_cik(payload.get("cik")) or ""
    name = str(payload.get("name") or "").strip()
    tickers = [str(t).upper() for t in (payload.get("tickers") or []) if t]
    ticker = (ticker_hint or (tickers[0] if tickers else "")) or None
    exchanges = [str(x) for x in (payload.get("exchanges") or []) if x]
    wanted = _norm_forms(forms)
    rows = []
    for i, accession in enumerate(accessions):
        form = str((recent.get("form") or [""])[i] if i < len(recent.get("form") or []) else "").strip()
        form_u = form.upper()
        insider = form_u in INSIDER_FORMS
        if insider and not include_insider:
            continue
        if wanted is not None and form_u not in wanted:
            continue
        filing_date = str((recent.get("filingDate") or [""])[i] if i < len(recent.get("filingDate") or []) else "")
        if filed_after and filing_date and filing_date < filed_after:
            continue
        if filed_before and filing_date and filing_date > filed_before:
            continue
        primary = str((recent.get("primaryDocument") or [""])[i] if i < len(recent.get("primaryDocument") or []) else "")
        desc = str((recent.get("primaryDocDescription") or [""])[i] if i < len(recent.get("primaryDocDescription") or []) else "")
        report_date = str((recent.get("reportDate") or [""])[i] if i < len(recent.get("reportDate") or []) else "") or None
        accepted = str((recent.get("acceptanceDateTime") or [""])[i] if i < len(recent.get("acceptanceDateTime") or []) else "") or None
        items = str((recent.get("items") or [""])[i] if i < len(recent.get("items") or []) else "") or None
        is_xbrl = (recent.get("isXBRL") or [None])[i] if i < len(recent.get("isXBRL") or []) else None
        url = filing_url(cik, accession, primary) if cik and accession else None
        if not url:
            continue
        label = " ".join(p for p in [ticker or name, form] if p)
        rows.append({
            "product": label,
            "price": None,
            "currency": None,
            "store": "SEC EDGAR",
            "country": "US",
            "url": url,
            "timestamp": scraped_at,
            "companyName": name or None,
            "ticker": ticker,
            "cik": cik or None,
            "exchange": exchanges[0] if exchanges else None,
            "sic": str(payload.get("sic") or "") or None,
            "sicDescription": str(payload.get("sicDescription") or "") or None,
            "form": form or None,
            "filingDate": filing_date or None,
            "reportDate": report_date,
            "acceptanceDateTime": accepted,
            "accessionNumber": accession,
            "primaryDocument": primary or None,
            "primaryDocDescription": desc or None,
            "items": items,
            "isXBRL": bool(is_xbrl) if is_xbrl is not None else None,
            "filingIndexUrl": index_url(cik, accession) if cik and accession else None,
            "insiderForm": insider,
        })
        if len(rows) >= limit:
            break
    return rows


def resolve_targets(inp: dict, index: dict[str, dict]) -> tuple[list[dict], list[str]]:
    targets = []
    errors = []
    seen = set()
    tickers = inp.get("tickers") or []
    if isinstance(tickers, str):
        tickers = [t.strip() for t in tickers.split(",") if t.strip()]
    for t in tickers:
        key = str(t).strip().upper()
        hit = index.get(key)
        if not hit:
            errors.append(f"Ticker not in the SEC company list: {t!r}")
            continue
        if hit["cik"] not in seen:
            seen.add(hit["cik"])
            targets.append({"cik": hit["cik"], "ticker": hit["ticker"]})
    ciks = inp.get("ciks") or []
    if isinstance(ciks, str):
        ciks = [c.strip() for c in ciks.split(",") if c.strip()]
    for c in ciks:
        cik = pad_cik(c)
        if not cik:
            errors.append(f"Not a CIK: {c!r}")
            continue
        if cik not in seen:
            seen.add(cik)
            targets.append({"cik": cik, "ticker": None})
    return targets, errors


def collect(inp: dict, client: Client | None = None) -> dict:
    """Fetch and shape filings. Does not save or charge."""
    client = client or Client()
    scraped_at = now_iso()
    try:
        max_items = int(inp.get("maxItems") if inp.get("maxItems") is not None else 20)
    except (TypeError, ValueError):
        max_items = 20
    max_items = max(1, min(max_items, HARD_CAP))
    include_insider = bool(inp.get("includeInsiderForms"))
    forms = inp.get("forms")
    filed_after = (str(inp.get("filedAfter") or "").strip() or None)
    filed_before = (str(inp.get("filedBefore") or "").strip() or None)

    tickers = inp.get("tickers")
    ciks = inp.get("ciks")
    if not tickers and not ciks:
        tickers = ["AAPL"]
        inp = {**inp, "tickers": tickers}

    index = {}
    need_tickers = bool(inp.get("tickers"))
    if need_tickers:
        payload = client.get_json(TICKERS_URL)
        index = ticker_index(payload)
        if not index:
            return {"items": [], "errors": ["SEC company ticker list was not available."], "requests": client.requests, "notes": client.notes}

    targets, errors = resolve_targets({**inp, "tickers": tickers or inp.get("tickers")}, index)
    items = []
    seen_acc = set()
    for target in targets:
        if len(items) >= max_items:
            break
        url = SUBMISSIONS_URL.format(cik=target["cik"])
        payload = client.get_json(url)
        if not isinstance(payload, dict):
            errors.append(f"No submissions JSON for CIK {target['cik']}.")
            continue
        batch = rows_from_submissions(
            payload,
            forms=forms,
            include_insider=include_insider,
            filed_after=filed_after,
            filed_before=filed_before,
            limit=max_items - len(items),
            scraped_at=scraped_at,
            ticker_hint=target.get("ticker"),
        )
        for row in batch:
            key = row["accessionNumber"]
            if key in seen_acc:
                continue
            seen_acc.add(key)
            items.append(row)
            if len(items) >= max_items:
                break
    return {"items": items, "errors": errors, "requests": client.requests, "notes": client.notes, "scrapedAt": scraped_at}
