/* The library with the allocator of the memory tests */
#include "guard_alloc.h"

#define LIPI_MALLOC(size) guard_malloc(size)
#define LIPI_REALLOC(block, size) guard_realloc(block, size)
#define LIPI_FREE(block) guard_free(block)
#define LIPI_CHUNK_SIZE guard_chunk_size

#include "../src/lipilekhika.c"
