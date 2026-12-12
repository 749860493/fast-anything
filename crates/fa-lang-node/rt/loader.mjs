// fast-anything: the module loader used on Node versions without module.registerHooks.
// It runs on its own thread, rebuilds the source rewriter from the data it is given, and appends
// the same code the in-thread hook would. Not meant to be used by hand.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

let rewriter = null;

export async function initialize(data) {
  const require = createRequire(import.meta.url);
  rewriter = require("./wrap.cjs").makeRewriter(data);
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  try {
    if (rewriter && (result.format === "module" || result.format === "module-typescript") && result.source != null && url.startsWith("file:")) {
      const out = rewriter.transform(fileURLToPath(url), result.source, true);
      if (out !== null) return { ...result, source: out };
    }
  } catch {
    // keep the original source
  }
  return result;
}
