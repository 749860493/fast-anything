def _write_plain_graphml(G, stream, encoding, prettyprint):
    """Stream plain simple graphs. Return False for the general XML writer."""
    import io

    if (
        type(G) not in (nx.Graph, nx.DiGraph)
        or hasattr(G, "_graph")
        or not G
        or G.graph
        or encoding != "utf-8"
        or not isinstance(stream, io.BufferedIOBase)
    ):
        return False

    # Look for data keys before emitting anything. A key on even the last
    # edge would require declaring its type in the document header.
    if any(type(n) not in (int, str) or data for n, data in G.nodes(data=True)):
        return False
    if any(
        data or type(u) not in (int, str) or type(v) not in (int, str)
        for u, v, data in G.edges(data=True)
    ):
        return False

    # Match the double-quoted XML attributes emitted by ElementTree.
    entities = str.maketrans({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
        "\r": "&#13;", "\n": "&#10;", "\t": "&#09;",
    })
    labels = {n: str(n).translate(entities) for n in G}
    newline, indent = ("\n", "  ") if prettyprint else ("", "")
    item = newline + indent * 2
    direction = "directed" if G.is_directed() else "undirected"
    text = io.TextIOWrapper(
        stream, encoding="utf-8", errors="xmlcharrefreplace", newline="\n"
    )
    try:
        write = text.write
        write("<?xml version='1.0' encoding='utf-8'?>\n")
        write(f'<graphml xmlns="{GraphML.NS_GRAPHML}" xmlns:xsi="{GraphML.NS_XSI}"')
        write(f' xsi:schemaLocation="{GraphML.SCHEMALOCATION}"')
        write(f'>{newline}{indent}<graph edgedefault="{direction}">')
        for label in labels.values():
            write(f'{item}<node id="{label}" />')
        for u, v in G.edges:
            write(f'{item}<edge source="{labels[u]}" target="{labels[v]}" />')
        write(f"{newline}{indent}</graph>{newline}</graphml>{newline}")
    finally:
        # Flush buffered text without closing the caller's binary stream.
        text.detach()
    return True
