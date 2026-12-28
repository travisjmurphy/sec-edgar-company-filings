"""Pay-per-event billing with a minimum-charge safeguard.

One `run-start` event is charged once per run, only after the first product is successfully
pushed, and only when the run's pricing info lists `run-start`. If the event is absent
(notice period, or a non-PPE run), it is skipped silently. Runs that save nothing (input
errors, blocks, empty categories, or a failed push) never charge run-start. If the post-push
charge fails, the error is logged and the run continues, so the user never pays for a run
that saved nothing. Every saved product is charged through the synthetic
`apify-default-dataset-item` event by push_data."""
from decimal import Decimal
from apify import Actor

ITEM_EVENT = "apify-default-dataset-item"
START_EVENT = "run-start"


class Billing:
    def __init__(self, per_item_extras=()):
        self.extras = tuple(per_item_extras)
        self.started = False
        self.start_charged = False
        self.limit_hit = False

    @staticmethod
    def _cm():
        try:
            return Actor.get_charging_manager()
        except Exception:
            return None

    def _remaining_and_prices(self):
        cm = self._cm()
        if cm is None:
            return None, {}
        try:
            info = cm.get_pricing_info()
            if not info.is_pay_per_event:
                return None, {}
            rem = Decimal(info.max_total_charge_usd) - Decimal(cm.calculate_total_charged_amount())
            return (None if rem.is_infinite() else rem), dict(info.per_event_prices)
        except Exception:
            return None, {}

    def _per_item(self, prices):
        return sum((Decimal(prices.get(e, 0)) for e in (ITEM_EVENT, *self.extras)), Decimal(0))

    def _start_fee(self, prices):
        if self.start_charged or START_EVENT not in prices:
            return Decimal(0)
        return Decimal(prices[START_EVENT])

    async def allow(self, n):
        """How many of the next n products may be saved now. Reserves the run-start fee when it is priced, but does not charge it."""
        if n <= 0 or self.limit_hit:
            return 0
        rem, prices = self._remaining_and_prices()
        start = self._start_fee(prices)
        if start and rem is not None and start + self._per_item(prices) > rem:
            self.limit_hit = True
            Actor.log.warning("Max charge per run is below the run start fee plus one product; nothing saved or charged.")
            return 0
        if rem is not None:
            rem = rem - start
        per = self._per_item(prices)
        if rem is None or per <= 0:
            return n
        k = int(rem // per)
        if k < n:
            self.limit_hit = True
            Actor.log.info("Max charge per run reached; stopping.")
        return max(0, min(n, k))

    async def _charge_start(self):
        """Charge run-start once, after a successful push. Skip silently if it is not in the pricing info."""
        if self.start_charged:
            return
        _, prices = self._remaining_and_prices()
        if START_EVENT not in prices:
            return
        try:
            await Actor.charge(event_name=START_EVENT, count=1)
            self.start_charged = True
        except Exception as e:
            Actor.log.warning(f"run-start charge failed: {type(e).__name__}")

    async def save(self, rows):
        """Push rows within the limit, then charge run-start if anything was saved. Returns (saved, stop)."""
        if not rows:
            return 0, self.limit_hit
        k = await self.allow(len(rows))
        rows = rows[:k]
        if not rows:
            return 0, self.limit_hit
        await Actor.push_data(rows)
        self.started = True
        await self._charge_start()
        return len(rows), self.limit_hit
