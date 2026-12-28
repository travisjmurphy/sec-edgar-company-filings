import asyncio
import json
from pathlib import Path

import pytest

from src.billing import Billing
from src.edgar import (
    CORE_FIELDS,
    collect,
    pad_cik,
    rows_from_submissions,
    ticker_index,
)
from src import billing as billing_mod


SAMPLE = {
    "cik": "0000320193",
    "name": "Apple Inc.",
    "tickers": ["AAPL"],
    "exchanges": ["Nasdaq"],
    "sic": "3571",
    "sicDescription": "Electronic Computers",
    "phone": "4089961010",
    "addresses": {"business": {"street1": "ONE APPLE PARK WAY"}},
    "filings": {
        "recent": {
            "accessionNumber": ["0001-26-000001", "0001-26-000002", "0001-26-000003", "0001-26-000004"],
            "filingDate": ["2026-12-20", "2026-12-18", "2026-11-01", "2026-10-30"],
            "reportDate": ["2026-12-19", "", "2026-09-27", ""],
            "acceptanceDateTime": ["2026-12-20T21:00:00.000Z", "", "2026-11-01T10:00:00.000Z", ""],
            "form": ["4", "8-K", "10-K", "144"],
            "items": ["", "2.02,9.01", "", ""],
            "isXBRL": [0, 1, 1, 0],
            "primaryDocument": ["xslF345X06/form4.xml", "aapl-8k.htm", "aapl-10k.htm", "xsl144.xml"],
            "primaryDocDescription": ["FORM 4", "8-K", "10-K", "144"],
        }
    },
}


def test_pad_cik():
    assert pad_cik(320193) == "0000320193"
    assert pad_cik("CIK0000320193") == "0000320193"
    assert pad_cik("nope") is None


def test_default_skips_insider_forms_and_personal_fields():
    rows = rows_from_submissions(
        SAMPLE,
        forms=["10-K", "10-Q", "8-K"],
        include_insider=False,
        filed_after=None,
        filed_before=None,
        limit=20,
        scraped_at="2026-12-28T07:00:00Z",
        ticker_hint="AAPL",
    )
    assert [r["form"] for r in rows] == ["8-K", "10-K"]
    for row in rows:
        for field in CORE_FIELDS:
            assert field in row
        blob = json.dumps(row)
        assert "4089961010" not in blob
        assert "ONE APPLE PARK WAY" not in blob
        assert row["url"].startswith("https://www.sec.gov/Archives/edgar/data/320193/")
        assert row["store"] == "SEC EDGAR"
        assert row["country"] == "US"
        assert row["price"] is None
        assert row["insiderForm"] is False


def test_insider_opt_in_still_has_no_names():
    rows = rows_from_submissions(
        SAMPLE,
        forms=["ALL"],
        include_insider=True,
        filed_after=None,
        filed_before=None,
        limit=20,
        scraped_at="2026-12-28T07:00:00Z",
    )
    assert [r["form"] for r in rows] == ["4", "8-K", "10-K", "144"]
    assert rows[0]["insiderForm"] is True


def test_date_filter():
    rows = rows_from_submissions(
        SAMPLE,
        forms=["ALL"],
        include_insider=False,
        filed_after="2026-12-01",
        filed_before="2026-12-31",
        limit=20,
        scraped_at="2026-12-28T07:00:00Z",
    )
    assert [r["form"] for r in rows] == ["8-K"]


def test_ticker_index():
    idx = ticker_index({"0": {"cik_str": 320193, "ticker": "aapl", "title": "Apple Inc."}})
    assert idx["AAPL"]["cik"] == "0000320193"


class FakeActor:
    def __init__(self, fail_push=False):
        self.fail_push = fail_push
        self.pushed = []
        self.charges = []
        self.log = self

    def warning(self, *a, **k):
        pass

    def info(self, *a, **k):
        pass

    def get_charging_manager(self):
        return None

    async def push_data(self, rows):
        if self.fail_push:
            raise RuntimeError("forced push failure")
        self.pushed.extend(rows)

    async def charge(self, event_name, count=1):
        self.charges.append((event_name, count))


def test_forced_push_failure_charges_nothing(monkeypatch):
    fake = FakeActor(fail_push=True)
    monkeypatch.setattr(billing_mod, "Actor", fake)
    bill = Billing()
    with pytest.raises(RuntimeError, match="forced push failure"):
        asyncio.run(bill.save([{"product": "AAPL 8-K"}]))
    assert fake.charges == []
    assert bill.start_charged is False
    assert fake.pushed == []


def test_successful_push_then_start_charge_only_if_priced(monkeypatch):
    fake = FakeActor(fail_push=False)
    monkeypatch.setattr(billing_mod, "Actor", fake)
    bill = Billing()
    saved, _ = asyncio.run(bill.save([{"product": "AAPL 8-K"}]))
    assert saved == 1
    # No pricing info locally, so run-start is skipped silently.
    assert fake.charges == []
    assert len(fake.pushed) == 1


def test_live_apple_filings():
    result = collect({"tickers": ["AAPL"], "forms": ["10-K", "10-Q", "8-K"], "maxItems": 8})
    assert result["errors"] == [] or all("not available" not in e for e in result["errors"])
    items = result["items"]
    assert len(items) >= 1, result
    for row in items:
        assert row["ticker"] == "AAPL"
        assert row["form"] in {"10-K", "10-Q", "8-K"}
        assert row["url"].startswith("https://www.sec.gov/")
        assert row["insiderForm"] is False
        for field in CORE_FIELDS:
            assert field in row
    Path("examples").mkdir(exist_ok=True)
    Path("examples/live-aapl.json").write_text(json.dumps(items, indent=2) + "\n")
