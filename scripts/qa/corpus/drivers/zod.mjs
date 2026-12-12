import * as z from './packages/zod/src/v4/index.ts';
const samples = [128, 512, 2048, 4096].map((size, group) => {
  const obj = {};
  for (let i = 0; i < size; i++) {
    const key = 'STATUS_' + group + '_' + i;
    obj[key] = i;
    obj[i] = key;
  }
  return obj;
});
let checksum = 0;
for (let round = 0; round < 32; round++)
  for (const values of samples) {
    const schema = z.enum(values);
    for (const x of [0, 11, 127, 254, 1024, 3100, 'STATUS_0_0', -1])
      checksum = (checksum * 31 + Number(schema.safeParse(x).success)) >>> 0;
  }
console.log(JSON.stringify({ schemas: 128, checksum }));
