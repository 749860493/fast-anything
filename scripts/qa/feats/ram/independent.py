"""Differential checks outside timing. Run from each fresh project copy."""
import hashlib
import io
import itertools
import json
from pathlib import Path
import sys

import networkx as nx


def differential():
    digest = hashlib.sha256()
    checked = 0

    def compare(graph, **options):
        nonlocal checked
        for pretty in (False, True):
            expected, actual = io.BytesIO(), io.BytesIO()
            # This class retains the original tree-building implementation.
            reference = nx.GraphMLWriter(prettyprint=pretty, **options)
            reference.add_graph_element(graph.copy())
            reference.dump(expected)
            nx.write_graphml_xml(graph, actual, prettyprint=pretty, **options)
            data = actual.getvalue()
            assert data == expected.getvalue(), (checked, graph, options)
            digest.update(len(data).to_bytes(8, "big"))
            digest.update(data)
            checked += 1

    # Every simple topology including self-loops at these sizes.
    for cls, labels in [
        (nx.Graph, [10, 4, -7, 0]),
        (nx.DiGraph, ['é&💫', 'A"\r\n\t<>\'', "東京"]),
    ]:
        possible = list(
            itertools.product(labels, repeat=2)
            if cls is nx.DiGraph
            else itertools.combinations_with_replacement(labels, 2)
        )
        for mask in range(1 << len(possible)):
            graph = cls()
            graph.add_nodes_from(labels)
            graph.add_edges_from(edge for i, edge in enumerate(possible) if mask & (1 << i))
            compare(graph)
        compare(cls())
        for label in ["", "single", 0, "\udfff"]:
            graph = cls()
            graph.add_node(label)
            compare(graph)

    graph = nx.path_graph([8, "name", 4, "end"])
    compare(graph)
    compare(graph, encoding="utf-16")
    compare(graph, encoding="ascii")
    compare(graph.subgraph([8, "name"]))
    compare(nx.MultiGraph(graph))
    compare(nx.MultiDiGraph(graph))
    graph[4]["end"]["weight"] = 2.5
    compare(graph, infer_numeric_types=True)
    graph.nodes["name"]["label"] = "<quoted>"
    graph.graph["title"] = "Annotated"
    compare(graph, named_key_ids=True)
    compare(graph, edge_id_from_attribute="weight")
    print(json.dumps({"documents": checked, "sha256": digest.hexdigest()}))


def roundtrip():
    graph = nx.read_edgelist("collaboration.txt.gz", nodetype=int, data=False)
    restored = nx.read_graphml("collaboration.graphml", node_type=int)
    assert graph.is_directed() == restored.is_directed()
    assert graph.adj == restored.adj
    print(len(graph), graph.number_of_edges())


if Path(nx.__file__).resolve().parent != Path.cwd().resolve() / "networkx":
    raise RuntimeError("Run from the root of the NetworkX checkout")
assert __debug__
if sys.argv[1] == "roundtrip":
    roundtrip()
else:
    differential()
