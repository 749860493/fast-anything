"""Convert an entire SNAP collaboration graph to standard-library GraphML."""
import hashlib
from pathlib import Path

import networkx as nx


def main():
    if Path(nx.__file__).resolve().parent != Path.cwd().resolve() / "networkx":
        raise RuntimeError("Run from the root of the NetworkX checkout")
    graph = nx.read_edgelist("collaboration.txt.gz", nodetype=int, data=False)
    output = Path("collaboration.graphml")
    nx.write_graphml_xml(graph, output)
    with output.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    print(len(graph), graph.number_of_edges(), output.stat().st_size, digest)


if __name__ == "__main__":
    main()
