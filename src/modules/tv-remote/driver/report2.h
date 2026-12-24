/* Protocol-only experiment for the measured G9N9N 011B Report Reference
 * 02 01. No OS calls, allocation, input injection or driver attachment. */
#ifndef TV_REMOTE_REPORT2_H
#define TV_REMOTE_REPORT2_H

#include <stdint.h>
#include <stddef.h>

/* Accept GATT values, not HID buffers. An absent value is NOT a release.
 * report_id and report_type must be supplied by the verified source.
 * A failed conversion leaves the caller's destination untouched. */
static int tvr_report2_to_hid(uint8_t report_id, uint8_t report_type,
                              const uint8_t *value, size_t size,
                              uint8_t *out, size_t capacity)
{
    if (report_id != 2 || report_type != 1 || !value || !out || capacity < 4 ||
        (size != 2 && size != 3) || (size == 3 && value[2] != 0)) return 0;

    const uint8_t lo = value[0], hi = value[1];
    switch (((unsigned)hi << 8) | lo) {
        case 0: /* explicit release */
        case 0x41: case 0x42: case 0x43: case 0x44: case 0x45:
        case 0x224: case 0x223: case 0xe2: case 0xe9: case 0xea:
        case 0x77: case 0x78: case 0x19e: case 0x189: break;
        default: return 0;
    }
    out[0] = 2;
    out[1] = lo;
    out[2] = hi;
    out[3] = 0;
    return 1;
}

#endif
