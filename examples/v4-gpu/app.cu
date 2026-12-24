#include <cuda_runtime.h>
#include <cstdio>
#include <cstdlib>
#include <vector>

static void check(cudaError_t status) {
    if (status != cudaSuccess) {
        std::fprintf(stderr, "%s\n", cudaGetErrorString(status));
        std::exit(1);
    }
}

// A general two-operand kernel. This caller uses one signal for both operands.
__global__ void blend(const int *__restrict__ left, const int *__restrict__ right,
                      int *__restrict__ out, int count) {
    const int i = blockIdx.x * blockDim.x + threadIdx.x;
    if (i < count) out[i] = left[i] * 3 + (right[i] >> 4);
}

int main() {
    const int count = 1 << 23;  // 32 MiB in each buffer
    const size_t bytes = count * sizeof(int);
    std::vector<int> input(count);
    std::vector<int> output(count);
    for (int i = 0; i < count; i++) input[i] = i % 1009;

    unsigned checksum = 0;
    for (int round = 0; round < 32; round++) {
        input[round] += 1;
        int *left = nullptr;
        int *right = nullptr;
        int *result = nullptr;
        check(cudaMalloc(&left, bytes));
        check(cudaMalloc(&right, bytes));
        check(cudaMalloc(&result, bytes));
        check(cudaMemcpy(left, input.data(), bytes, cudaMemcpyHostToDevice));
        check(cudaMemcpy(right, input.data(), bytes, cudaMemcpyHostToDevice));
        blend<<<(count + 255) / 256, 256>>>(left, right, result, count);
        check(cudaGetLastError());
        check(cudaMemcpy(output.data(), result, bytes, cudaMemcpyDeviceToHost));
        check(cudaFree(left));
        check(cudaFree(right));
        check(cudaFree(result));

        // Validate every element and fold it into the printed checksum.
        int wrong = 0;
        for (int i = 0; i < count; i++) {
            wrong |= output[i] ^ (input[i] * 3 + (input[i] >> 4));
            checksum += static_cast<unsigned>(output[i] ^ i);
        }
        if (wrong) return 2;
    }
    std::printf("%u\n", checksum);
    return 0;
}
