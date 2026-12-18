<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/wordmark-gap-on-light.svg">
    <img src="docs/assets/wordmark-gap.svg" alt="Fast Anything" width="460">
  </picture>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/371252" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/trendshift/repositories/371252/daily?language=Rust" alt="EL4CTEO/fast-anything: Rust repository of the day on Trendshift" width="250" height="55"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@el4cteo/fast-anything"><img src="https://img.shields.io/npm/v/@el4cteo/fast-anything?color=f74c00&label=npm" alt="npm"></a>
  <a href="https://crates.io/crates/fast-anything"><img src="https://img.shields.io/crates/v/fast-anything?color=f74c00" alt="crates.io"></a>
  <a href="https://github.com/EL4CTEO/fast-anything/actions/workflows/ci.yml"><img src="https://github.com/EL4CTEO/fast-anything/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/EL4CTEO/fast-anything/stargazers"><img src="https://img.shields.io/github/stars/EL4CTEO/fast-anything?color=f74c00" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/Python%20%C2%B7%20Node%20%C2%B7%20TypeScript%20%C2%B7%20Ruby%20%C2%B7%20Java%20%C2%B7%20Kotlin%20%C2%B7%20Go%20%C2%B7%20PHP%20%C2%B7%20C%20%C2%B7%20C%2B%2B%20%C2%B7%20CUDA%20%C2%B7%20Swift%20%C2%B7%20C%23%20%C2%B7%20R%20%C2%B7%20PowerShell-2563eb" alt="Python, Node, TypeScript, Ruby, Java, Kotlin, Go, PHP, C, C++, CUDA, Swift, C#, R, PowerShell">
  <img src="https://img.shields.io/badge/Claude%20Code-plugin-d97757" alt="Claude Code plugin">
  <img src="https://img.shields.io/badge/MCP-server-555" alt="MCP server">
  <a href="#license"><img src="https://img.shields.io/badge/license-MIT%20%7C%20Apache--2.0-555" alt="MIT or Apache-2.0"></a>
</p>

# Fast Anything

> **V4 is in preview, with 10 new commands.** It reviews pull requests for slowdowns, memory growth and changed output. It finds memory leaks, traces a regression to the commit that caused it, and enforces limits on time, RAM, CPU and GPU. In our tests it made a VS Code search 2.34× faster and cut NetworkX memory by 57%. [Join the Insiders waitlist](https://fastanything.com/) to get it first.

Give Fast Anything the command that feels slow. It profiles the run, tests changes in a private copy and shows you the diff, the time saved and the memory cost.

You or your coding agent can optimize in the current language, explore a port or compare both on the same workload.

[CLI guide](docs/cli.md) · [AI agents](docs/agents.md) · [Languages](docs/languages.md) · [Benchmarks](docs/benchmarks.md) · [Coming from V1](docs/migrating-from-v1.md)

![Fast Anything running a two-file TypeScript optimization in Windows Terminal](docs/demo.gif)

In this demo, `--bundle` indexes allowed accounts in one TypeScript file and reuses a currency formatter in another. Fast Anything checks each function separately, then times the entire invoice report. The recording skips waiting time. The table below comes from a separate run.

## Install

```sh
npm i -g @el4cteo/fast-anything
fast-anything doctor
```

You need Node 24.14 or newer and Git. The package brings a prebuilt worker for Windows x64, Linux x64 and arm64, and macOS. `doctor` lists the runtimes and compilers it found.

Version 3 is a rewrite. If you used 1.x, read [what changed](docs/migrating-from-v1.md) before upgrading.

## Try the demo

The package includes a small TypeScript invoice report. Copy it somewhere you can write, then let Fast Anything find and test two fixes.

```sh
cp -r "$(npm root -g)/@el4cteo/fast-anything/examples/ts-invoices" invoices
fast-anything go --bundle --cwd invoices
fast-anything diff --cwd invoices
```

For the guided menu, run `fast-anything` in your project folder.

## Use your own project

Pick a command that finishes and produces repeatable output. Here’s how to find and investigate a bottleneck in a [TypeScript workspace](docs/typescript.md).

```sh
cd my-app
fast-anything inspect
fast-anything scan --workspace apps/report --script bench
fast-anything context
fast-anything plan --auto
```

Use `scan --quick` for a first look at a large JS, TS or Python project. `context` explains the leading cost, shows callers and suggests what to test. It reads the saved scan without running your code again.

| Option | What it does |
|---|---|
| `--native` | Keeps your current language |
| `--port` | Ranks alternatives using the measured code and available toolchains |
| `--auto` | Considers both paths |

Use `go` for built-in edits. For a custom change, run `prepare`, edit the returned copy and run `verify`. Review the `diff` before choosing `apply`. Use `undo` to restore the original files.

> Workloads and checks run with your permissions. Use trusted projects and disposable data.

## What counts as a win?

Fast Anything runs configured checks, compares outputs and measures peak memory. It interleaves the candidate with two sets of baseline runs to estimate timing noise. When the first timing is close, it measures more runs on its own before deciding. If the gain is still too uncertain, the result stays **inconclusive** and the patch cannot be applied.

Function profiling covers **15 languages**. Python, JavaScript and TypeScript also support call replay and generated test cases. Use `--whole` for other programs with deterministic output.

## Work with an AI agent

The CLI and MCP server share sessions. An agent can verify a patch and you can review it later with `diff --session ID`. Use `--compact` or `--json` for structured results.

```sh
fast-anything mcp --config json --cwd ../my-app
```

This prints connection settings for your client. The [agent guide](docs/agents.md) covers the 15 MCP tools and four skills.

## Measured on Windows x64

Across [12 source repositories](docs/repositories.md), both V3 scan modes identified a named project function in every run. V1 did so on 6 of 12. The median scan took 0.74 s in V1, 6.23 s in V3 quick and 9.74 s in V3 full. Fast Anything proposed built-in edits for Zod and Vue. The other ten workloads needed a person or agent to write a change.

The table measures application runtime after verified edits.

| Workload | Before | After | Speedup |
|---|---:|---:|---:|
| [Zod 4.6.7 numeric enums](docs/benchmark-typescript.html) | 676.5 ms | 396.1 ms | **1.71×** |
| [Zod 4.1.12 from TypeScript source](docs/benchmark-zod-source.html) | 1,193.2 ms | 910.4 ms | 1.31× |
| [Vue 3.5.13 class and style normalization](docs/benchmark-vue.html) | 363.4 ms | 322.0 ms | 1.13× |
| TypeScript invoice demo | 1,299 ms | 277 ms | 4.69× |
| TypeScript deduplication demo | 475 ms | 164 ms | 2.89× |
| Python deduplication demo | 724 ms | 88 ms | 8.21× |

On a copy of Zod, Fast Anything traced the bottleneck from compiled JavaScript back to `getEnumValues` in TypeScript. Replacing repeated searches with a `Set` cut elapsed time by **41.4%** on the numeric enum workload. The patch passed 237 selected upstream tests.

On Vue, both built-in changes were [inconclusive](docs/benchmark-vue-pairs.html). A custom edit tested through `prepare` and `verify` cut elapsed time by **11.4%**. All 57 tests in the shared package passed.

[Raw timings and reproduction steps](docs/benchmarks.md) · [Validation results](docs/validation.md)

## Build from source

You need Node 24.14 or newer, npm, Git, Rust 1.100 or newer and a native linker.

```sh
npm ci
npm run build
node dist/cli.js go --bundle --cwd examples/ts-invoices
```

What changed in each release is in the [changelog](CHANGELOG.md).

## Star History

<a href="https://star-history.com/#EL4CTEO/fast-anything&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=EL4CTEO/fast-anything&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=EL4CTEO/fast-anything&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=EL4CTEO/fast-anything&type=Date" />
  </picture>
</a>

## Contributors

Everyone who sent a pull request or reported an issue is in [CONTRIBUTORS.md](https://github.com/EL4CTEO/fast-anything/blob/main/CONTRIBUTORS.md).

<a href="https://github.com/EL4CTEO/fast-anything/graphs/contributors"><img src="https://contrib.rocks/image?repo=EL4CTEO/fast-anything" alt="Contributors"></a>

## Sponsors

Fast Anything is free and open source. If it saves you time, sponsoring keeps it maintained.

<p>
  <a href="https://github.com/sponsors/EL4CTEO"><img src="https://img.shields.io/badge/Become_a_sponsor-%E2%9D%A4-db61a2?logo=githubsponsors&logoColor=white" alt="Become a sponsor"></a>
</p>

## License

Licensed under either of [Apache License 2.0](LICENSE-APACHE) or [MIT](LICENSE-MIT), at your option.
