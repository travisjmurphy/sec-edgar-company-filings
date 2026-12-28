# Pricing

Proposed, not submitted. Nothing has been published.

Pay per event:

- `apify-default-dataset-item` = $0.002 per filing saved ($2.00 per 1,000)
- `run-start` = $0.0005 once per run, charged only after the first filing is saved

A run that saves 0 filings charges $0, including input errors, an unknown ticker, an SEC error, or a failed push.

## Cost and margin

A typical run makes 2 HTTPS requests (ticker list + one company submissions file) and stays well under a second of paid compute at 256 MB after the network wait. Worst-case compute for a small run is estimated under $0.0004. At $0.002 per filing, even one saved filing is above 3.75x that worst-case cost. The run-start fee is charged only after a successful save.

These cost figures are estimates from request size and runtime, not a hosted Apify bill.

## Market comparison (checked Dec 28, 2026)

Public Apify Store API, search "sec edgar":

| Actor | Users | Users in 30 days | Pricing seen |
| --- | ---: | ---: | --- |
| constructive_calm/sec-edgar-scraper | 116 | 30 | Pay per event. Actor start listed at $0.01. Filing event present. |
| mrotis/sec-edgar-filings-scraper | 135 | 14 | Not re-priced in this pass |
| autofacts/sec-edgar-scraper | 27 | 16 | Not re-priced in this pass |

Our proposed per-filing price is meant to stay a small per-result charge. Rival event prices beyond the start fee above were not fully copied here, so do not treat this as a complete price comparison.

## Billing guard

`src/billing.py` pushes rows first, then charges `run-start` once. If the push fails, run-start is not charged. If `run-start` is not in the run's pricing info, the charge is skipped.
