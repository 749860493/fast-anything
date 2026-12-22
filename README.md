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

<p align="center">
  <a href="https://fastanything.com/"><img src="docs/assets/v4-banner.png" alt="Fast Anything PRO, powered by V4. Catch performance regressions before they ship. Get PRO for $19 a month at fastanything.com." width="100%"></a>
</p>

<p align="center"><b>Fast Anything PRO is here.</b> $19 a month, cancel any time. <a href="https://fastanything.com/">Get PRO →</a></p>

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

# Fast Anything

Give Fast Anything the command that feels slow. It profiles the run, tests changes in a private copy and shows you the diff, the time saved and the memory cost.

Use it yourself from the terminal, or let your coding agent drive it.

![Fast Anything running a two-file TypeScript optimization in Windows Terminal](docs/demo.gif)

## Install

```sh
npm i -g @el4cteo/fast-anything
fast-anything doctor
```

You need Node 24.14 or newer and Git. Prebuilt for Windows x64, Linux x64 and arm64, and macOS.

## Try it

```sh
cp -r "$(npm root -g)/@el4cteo/fast-anything/examples/ts-invoices" invoices
fast-anything go --bundle --cwd invoices
fast-anything diff --cwd invoices
```

On your own project, pick a command that finishes and gives repeatable output:

```sh
cd my-app
fast-anything scan --script bench
fast-anything context
fast-anything plan --auto
```

`go` tries the built-in edits. For your own change, run `prepare`, edit the copy and run `verify`. Review the `diff`, then `apply`. `undo` restores the original files.

> Workloads and checks run with your permissions. Use trusted projects and disposable data.

## Free and PRO

This repository is V3: free, open source and here to stay. PRO runs on V4 and also reviews the pull requests you open.

| | Free (V3) | PRO (V4) |
|---|:---:|:---:|
| Find the slow function | ✓ | ✓ |
| Test a fix in a private copy | One function | Across functions |
| Languages covered end to end | 3 | 22 |
| Pull request reviews: time, memory and output | | ✓ |
| Trace a slowdown to the commit that caused it | | ✓ |
| Memory leaks in Node, Python and local services | | ✓ |
| Limits on time, RAM, CPU, GPU and disk | | ✓ |
| Local HTTP services and build size | | ✓ |

In tests on past pull requests, V4 flagged [Zod #6519](https://github.com/colinhacks/zod/pull/6519) (+412% peak memory), [debug #440](https://github.com/debug-js/debug/pull/440) (+307% peak memory) and [Next.js #68743](https://github.com/vercel/next.js/pull/68743) (+165% time). All three gave the same output as before.

PRO costs $19 a month for up to 5 computers. Cancel any time. Pull request reviews work on personal repositories for now. [Get PRO →](https://fastanything.com/)

## What counts as a win

A change wins only if the project's checks pass, the output is the same and the timing gain is clear of the noise. If the gain is too uncertain, the result stays **inconclusive** and the patch cannot be applied.

Function profiling covers [15 languages](docs/languages.md). Any other program with repeatable output works with `--whole`.

## Results

| Workload | Before | After | Speedup |
|---|---:|---:|---:|
| [Zod 4.6.7 numeric enums](docs/benchmark-typescript.html) | 676.5 ms | 396.1 ms | **1.71×** |
| [Zod 4.1.12 from TypeScript source](docs/benchmark-zod-source.html) | 1,193.2 ms | 910.4 ms | **1.31×** |
| [Vue 3.5.13 class and style normalization](docs/benchmark-vue.html) | 363.4 ms | 322.0 ms | **1.13×** |

Measured on Windows x64. [Raw timings and how to reproduce them](docs/benchmarks.md)

## Work with an AI agent

```sh
fast-anything mcp --config json --cwd ../my-app
```

This prints the connection settings for your client. The CLI and the MCP server share sessions, so an agent can verify a patch and you can review it later. See the [agent guide](docs/agents.md).

## Docs

[CLI guide](docs/cli.md) · [AI agents](docs/agents.md) · [Languages](docs/languages.md) · [TypeScript projects](docs/typescript.md) · [Benchmarks](docs/benchmarks.md) · [Coming from V1](docs/migrating-from-v1.md) · [Changelog](CHANGELOG.md)

## Build from source

You need Node 24.14 or newer, npm, Git, Rust 1.100 or newer and a native linker.

```sh
npm ci
npm run build
node dist/cli.js go --bundle --cwd examples/ts-invoices
```

## Contributors

Everyone who sent a pull request or reported an issue is in [CONTRIBUTORS.md](https://github.com/EL4CTEO/fast-anything/blob/main/CONTRIBUTORS.md).

<a href="https://github.com/EL4CTEO/fast-anything/graphs/contributors"><img src="https://contrib.rocks/image?repo=EL4CTEO/fast-anything" alt="Contributors"></a>

## Sponsors

[Neon](https://neon.com) sponsors Fast Anything through its open source program.

Fast Anything is free and open source. If it saves you time, [sponsoring](https://github.com/sponsors/EL4CTEO) keeps it maintained.

## License

Licensed under either of [Apache License 2.0](LICENSE-APACHE) or [MIT](LICENSE-MIT), at your option.
