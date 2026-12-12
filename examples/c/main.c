#include <stdio.h>
#include <stdint.h>
uint64_t mix(uint64_t seed, int n) {
    for (int i=0; i<n; i++) seed = (seed ^ (seed >> 11)) * 1099511628211ULL;
    return seed;
}
int main(void) {
    printf("%llu\n", (unsigned long long)mix(123, 90000000));
    return 0;
}
