/*
 * Guard-page allocator for cross-platform memory safety testing (runs in release builds too):
 *   - Every allocation ends at an inaccessible guard page (immediate crash on overrun).
 *   - Leading bytes and alignment padding are canary-filled and verified on free.
 *   - Freed pages are permanently quarantined (PROT_NONE / PAGE_NOACCESS); realloc always moves.
 *   - Detects double-free, invalid-free, leaks, and supports deterministic OOM injection.
 */
#ifndef LIPI_GUARD_ALLOC_H
#define LIPI_GUARD_ALLOC_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

void *guard_malloc(size_t size);
void *guard_realloc(void *block, size_t size);
void guard_free(void *block);

/** Copies `bytes` into an unaligned block ending directly against a guard page. */
char *guard_copy(const void *bytes, size_t size);

/** Succeeds `count` more allocations then fails the next (`count < 0` disables OOM injection). */
void guard_fail_after(long count);
int guard_has_failed(void);
size_t guard_live_blocks(void);

/** Arena chunk size (`0` gives each arena allocation its own guarded page). */
extern size_t guard_chunk_size;

/** Installs a fault handler that reports `guard: bad access` and exits cleanly. */
void guard_catch_bad_access(void);

#ifdef __cplusplus
}
#endif

#endif
