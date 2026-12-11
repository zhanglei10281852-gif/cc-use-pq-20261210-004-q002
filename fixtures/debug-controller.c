#define _POSIX_C_SOURCE 200809L
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Benign self-observation for the debug-evidence supplement scenario.
 * No input, external process, or device I/O. */

__attribute__((noinline)) static int power_guard(int current) {
    return current >= 120;
}

__attribute__((noinline)) static int power_sensor_read(int raw) {
    return raw * 2 + 1;
}

__attribute__((noinline)) static int insulation_guard(int resistance) {
    return resistance < 50;
}

static int print_own_code_mapping(uintptr_t probe) {
    FILE *maps = fopen("/proc/self/maps", "r");
    if (maps == NULL) {
        return 0;
    }
    char *line = NULL;
    size_t length = 0;
    int found = 0;
    while (getline(&line, &length, maps) >= 0) {
        uintptr_t start;
        uintptr_t end;
        uint64_t offset;
        char rights[5];
        int count = sscanf(line, "%" SCNxPTR "-%" SCNxPTR " %4s %" SCNx64,
                           &start, &end, rights, &offset);
        if (count == 4 && strchr(rights, 'x') != NULL && start <= probe && probe < end) {
            printf("M 10 %" PRIxPTR " %" PRIxPTR " %" PRIx64 "\n", start, end, offset);
            found = 1;
            break;
        }
    }
    free(line);
    fclose(maps);
    return found;
}

int main(void) {
    const uintptr_t power_pc = (uintptr_t)&power_guard;
    const uintptr_t sensor_pc = (uintptr_t)&power_sensor_read;
    const uintptr_t insulation_pc = (uintptr_t)&insulation_guard;
    printf("P %jd\n", (intmax_t)getpid());
    if (!print_own_code_mapping(power_pc)) {
        return 2;
    }
    if (power_guard(130) != 1 || power_sensor_read(10) != 21 || insulation_guard(40) != 1) {
        return 3;
    }
    /* Power channel observations inside the lookback window before seq 5 trip. */
    printf("S 22 %" PRIxPTR " 2\n", power_pc);
    printf("S 26 %" PRIxPTR " 2\n", sensor_pc);
    printf("S 30 %" PRIxPTR " 2\n", power_pc + 8);
    puts("T 32 2");
    puts("R 36 5");
    /* Insulation channel observations and a second, separately licensed downtime. */
    printf("S 52 %" PRIxPTR " 3\n", insulation_pc);
    printf("S 56 %" PRIxPTR " 3\n", insulation_pc + 8);
    puts("T 58 3");
    puts("R 62 9");
    return ferror(stdout) ? 5 : 0;
}
