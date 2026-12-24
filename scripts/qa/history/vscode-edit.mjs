// This path handles plain progress rows with at most one overwrite per line.
// Keep the original routine for regex replacement tokens, Unicode line
// separators, repeated carriage returns and pending trailing returns.
export function candidate(text) {
  const marker = '\twhile (txt.search(/\\r[^$]/g) > -1) {';
  if (text.split(marker).length !== 2) throw new Error('Unknown source shape');
  const body = [
    '\tif (txt.includes("\\r") && !/[$\\u2028\\u2029]/.test(txt)) {',
    '\t\tconst rows = txt.split("\\n");',
    '\t\tlet simple = true;',
    '\t\tfor (let i = 0; i < rows.length; i++) {',
    '\t\t\tconst row = rows[i];',
    '\t\t\tconst at = row.indexOf("\\r");',
    '\t\t\tif (at < 0) { continue; }',
    '\t\t\tif (at === row.length - 1 || at !== row.lastIndexOf("\\r")) {',
    '\t\t\t\tsimple = false;',
    '\t\t\t\tbreak;',
    '\t\t\t}',
    '\t\t\tconst suffix = row.slice(at + 1);',
    '\t\t\trows[i] = suffix + row.slice(suffix.length, at);',
    '\t\t}',
    '\t\tif (simple) { return rows.join("\\n"); }',
    '\t}',
  ].join('\n');
  return text.replace(marker, () => body + '\n' + marker);
}
