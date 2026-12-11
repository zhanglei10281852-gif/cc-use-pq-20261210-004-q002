#define _POSIX_C_SOURCE 200809L
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>

/* Older build of the same controller family: same guard names, different code
 * layout and therefore a different GNU build-id. Used only as the vendor's
 * old-build supplement package in tests/acceptance. */

__attribute__((noinline)) static int power_guard(int current) {
    return current > 90;
}

__attribute__((noinline)) static int insulation_guard(int resistance) {
    return resistance <= 40;
}

int main(void) {
    printf("OLD %d %d\n", power_guard(95), insulation_guard(30));
    return 0;
}
