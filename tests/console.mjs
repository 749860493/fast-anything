import { PassThrough } from 'node:stream';
// Simulate a narrow terminal without launching a separate terminal emulator.
const input = new PassThrough();
input.isTTY = true;
input.setRawMode = function (value) {
  this.isRaw = value;
  return this;
};
Object.defineProperty(process, 'stdin', { value: input });
Object.defineProperty(process.stdout, 'isTTY', { value: true });
Object.defineProperty(process.stdout, 'columns', { value: 65 });
Object.defineProperty(process.stdout, 'rows', { value: 20 });
process.env.NO_COLOR = '1';
delete process.env.CI;
process.argv = [process.execPath, 'dist/cli.js', '--cwd', 'examples/python'];
let done = false;
const original = process.stdout.write.bind(process.stdout);
process.stdout.write = (s, ...args) => {
  if (!done && String(s).includes('Profile a workload')) {
    done = true;
    setTimeout(() => {
      input.write('\x1b[A');
      setTimeout(() => {
        input.write('\r');
        input.end();
      }, 50);
    }, 50);
  }
  return original(s, ...args);
};
await import('../dist/cli.js');
process.on('exit', () => {
  if (!done) process.exitCode = 2;
});
