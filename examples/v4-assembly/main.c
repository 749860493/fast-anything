#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>

extern uint32_t flag_count(uint32_t mask);

int main(void) {
    if (getenv("FAST_ANYTHING_MODE") != NULL) {
        uint32_t mask;
        if (scanf("%" SCNu32, &mask) != 1) return 1;
        printf("%" PRIu32 "\n", flag_count(mask));
        return 0;
    }
    uint64_t enabled = 0;
    for (uint32_t mask = 0; mask < (1u << 22); ++mask) {
        enabled += flag_count(mask);
    }
    printf("%" PRIu64 "\n", enabled);
    return 0;
}
