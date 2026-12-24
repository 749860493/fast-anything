/* fast-anything profiler for one run: force-included with -include, removed afterwards. */
#ifndef FAST_ANYTHING_PROF_H
#define FAST_ANYTHING_PROF_H
#ifdef __cplusplus
extern "C" {
#endif
typedef struct { int id; long long t; } fa_prof_frame;
fa_prof_frame fa_prof_enter(int id);
void fa_prof_exit(fa_prof_frame *f);
#ifdef __cplusplus
}
#endif
#if defined(__SYCL_DEVICE_ONLY__) || defined(__CUDA_ARCH__)
/* SYCL device code (icpx -fsycl): the device pass can't call host functions, and kernels run on the device anyway */
#define FA_PROF(id)
#elif defined(__cplusplus) && (defined(_MSC_VER) || defined(__CUDACC__))
struct FaProfScope {
    fa_prof_frame frame;
    explicit FaProfScope(int id) : frame(fa_prof_enter(id)) {}
    ~FaProfScope() { fa_prof_exit(&frame); }
};
#define FA_PROF(id) FaProfScope fa_prof_frame_(id)
#elif defined(_MSC_VER)
/* C under cl: the whole body runs in __try, so every return passes through __finally. */
#pragma warning(disable : 4715 4716)
#define FA_PROF_BEGIN(id) fa_prof_frame fa_prof_frame_ = fa_prof_enter(id); __try {
#define FA_PROF_END } __finally { fa_prof_exit(&fa_prof_frame_); }
#else
#define FA_PROF(id) __attribute__((cleanup(fa_prof_exit))) fa_prof_frame fa_prof_frame_ = fa_prof_enter(id)
#endif
#endif
