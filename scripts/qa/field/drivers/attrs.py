"""Convert the real dependency maps of a VS Code npm lock to attrs tuples."""
import hashlib
import json
import sys
from pathlib import Path
from collections import OrderedDict

root = Path(__file__).resolve().parent
sys.path.insert(0, str(root / "src"))
import attr

assert Path(attr.__file__).resolve() == root / "src" / "attr" / "__init__.py"


@attr.define
class Package:
    name: str
    version: str
    dependencies: dict


def check():
    for mapping in (dict, OrderedDict):
        for retain in (True, False):
            simple = mapping({1: "one", 2: "two"})
            data = attr.astuple(Package("p", "v", simple), retain_collection_types=retain)
            assert data == ("p", "v", simple)
            assert type(data[2]) is (mapping if retain else dict)
            nested = mapping({"first": Package("sub", "1.0", {})})
            pairs = attr.astuple(Package("p", "v", nested), retain_collection_types=retain)
            assert pairs[2]["first"] == ("sub", "1.0", {})
    print(json.dumps({"cases": 8}))


def run():
    packages = json.loads((root / "field-lock.json").read_bytes())["packages"]
    rows = [Package(key, p["version"], p["dependencies"]) for key, p in packages.items() if p.get("dependencies")]
    edges = sum(len(p.dependencies) for p in rows)
    assert edges == 2874
    expected = [(p.name, p.version, p.dependencies) for p in rows]
    digest = hashlib.sha256(json.dumps(expected, separators=(",", ":"), ensure_ascii=True).encode()).hexdigest()
    repeats = 120
    for _ in range(repeats):
        converted = [attr.astuple(p) for p in rows]
        assert converted == expected
    print(json.dumps({"packages": len(rows), "edges": edges, "repeats": repeats, "digest":digest}))


if __name__ == "__main__":
    {"test": check, "convert": run}[sys.argv[1]]()
