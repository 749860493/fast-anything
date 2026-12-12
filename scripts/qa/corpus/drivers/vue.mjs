globalThis.__DEV__ = false;
const { normalizeClass, normalizeStyle, stringifyStyle } =
  await import('./packages/shared/src/normalizeProp.ts');
const rows = Array.from({ length: 500 }, (_, i) => ({
  cls: ['card', { 'card--muted': i % 3 === 0, active: i % 5 === 0 }, ['row', 'row-' + (i % 12)]],
  style: [
    'color: var(--color-' + (i % 7) + '); margin-left: ' + (i % 24) + 'px; opacity: .8',
    { fontWeight: i % 2 ? 500 : 700 },
  ],
}));
let checksum = 0;
for (let page = 0; page < 170; page++)
  for (const row of rows) {
    const result = normalizeClass(row.cls) + ' ' + stringifyStyle(normalizeStyle(row.style));
    checksum = (Math.imul(checksum, 31) + result.length) >>> 0;
  }
console.log(checksum);
