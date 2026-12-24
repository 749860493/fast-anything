# Automatic Zod study

The measured workload calls the public TypeScript implementation in [Zod 4.1.12](https://github.com/colinhacks/zod/tree/3b946107b6c94b2ac8ff9fb451160c34dc4dd794). It constructs 128 numeric enum schemas and validates 1,024 inputs. The sizes are synthetic. Repeated schema construction matters here. An app that constructs one small enum at startup can see a much smaller effect.

V4 picked `getEnumValues` from the profile and replaced repeated numeric list searches with a set. No source patch or function name was supplied. The program output is a checksum. The study also replays calls and runs the project's tests in a separate checkout.

## Reproduce

From a built Fast Anything checkout, use Node 26, Git and npm. The default scratch directory is `target/v4lab`. Start with a new directory or reuse a matching corpus checkout. These commands fetch the pinned source and test dependencies. Only run workloads you trust.

```sh
git clone --branch v4.1.12 --depth 1 --config core.autocrlf=false https://github.com/colinhacks/zod.git target/v4lab/r/zod
node -e "const fs=require('node:fs'); fs.mkdirSync('target/v4lab/upstream-tools',{recursive:true}); fs.copyFileSync('scripts/qa/corpus/upstream-tools.json','target/v4lab/upstream-tools/package.json',fs.constants.COPYFILE_EXCL)"
npm install --prefix target/v4lab/upstream-tools --ignore-scripts --no-fund --no-audit
node scripts/qa/feats/zod/reproduce.mjs
```

The runner verifies the commit, the tracked tree, the source files and the workload. It creates a fresh session in `target/feats/zod-lab/study-*`. It uses `optimize --no-infer --native --budget 6m --limit 2 --runs 11` with the workload command. It expects one built-in edit and a measured win. An inconclusive run remains in the study directory.

## Checks

- Eleven measured runs per group include Node startup and the TypeScript loader. The unchanged control is measured again.
- The saved trial compares stdout exactly. Replay used 28 recorded calls and eight generated cases and detected three planted faults.
- The [upstream checker](../../corpus/check-upstream.mjs) verifies hashes before checking the original and the measured edit. The archived run passed 766 classic tests across 67 files on each version. The 11 TypeScript declaration files matched.
- [The separate comparison](compare.mjs) checked ordered enum values for 4,100 cases and compared 49,184 validation results, including the error details. It covers duplicate values, signed zero, numeric keys, NaN and null-prototype objects. The generated inputs do not cover every JavaScript object.

The runner does not apply or publish a change. Keep local session files private. The public data contains selected measurements and digests only.
