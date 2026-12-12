export const square = (n: number): number => n * n;

export const cube = function (n: number) {
  return n * square(n);
};

export default function total(values: number[]): number {
  let sum = 0;
  for (const v of values) {
    sum += cube(v);
  }
  return sum;
}

export const helpers = {
  double(n: number) {
    return n * 2;
  },
  half: (n: number) => n / 2,
};

function outer() {
  function inner() {
    return square(2);
  }
  const arrow = () => inner();
  return arrow();
}
