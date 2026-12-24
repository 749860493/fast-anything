# NetworkX collaboration report

This experiment changes one branch of `clustering` in a private copy of [NetworkX 3.7](https://github.com/networkx/networkx/tree/49ca2290b80c1389eb4d8d8e49dcba73f8fec016). The [Stanford AstroPh](https://snap.stanford.edu/data/ca-AstroPh.html) and [GrQc](https://snap.stanford.edu/data/ca-GrQc.html) networks supply the data. The timed command is `python -B analyze.py`. It starts Python, reads the entire compressed AstroPh archive, builds a graph, computes all clustering coefficients, writes them in input order with the mean, and prints a SHA-256 digest. The graph retains self-loops when counting edges. As in NetworkX, the clustering formula ignores them.

## Repeat the experiment

From the built V4 repository root, provide Git, Node and Python on PATH. The original host used Python 3.15.3. The commands below fetch the source and stage the same testing dependencies under the ignored `target` directory. The scripts never modify that source checkout.

```sh
git clone --branch networkx-3.7 --depth 1 https://github.com/networkx/networkx.git target/feats/r/networkx
git -C target/feats/r/networkx rev-parse HEAD
python -m pip install --target target/feats/pylibs pytest==9.2.0 hypothesis==6.177.0
python -m pip install --no-deps --target target/feats/nx-metadata networkx==3.7
node scripts/qa/feats/networkx/reproduce.mjs --fetch --runs 11
```

An existing checkout can be selected with `--source DIR`. The pinned commit is `49ca2290b80c1389eb4d8d8e49dcba73f8fec016`. The metadata install is used by the NetworkX test backend. The workload and independent checks assert that the imported package comes from the current source copy. Omit `--fetch` if both compressed input files already exist under `target/feats/data`. The runner checks each SHA-256 before use. Results go to a fresh folder under `target/feats/nx-lab`. Use an idle machine. A trial that fails the V4 decision exits 3.

## Why this change

The profile pointed to the work below `clustering`. A three-run candidate using another triangle map reduced elapsed time but raised peak committed memory by 20.7%, beyond the 10% limit. A second intersection-based edit improved the three-run time. The final agent-written edit visits nodes in descending degree order and checks pairs of earlier neighbors. There is only one last vertex in each triangle. When that vertex is reached, each endpoint gets one count. The algorithm reconstructs the output in original iteration order, preserves integer zero, and leaves weighted, directed, partial, subclass and view inputs on the old path. The number of pairs depends on graph structure. Dense or differently ordered graphs can take longer.

V4 uses a quick profile followed by a separate whole-command comparison. Both stdout and `clustering.json` must match, and the 63 upstream cluster tests and doctests must pass. Outside timing, `independent.py` checks 33,986 graphs against an independent neighbor-pair calculation. The runner also compares both outputs on GrQc. The GrQc result supplies a correctness check. Its exploratory timings showed little difference. The main 11-run claim applies only to AstroPh.
