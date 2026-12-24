# Reading process I/O counts

A completed command can report bytes read and bytes written. Both counts cover the run up to the process accounting check at exit. Compare runs on the same platform with similar inputs, cache state and output settings. A Windows transfer count and a Linux block count describe different work.

| Platform        | Scope                                                                  | Example                                                                                                            |
| --------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Windows         | Read and write transfers charged to the entire job                     | Sending a large response through a pipe contributes to the count even if the runner keeps only the last few bytes. |
| Linux           | Storage block I/O charged to the process and descendants it waited for | Reading a large file from the page cache can add zero block reads.                                                 |
| Other platforms | Unavailable                                                            | The I/O field is absent.                                                                                           |

## Windows job transfers

The runner requests [basic and I/O accounting](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_and_io_accounting_information) together when it reads CPU time. The job includes active processes and those that already exited. The [read and write counters](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-io_counters) cover file, pipe, network and device transfers. Windows tracks other operations separately. The runner omits those operations. These totals alone cannot identify disk traffic.

## Linux block I/O

The existing `wait4` call returns `ru_inblock` and `ru_oublock`. Linux derives these from [task I/O counters in 512-byte units](https://codebrowser.dev/linux/linux/include/linux/task_io_accounting_ops.h.html#18). Multiplying by 512 recovers approximate storage bytes at that granularity. Orphaned descendants are outside the leader’s usage. Pipes and network transfers do not directly add storage blocks. A write can be charged before it reaches the device, and [canceled writes](https://man7.org/linux/man-pages/man5/proc_pid_io.5.html) can still appear in the total.

An all-zero result can also occur on kernels built without task I/O accounting. When both counts are zero the runner checks once for [the corresponding kernel interface](https://codebrowser.dev/linux/linux/fs/proc/base.c.html#3392), `/proc/self/io`. If the interface is missing or hidden, the runner treats the zero result as unavailable.

## Programmatic access

`fa_sys::proc::Completed.io` is an `Option<Io>` alongside `sample`. The two `u64` fields are `read_bytes` and `write_bytes`. Preserve `None` when accounting fails, the platform lacks support or conversion fails. A measured zero is a valid observation.

Run `cargo test -p fa-sys --lib proc::tests::io_` to check accounting on the current system.
