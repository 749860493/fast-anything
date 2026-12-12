from .utils import Money, slugify

TAX_RATE = 0.2
DISCOUNTS = {}


def tax(amount):
    return amount * TAX_RATE


def total_with_tax(amount):
    return amount + tax(amount)


class Rule:
    def apply(self, amount):
        return amount

    def label(self):
        return slugify(type(self).__name__)


class Seasonal(Rule):
    def apply(self, amount):
        return super().apply(amount) * 0.9
