import {unique} from "./unique.ts";
const ids = Array.from({length: 6400}, (_, i) => (i * 193) % 3000);
let checksum = 0;
for (let i=0;i<32;i++) checksum += unique(ids).length;
console.log(checksum);
