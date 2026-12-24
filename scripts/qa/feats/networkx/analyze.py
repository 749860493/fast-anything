"""One full pass from the SNAP archive to per-author clustering scores."""
import hashlib
import json
from pathlib import Path

import networkx as nx


def main():
    if Path(nx.__file__).resolve().parent != Path.cwd().resolve() / 'networkx':
        raise RuntimeError("Run from the root of the NetworkX checkout")
    graph = nx.read_edgelist("ca-AstroPh.txt.gz", nodetype=int, data=False)
    scores = nx.clustering(graph)
    result = {
        "nodes": len(graph),
        "links": graph.number_of_edges(),
        "average": sum(scores.values()) / len(scores),
        "clustering": scores,
    }
    data = json.dumps(result, separators=(",", ":"), allow_nan=False).encode("utf-8")
    Path("clustering.json").write_bytes(data)
    print(len(graph), graph.number_of_edges(), hashlib.sha256(data).hexdigest())


if __name__ == "__main__":
    main()
