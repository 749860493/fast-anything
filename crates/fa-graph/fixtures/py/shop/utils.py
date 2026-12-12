import re
import unicodedata

_SLUG_RE = re.compile(r"[^a-z0-9]+")


def slugify(text):
    """Lower-case, ASCII-only, dashes for everything else."""
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return _SLUG_RE.sub("-", text.lower()).strip("-")


class Money:
    def __init__(self, cents, currency="EUR"):
        self.cents = cents
        self.currency = currency

    def add(self, other):
        return Money(self.cents + other.cents, self.currency)
