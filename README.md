<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/wordmark-gap-on-light.svg">
    <img src="docs/assets/wordmark-gap.svg" alt="Fast Anything" width="460">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@el4cteo/fast-anything"><img src="https://img.shields.io/npm/v/@el4cteo/fast-anything?color=f74c00&label=npm" alt="npm"></a>
  <a href="https://crates.io/crates/fast-anything"><img src="https://img.shields.io/crates/v/fast-anything?color=f74c00" alt="crates.io"></a>
  <a href="https://github.com/EL4CTEO/fast-anything/stargazers"><img src="https://img.shields.io/github/stars/EL4CTEO/fast-anything?color=f74c00" alt="GitHub stars"></a>
  <a href="#license"><img src="https://img.shields.io/badge/license-MIT%20%7C%20Apache--2.0-555" alt="MIT or Apache-2.0"></a>
</p>



<br>

<p align="center">Sponsored by</p>

<p align="center">
  <a href="https://neon.com">
    <picture>
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/neon-light.svg">
      <img src="docs/assets/neon-dark.svg" alt="Neon" width="150">
    </picture>
  </a>
</p>

# Fast Anything V4

Give Fast Anything a command that feels slow. It profiles the run, tries a change in a private copy and shows you the diff, the time saved and the memory cost.

Run `fast-anything` for the guided menu. Use the arrow keys to choose a task or press `/` to search. Your coding agent can work with the same measurements through [MCP](docs/agents.md).

![Fast Anything 4.0.1 terminal menu showing performance, memory and build checks](docs/assets/terminal-v4.png)

## Install

```sh
npm install -g @el4cteo/fast-anything
fast-anything doctor
fast-anything demo memory
```

Use Node.js 24.14 or newer and Git. The npm command installs the latest **published** version. Check `fast-anything --version`. To run exactly 4.0.1 from source, see [Build from source](#build-from-source).

`cargo install fast-anything` installs a small [launcher](launcher) that runs the matching npm version through `npx`.

## Try it on your project

In a project with an npm `bench` script, start with a repeatable command and inspect what took time.

```sh
fast-anything inspect
fast-anything scan --script bench
fast-anything context
```

| To do this | Run |
| --- | --- |
| Try a speed improvement in a copy | `fast-anything demo speed` |
| Check for growing memory use | `fast-anything demo leaks` |
| Measure a command and its children | `fast-anything resources -- node app.js` |
| Compare two builds | `fast-anything size --artifact dist --compare previous` |
| Preview a [configured revision check](docs/pull-requests.md) | `fast-anything pr --base main --head HEAD --dry-run` |
| Open a local report | `fast-anything studio` |

Use trusted code and disposable data. Commands run with your permissions. Review the `diff` before `apply`. If the results disagree or the measurements are too noisy, the trial cannot qualify as a verified speedup.

## Benchmarks

Each row measures one workload. The times are medians of 11 whole-command runs per revision, interleaved with an unchanged control.

| Workload | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| [NetworkX · cluster a graph of 18,772 authors](scripts/qa/feats/networkx/README.md) | 4.384 s | 1.856 s | **2.36×** |
| [VS Code · rank 22,589 paths for 68 queries](scripts/qa/feats/vscode/README.md) | 1.975 s | 0.844 s | **2.34×** |
| [Pygments · highlight the Lodash test file](scripts/qa/feats/pygments/README.md) | 1.385 s | 0.910 s | **1.52×** |
| [Zod · build 128 enum schemas and validate 1,024 inputs](scripts/qa/feats/zod/README.md) | 0.895 s | 0.657 s | **1.36×** |

Fast Anything found the Zod edit. Coding agents wrote the other three changes. Fast Anything verified matching output and measured each one. The numbers apply to these workloads and the machines used for the studies.

[Raw samples](docs/benchmarks/v4-real.json) · [Methods and memory results](docs/v4-benchmarks.md) · [Seven historical PRs](docs/benchmarks/v4-history.md) · [Interactive results](https://fastanything.com/benchmarks)

Run `npm run evidence:verify` from a source checkout to check the stored samples and recalculate intervals.

## Work with an AI agent

```sh
fast-anything mcp --config json --cwd ../my-app
```

This prints the connection settings for your client. The CLI and the MCP server share sessions, so an agent can verify a patch and you can review it later. See the [agent guide](docs/agents.md).

## Docs

[V4 overview](docs/v4.md) · [CLI guide](docs/cli.md) · [AI agents](docs/agents.md) · [Languages](docs/languages.md) · [TypeScript projects](docs/typescript.md) · [Benchmarks](docs/benchmarks.md) · [Coming from V3](docs/v4.md#what-changed-since-v3) · [Changelog](CHANGELOG.md)

## Build from source

You need Node 24.14 or newer, npm, Git, Rust 1.100 or newer and a native linker.

```sh
git clone --branch v4.0.1 --depth 1 https://github.com/EL4CTEO/fast-anything.git
cd fast-anything
npm ci
npm run build
node dist/cli.js demo memory
```

## Contributors

Everyone who sent a pull request or reported an issue is in [CONTRIBUTORS.md](https://github.com/EL4CTEO/fast-anything/blob/main/CONTRIBUTORS.md).

<a href="https://github.com/EL4CTEO/fast-anything/graphs/contributors"><img src="https://contrib.rocks/image?repo=EL4CTEO/fast-anything" alt="Contributors"></a>

## Sponsors

[Neon](https://neon.com) sponsors Fast Anything through its open source program.

Fast Anything is free and open source. If it saves you time, [sponsoring](https://github.com/sponsors/EL4CTEO) keeps it maintained.

## License

Licensed under either of [Apache License 2.0](LICENSE-APACHE) or [MIT](LICENSE-MIT), at your option.
