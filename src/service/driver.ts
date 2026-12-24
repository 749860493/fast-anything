import { runService } from './index.js';

// Whole-workload evidence must contain no clocks, temporary paths, ports or server logs.
const control = new AbortController();
const cancel = () => control.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
try {
  const report = await runService(process.cwd(), {
    scenario: process.argv[2],
    supervised: process.argv[3] === '--supervised',
    signal: control.signal,
  });
  console.log('service-sha256 ' + report.checksum);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Service workload failed.');
  process.exitCode = control.signal.aborted ? 130 : 1;
}
