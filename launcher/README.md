# Fast Anything

Find what is slow in a real command, test a fix in a private copy and ship a verified patch.

```sh
cargo install fast-anything
fast-anything --help
```

This crate is a small launcher. Fast Anything 3 ships on npm, and the `fast-anything` command installed here runs
[`@el4cteo/fast-anything`](https://www.npmjs.com/package/@el4cteo/fast-anything) at the same version through `npx`.
It needs [Node](https://nodejs.org) 24.14 or newer. The first run downloads the package.

With Node already installed you can skip Cargo:

```sh
npm install -g @el4cteo/fast-anything
```

Documentation: [github.com/EL4CTEO/fast-anything](https://github.com/EL4CTEO/fast-anything)

Licensed under MIT or Apache-2.0.
