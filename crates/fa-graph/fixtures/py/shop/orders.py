"""Order handling."""
from __future__ import annotations

import json
import time
from typing import Iterable, Optional

from . import pricing
from .pricing import Seasonal, total_with_tax as with_tax
from .utils import Money, slugify

__all__ = ["Cart", "checkout", "parse"]

CACHE = {}
_counter = 0


def parse(text: str, *, strict: bool = False, limit: int = 10) -> dict:
    data = json.loads(text)
    CACHE[text] = data
    return data


def _private():
    return 1


class Cart:
    """A shopping cart."""

    def __init__(self, owner, items=None):
        self.owner = owner
        self.items = items or []

    @property
    def total(self):
        return sum(i.price for i in self.items)

    @total.setter
    def total(self, value):
        self._total = value

    @staticmethod
    def make(owner):
        return Cart(owner)

    @classmethod
    def from_json(cls, data):
        return cls(data["owner"], data.get("items"))

    def add(self, item, *tags, **extra):
        self.items.append(item)
        self.recount()
        return with_tax(item.price)

    def recount(self):
        global _counter
        _counter += 1


class Outer:
    class Inner:
        def method(self):
            return slugify("x")


def make_app():
    def handler(request):
        return Cart.make(request)

    return handler


async def fetch_all(urls, session):
    results = []
    for url in urls:
        results.append(await session.get(url))
    return results


def checkout(cart: Cart, seasonal: bool = False) -> Optional[Money]:
    started = time.time()
    rule = Seasonal()
    amount = rule.apply(cart.total)
    return pricing.total_with_tax(amount)
