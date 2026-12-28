from apify import Actor

from .billing import Billing
from .edgar import collect


async def main():
    async with Actor:
        inp = await Actor.get_input() or {}
        result = collect(inp)
        for err in result.get("errors") or []:
            Actor.log.warning(err)
        for url, why in result.get("notes") or []:
            Actor.log.warning(f"{url}: {why}")
        items = result.get("items") or []
        if not items:
            Actor.log.info("No filings saved. run-start is not charged.")
            await Actor.set_value("OUTPUT", {
                "count": 0,
                "charged": False,
                "errors": result.get("errors") or [],
                "items": [],
            })
            return
        bill = Billing()
        saved, _stop = await bill.save(items)
        Actor.log.info(f"Saved {saved} filings. run-start charged only after that save, and only if priced.")
        await Actor.set_value("OUTPUT", {
            "count": saved,
            "chargedStart": bill.start_charged,
            "errors": result.get("errors") or [],
            "source": "https://data.sec.gov/submissions/",
        })
