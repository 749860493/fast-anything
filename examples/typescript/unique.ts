export function unique(values: number[]): number[] {
  const keys: number[] = [];
  const output: number[] = [];
  for (const value of values) {
    if (keys.includes(value)) continue;
    keys.push(value);
    output.push(value);
  }
  return output;
}
