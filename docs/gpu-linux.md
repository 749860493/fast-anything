# Linux DRM client measurements

On Linux the sampler looks for `/dev/dri` descriptors held by the launched process. It keeps a handle to the process directory in procfs, reads only the kernel's `fdinfo` records and leaves the device files unopened. The [kernel DRM usage specification](https://docs.kernel.org/gpu/drm-usage-stats.html) defines the optional counters. Drivers that omit them, restricted procfs mounts and GPU work delegated to other processes may leave readings unavailable.

**GPU engine time** sums observed increases in nanoseconds for each DRM client and engine, converted to milliseconds. The first reading establishes a baseline. Duplicate descriptors count once per client and PCI device. A lower counter must catch up before the sampler counts more work. Closing a descriptor preserves the time already seen. A client seen only once supplies no time measurement. Cycle counts and engine capacity alone cannot establish elapsed engine time.

**Peak dedicated video memory** uses resident VRAM in bytes, KiB or MiB. Numbered VRAM regions are supported. On AMDGPU the legacy `drm-memory-vram` field is accepted when the resident field is absent. Shared system memory, GTT and requested buffer totals are excluded. When several clients report positive VRAM, the sampler only sums them if each reports zero shared VRAM.

**Samples** counts polls where an engine advances or a positive memory amount is observed. A shared client can include work submitted by another process holding the same descriptor. Use a command with its own GPU context. Very short workloads and allocations between polls can be missed.

For bounded polling, the sampler stops reporting if a process exceeds 512 file descriptors, 32 DRM descriptors per poll or 1,024 distinct client and engine pairs. It skips records over 16 KiB. Missing values carry no claim of zero cost or savings. [Windows GPU accounting](gpu-windows.md) has different counter semantics.
