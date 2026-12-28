"""Local JSON handler for agents. No payment, no x402 settlement.

GET /health
GET /filings?tickers=AAPL&forms=8-K,10-K&maxItems=5

This is an agent-ready JSON shape only. It does not take payment and it does not
build an x402 payment rail.
"""
from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from .edgar import collect


def _one(qs, key, default=None):
    vals = qs.get(key)
    if not vals:
        return default
    return vals[0]


def input_from_query(qs: dict) -> dict:
    inp = {}
    if _one(qs, "tickers"):
        inp["tickers"] = _one(qs, "tickers")
    if _one(qs, "ciks"):
        inp["ciks"] = _one(qs, "ciks")
    if _one(qs, "forms"):
        inp["forms"] = _one(qs, "forms")
    if _one(qs, "maxItems"):
        inp["maxItems"] = _one(qs, "maxItems")
    if _one(qs, "filedAfter"):
        inp["filedAfter"] = _one(qs, "filedAfter")
    if _one(qs, "filedBefore"):
        inp["filedBefore"] = _one(qs, "filedBefore")
    if str(_one(qs, "includeInsiderForms") or "").lower() in {"1", "true", "yes"}:
        inp["includeInsiderForms"] = True
    return inp


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def _send(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path in {"/", "/health"}:
            self._send(200, {"ok": True, "service": "sec-edgar-company-filings", "payment": "none"})
            return
        if parsed.path != "/filings":
            self._send(404, {"error": "Use GET /filings or GET /health."})
            return
        qs = parse_qs(parsed.query)
        result = collect(input_from_query(qs))
        self._send(200, {
            "count": len(result["items"]),
            "items": result["items"],
            "errors": result["errors"],
            "payment": "none",
            "note": "Public SEC EDGAR filing index. Check the source filing. No guarantee.",
        })


def serve(host="127.0.0.1", port=8787):
    ThreadingHTTPServer((host, port), Handler).serve_forever()


if __name__ == "__main__":
    serve()
