# CUDA device buffer saving

`cudaSavings` offers one rewrite, `cuda-buffer`. It applies when a program uploads the same host bytes into two device inputs and a kernel only reads them. The second declaration, allocation, upload and free are removed, and the kernel receives the first pointer twice.

For an input of `B` bytes the rewrite saves

- `B` bytes of device memory while the buffers are alive
- `B` bytes of host-to-device transfer on each pass
- one `cudaMalloc` and one `cudaFree` on each pass

The kernel does the same arithmetic as before.

## Example

`examples/v4-gpu` processes 2^23 integers for 32 rounds. The original holds three 32 MiB buffers and uploads 64 MiB per round. The rewritten program holds two buffers and uploads 32 MiB. Every element of every round is validated on the host and a checksum is printed.

```sh
nvcc -O2 app.cu -o blend.exe
./blend.exe
```

The output name ends in `.exe` so that one configuration works on Windows and Linux.

## What the rule requires

- Both buffers are `int *` or `unsigned *` locals declared on their own lines
- Each is allocated, uploaded and freed once through the same error wrapper
- The wrapper does nothing when the status is `cudaSuccess`
- The two uploads are adjacent and use the same source and the same size expression
- The source is a plain name, or `name.data()` of a `std::vector` of integers
- Only allocations and uploads run from the first allocation to the second upload
- The code from the declarations to the last free has no braces or control flow
- Neither buffer is named anywhere else outside the kernel
- The kernel has two `const` inputs, one output and an `int` bound
- The kernel body is one guarded assignment at the linear thread index, built from integer operators without casts or calls

Macros, headers outside a short standard list, streams, asynchronous calls, threads and `volatile` make the whole file ineligible.

## Why one pointer is enough

Both buffers hold the same bytes after the adjacent uploads. Neither has an alias or a later write, so they stay equal until the launch. Two `__restrict__` parameters may receive the same pointer when the object they refer to is not modified. The `const` pointee types and the restricted kernel body establish that.

## What can differ

A program that ran out of device memory may now finish. Device addresses and the free memory seen by external tools change. A program that already has undefined behavior, such as writing past the end of another buffer, can behave differently because the allocation layout changes.

## Limits

This is a text matcher for one program shape, not a C++ front end. It declines many safe programs, including kernels with floating point data, shared declarations, `cudaMalloc` without a wrapper and uploads separated by other work. It reports at most one pair each time.

A match is only a candidate. Keep it after the output comparison and timing pass on the target GPU. The size of any speedup depends on transfer bandwidth, allocation cost and how much of the run is spent elsewhere.
