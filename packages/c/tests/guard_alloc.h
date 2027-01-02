/*
 * A hardened allocator for the memory tests, in every kind of build (the sanitizers need a build of
 * their own, and are not on every platform):
 *
 * - Each block ends at a page that can not be accessed: reading or writing past it crashes at once.
 *   (Blocks start at a multiple of 8. The up to 7 bytes this leaves are checked when it is freed.)
 * - What is before it has a pattern, which is checked when it is freed.
 * - A freed block can not be accessed any more, and its memory is never used again. A block that grows
 *   is always moved, so that old pointers to it crash too.
 * - New memory is filled with 0xAA, so that reading it before it is written shows.
 * - Freeing twice, or what is not a block, and blocks that are never freed are found.
 *
 * What it finds is printed as `guard: ...`, and ends the program.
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

/** A copy of some bytes that ends exactly at the page which can not be accessed, for texts */
char *guard_copy(const void *bytes, size_t size);

/** Lets `count` more allocations work, then one fails. Negative: none fails. */
void guard_fail_after(long count);
/** Whether the allocation that the last `guard_fail_after(count)` is about has failed */
int guard_has_failed(void);

/** The blocks that are not freed */
size_t guard_live_blocks(void);

/** The size of the memory that the library divides for its data. `0`: every part is a block of its own,
 * so that what is written past it is found too (slower). */
extern size_t guard_chunk_size;

/** Prints a bad access and ends the program with an error, in place of a crash */
void guard_catch_bad_access(void);

#ifdef __cplusplus
}
#endif

#endif
