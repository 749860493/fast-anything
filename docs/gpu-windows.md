# Windows GPU measurements

The sampler follows the process Fast Anything launched. Run the GPU executable directly for process-level results. A launcher that delegates GPU work to a child can leave both readings unavailable. For Linux, see [DRM client measurements](gpu-linux.md).

* **GPU engine time** adds the process's cumulative running time on the sampled Windows graphics engines. The monitor excludes software adapters. Two engines can run in parallel, so this sum can exceed elapsed time. It can include driver and runtime work outside the kernel you timed with CUDA events.
* **Peak dedicated video memory** is the largest sum observed across discrete adapters in a single poll. The driver can charge context and buffer overhead to the process. The sampler excludes shared system memory.
* **Samples** counts polls with a positive time or memory reading. A cumulative clock may still be positive while the GPU is idle.

The monitor holds a read-only process handle, enumerates adapters and reads WDDM counters directly. No vendor utility or administrator access is required. The Windows SDK exposes the [process node](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/d3dkmthk/ns-d3dkmthk-d3dkmt_querystatistics_process_node_information) and [process memory group](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/d3dkmthk/ns-d3dkmthk-d3dkmt_querystatistics_process_segment_group_information) records but marks them reserved for system use. Support depends on the Windows and driver versions. The sampler treats the engine clock as 100 ns ticks, checked against the Windows GPU Engine running-time counter on WDDM.

A missing reading means the sampler could not establish a positive value. A process can release its GPU context before the next poll. The monitor retains observations made before teardown, discards engine time on a counter reset and rejects a changed adapter configuration at the end of the run. Short bursts and allocations between polls can go unseen. Use repeated runs with sustained GPU work before interpreting a difference as savings.

## Local validation

On a GeForce RTX 3050 using WDDM, a CUDA 13.5 test increased its allocation from 64 MiB to 192 MiB. The observed peaks rose from 139,141,120 to 273,358,848 bytes, exactly 128 MiB apart. A separate idle process had no GPU reading during the same test. The [small CUDA example](../examples/cuda/app.cu) produced only two positive samples per run and sometimes finished without a time reading.
