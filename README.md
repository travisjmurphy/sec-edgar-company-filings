# SEC EDGAR Company Filings (US)

Target market: United States first, then anyone worldwide who needs US public-company filing indexes for research or for an AI agent.

This tool reads the SEC's public EDGAR JSON and returns recent filings for a company, looked up by ticker or CIK. Each row is one filing: form type, filing date, accession number, and a link to the document on sec.gov.

It is a small extract of the filing index. It does not download the full filing text, and it does not give investment advice.

## What you get

One JSON row per filing, with the shared fields `product`, `price`, `currency`, `store`, `country`, `url`, and `timestamp`, plus:

- companyName, ticker, cik, exchange
- sic, sicDescription
- form, filingDate, reportDate, acceptanceDateTime
- accessionNumber, primaryDocument, primaryDocDescription, items, isXBRL
- filingIndexUrl
- insiderForm

`price` and `currency` are null because a filing index row is not a priced product. `store` is `SEC EDGAR` and `country` is `US`.

## Input

| Field | Default | Meaning |
| --- | --- | --- |
| tickers | AAPL | US ticker symbols |
| ciks | empty | SEC CIK numbers |
| forms | 10-K, 10-Q, 8-K, DEF 14A, 20-F, 6-K, S-1, S-3 | Form types to keep. Use ALL for every non-insider form |
| includeInsiderForms | false | Include index rows for Forms 3, 4, 5 and 144. Names are never extracted |
| filedAfter / filedBefore | empty | Optional YYYY-MM-DD bounds |
| maxItems | 20 | Maximum rows, up to 1000 |

If the input is empty, the run uses ticker AAPL and the default forms.

## Example

Input:

```json
{"tickers": ["AAPL"], "forms": ["10-K", "10-Q", "8-K"], "maxItems": 8}
```

Each saved row links to the filing on sec.gov, for example a document under `https://www.sec.gov/Archives/edgar/data/`.

## Agent JSON

The same rows can be returned by a local HTTP handler, with no payment step:

```bash
python -m src.http_handler
curl "http://127.0.0.1:8787/filings?tickers=AAPL&forms=8-K&maxItems=5"
```

This handler is a JSON shape for agents. It does not implement x402 payments.

## Price

See PRICING.md. Proposed: $0.002 per saved filing, plus $0.0005 run-start charged only after the first filing is saved. A run that saves nothing costs $0.

## Privacy-safe by design

- Public SEC filing-index metadata only.
- No login, no API key, no paywall.
- Company phone numbers and street addresses from the submissions record are not copied.
- Insider forms are off by default. If they are turned on, only the index row is returned: form, dates, accession number and link. Insider names, addresses and transaction details are not parsed.
- Public data. Check the source filing. No guarantee.

## Sources and access notes

Checked on Dec 28, 2026 (AST):

- https://www.sec.gov/files/company_tickers.json returned the ticker-to-CIK list.
- https://data.sec.gov/submissions/CIK0000320193.json returned Apple's recent filings.

SEC asks automated clients to declare a User-Agent and to stay at or under 10 requests per second. This tool sends a declared User-Agent and waits between requests. A request without a suitable User-Agent can receive HTTP 403. The law is the limit we follow (public government data). robots.txt is noted for courtesy; on this date sec.gov/robots.txt itself returned a rate-threshold page from this computer, so it was not used as a permission source.

## Known issues

- Only the recent filings block in the submissions JSON is read (up to the latest 1,000 filings per company). Older history files are not followed yet.
- Full filing text, XBRL facts, and exhibits are not extracted.
- Not deployed or published. Local prototype for review.
- The local HTTP handler has no authentication and no payment. Do not expose it as a paid endpoint.

## Legal note

SEC EDGAR filings are public US government records. This tool returns index facts and links only. It does not collect personal contact details. Users should open the linked filing and rely on the SEC record.

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 LOUDTZU.
