"""Additional differential checks for the exact full-graph clustering fast path."""
from itertools import combinations
from pathlib import Path
import math
import random

import networkx as nx

assert Path(nx.__file__).resolve().parent == Path.cwd() / 'networkx'
assert nx.__version__ == '3.7'
checked=0


def check(g):
    global checked
    before=tuple((node,tuple(g[node]), tuple(map(id,g[node].values()))) for node in g)
    actual=nx.clustering(g)
    assert list(actual) == list(g)
    for vertex, neighbors in g.adjacency():
        # Independent oracle enumerating unordered neighbor pairs per vertex
        vs=set(neighbors)-{vertex}
        edges=sum(g.has_edge(a,b) for a,b in combinations(vs,2))
        expected=0 if edges==0 else edges/math.comb(len(vs),2)
        assert type(actual[vertex]) is type(expected)
        assert actual[vertex] == expected
    assert before==tuple((node,tuple(g[node]),tuple(map(id,g[node].values()))) for node in g)
    checked+=1


# Exhaustive undirected loop-inclusive graphs through five vertices.
for n in range(6):
    pairs=[(i,j) for i in range(n) for j in range(i,n)]
    for mask in range(1<<len(pairs)):
        g=nx.Graph()
        g.add_nodes_from(reversed(range(n)))
        g.add_edges_from(pair for k,pair in enumerate(pairs) if (mask>>k)&1)
        check(g)

class Collision:
    def __init__(self,id):
        self.id=id
    def __hash__(self):
        return 42
    def __eq__(self,other):
        return isinstance(other,Collision) and self.id==other.id

# Mixed keys, hash collisions, NaNs, aliases and unorderable node types.
keys=[float('nan'),float('nan'),-1,2**80,'a',1,object(),frozenset(),b'abc',('t',None)]
keys.extend(Collision(i) for i in range(11))
rng=random.Random(818)
for n in range(100):
    rng.shuffle(keys)
    g=nx.Graph()
    g.add_nodes_from(keys)
    g.add_edges_from((u,v) for u in keys for v in keys if rng.randrange(5)==0)
    g.add_edges_from([(Collision(2), Collision(7)),(True,1),(1.0,Collision(2))])
    check(g)
    assert list(nx.clustering(g, nodes=[keys[5],keys[1]]))==[keys[5],keys[1]]
    assert nx.clustering(g, nodes=keys[4])==nx.clustering(g)[keys[4]]

# Exercise regular graphs, dense cliques, bipartite components and views.
for g in [nx.complete_graph(66), nx.complete_bipartite_graph(22,33),
          nx.grid_2d_graph(12,9),nx.path_graph(200),nx.karate_club_graph(),
          nx.disjoint_union(nx.complete_graph(14),nx.star_graph(70))]:
    check(g)
    check(nx.subgraph_view(g, filter_node=lambda n:hash(n)%5!=1))
    check(nx.freeze(g.copy()))

# A mixed component exceeding possible bit-matrix cutoffs.
large=nx.Graph()
large.add_nodes_from(range(5700))
for i in range(0,5400,3):
    large.add_edges_from([(i,i+1),(i+1,i+2),(i+2,i),(i,i)])
for i in range(0,5400,4):large.add_edge(i,(i+2)%5400)
check(large)
print('Independent unordered pair oracle passed',checked,'whole graph checks')
