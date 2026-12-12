import networkx as nx

g = nx.grid_2d_graph(42, 42)
for a, b in g.edges():
    g[a][b]["cost"] = (a[0] + b[1]) % 5 + 1
checksum = 0
for i in range(52):
    lengths = nx.single_source_dijkstra_path_length(g, (i % 42, (i * 13) % 42), weight="cost")
    checksum += sum(lengths.values())
print(len(g), checksum)
