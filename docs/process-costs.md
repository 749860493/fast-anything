# Comparing workloads that start child processes

A command can divide work among several workers. A smaller peak for the largest worker can hide a larger total when the workers run together. Compare runs on the same operating system and check which processes each counter covers.

## Peak RAM and committed memory on Windows

The CLI can show two measurements for the same command. **Peak RAM (direct)** is the largest physical working set Windows reported for the process that Fast Anything launched. Its children are excluded. **Peak memory** is the peak commitment across the whole Windows job, including children. Windows can commit memory without keeping every page in physical RAM. Shared pages also affect the working set, so neither value needs to be larger.

Only the whole-job reading controls `--goal memory` and `--max-memory`. A smaller launcher cannot earn a win by shifting its allocations into another process. Launch the application directly when you need its own working set. A shell or package manager can be the direct process.

In full JSON, `resources.metrics.resident` and `timing.resources.resident` contain the direct measurements in bytes. Incomplete samples and systems without a reliable direct lifetime counter return `null`. Older sessions can omit this field. Memory goals always use `memory`.

## Timing and output

Wall time includes starting the command. The watcher records when the launched process exits, so waiting later does not lengthen the sample or excuse an exit past the deadline. Have launchers wait for their workers. Once the launcher exits, the runner drains its output and stops any remaining processes in the job or process group.

Each captured stream of a workload, server, driver or state command has a 256 MiB budget. The reader enforces it before writing to disk. A final burst over budget, a failed recording or pipes still open after the two-second drain period invalidate the observation, even if the command returned zero. The end of a long stream shown in a message can be shorter than its recorded file.

CPU savings require at least 50 ms of median CPU time in each of the reference, candidate and repeated reference groups. Shorter readings can still appear in diagnostics and per-run limits. For any resource objective, if elapsed control noise exceeds the slowdown allowance, the lower bound of the speed ratio must also clear that noise before the runner can confirm a saving.

## Windows

See the [per-run limits](limits.md) and [graphics scope](gpu-counters.md) before comparing different commands. A graphics sample under `resources.directGpu` excludes child processes. Only complete counters participate in a limit check or savings decision.

Fast Anything assigns the suspended command to a job, then resumes its primary thread using the handle returned at process creation. This avoids scanning every thread on the machine during each launch. It reads the job’s accounting after the command exits and its output pipes have been drained or closed.

- **Peak memory** uses [`PeakJobMemoryUsed`](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_extended_limit_information). This measures the highest concurrent memory commitment across the job. Two overlapping allocations contribute together. Sequential allocations can reuse the same capacity. [Committed pages](https://learn.microsoft.com/en-us/windows/win32/api/memoryapi/nf-memoryapi-virtualalloc) count even before the program touches them. The internal field `peak_rss_bytes` carries this Windows value despite its historical name.
- **Process count** uses [`TotalProcesses`](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_accounting_information). It includes the launched command, workers and helpers that already exited. A launcher or shell can therefore increase the count. CPU and transfer counters also cover the job.

The Windows regression test holds two 32 MiB commitments in separate processes. It first runs the workers sequentially, then uses a pipe handshake to keep both allocations alive together. In both runs the parent waits for both children to exit. The test checks that the job still reports three processes and that the concurrent peak is higher.

```sh
cargo test --locked -p fa-sys --lib windows_job_peak_and_process_count -- --nocapture
```

To measure local startup overhead on Windows, run the following test. It reports 31 launches of `cmd /D /S /C "exit /b 0"` and checks that every command succeeds in a single-process job.

```sh
cargo test --locked --release -p fa-sys --lib windows_short_command_overhead -- --ignored --nocapture --test-threads=1
```

## Linux and other Unix systems

The runner uses `wait4` on the launched program. CPU accounting includes descendants whose parents waited for them. On Linux, [peak RSS](https://man7.org/linux/man-pages/man2/getrusage.2.html) reflects the largest individual resident peak among those processes. The combined footprint of simultaneous workers can be higher. A reduction in that number alone cannot establish a reduction in total memory across workers.

On Linux the runner checks for children during existing wait timeouts, at most once per 100 ms. It samples up to 16 threads of the launched program and checks the first byte of each [thread’s child list](https://man7.org/linux/man-pages/man5/proc_tid_children.5.html). After observing a child it stops polling.

At exit, `waitid` with `WNOWAIT` keeps the leader’s PID reserved while the runner reads its `/proc/<pid>/stat`. Positive child page faults or CPU ticks identify work the leader waited for, even when a short-lived worker finished between polls. The exit timestamp precedes this read. The runner still uses `wait4` to collect the status and costs.

Either observation establishes a lower bound of two processes. The count stays unknown when neither finds evidence. An unwaited child, a helper with no recorded ticks or faults, or restricted procfs access can still hide work. Other Unix systems also report an unknown count.
