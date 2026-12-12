import assert from "node:assert/strict";
import {unique} from "./unique.ts";
assert.deepEqual(unique([3, 2, 1, 2]), [3,2,1]);
assert.deepEqual(unique([NaN, NaN, -0, 0]), [NaN, -0]);
assert.deepEqual(unique([]), []);
