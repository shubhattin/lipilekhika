/*
 * The WebAssembly build: the library with the exports of the Rust one (`packages/js/wasm`), so that the
 * same JS can load either. `./build.sh` makes it, as C and as C++.
 *
 * The texts go through two buffers in the linear memory that JS reads and writes, in UTF-16 like the
 * strings of JS: nothing is converted. Nothing is imported.
 */
#include <stddef.h>
#include <stdint.h>

/* ---- The allocator: a free list per power of two, over `memory.grow` ---- */

/*
 * The library allocates the output of a call, a few short lived lists, and the data of the scripts,
 * which is kept. For that this is as good as the allocator of the libc, in a tenth of its code. A freed
 * block is only used again for the same size class, blocks are never merged or given back (a WASM memory
 * can not shrink). Before each block is its class.
 */
#define PAGE 65536u
#define HEADER 8u

extern unsigned char __heap_base;
static void *free_blocks[32];
static uintptr_t next_unused, memory_end;

static void wasm_free(void *block) {
  if (block == NULL) return;
  uint32_t size_class = *(uint32_t *)((uintptr_t)block - HEADER);
  *(void **)block = free_blocks[size_class];
  free_blocks[size_class] = block;
}

static void *wasm_malloc(size_t size) {
  if (size > 0x7FFFFFF0u) return NULL;
  uint32_t size_class = 32 - (uint32_t)__builtin_clz((uint32_t)(size + HEADER + 15) - 1);
  void *block = free_blocks[size_class];
  if (block != NULL) {
    free_blocks[size_class] = *(void **)block;
    return block;
  }
  if (next_unused == 0) {
    next_unused = ((uintptr_t)&__heap_base + 7) & ~(uintptr_t)7;
    memory_end = __builtin_wasm_memory_size(0) * PAGE;
  }
  uint64_t end = (uint64_t)next_unused + ((uint64_t)1 << size_class);
  if (end > 0xFFFF0000u) return NULL;
  if (end > memory_end) {
    size_t pages = ((uintptr_t)end - memory_end + PAGE - 1) / PAGE;
    if (__builtin_wasm_memory_grow(0, pages) == (size_t)-1) return NULL;
    memory_end += pages * PAGE;
  }
  uintptr_t start = next_unused;
  next_unused = (uintptr_t)end;
  *(uint32_t *)start = size_class;
  return (void *)(start + HEADER);
}

static void *wasm_realloc(void *block, size_t size) {
  if (block == NULL) return wasm_malloc(size);
  size_t room = ((size_t)1 << *(uint32_t *)((uintptr_t)block - HEADER)) - HEADER;
  if (size <= room) return block;
  void *grown = wasm_malloc(size);
  if (grown == NULL) return NULL;
  __builtin_memcpy(grown, block, room);
  wasm_free(block);
  return grown;
}

#define LIPI_MALLOC(size) wasm_malloc(size)
#define LIPI_REALLOC(block, size) wasm_realloc(block, size)
#define LIPI_FREE(block) wasm_free(block)
#define LIPI_NO_CLOCK

#include "../src/lipilekhika.c"

/* ---- The exports ---- */

#ifdef __cplusplus
#define EXPORT(name) extern "C" __attribute__((export_name(#name)))
#else
#define EXPORT(name) __attribute__((export_name(#name)))
#endif

static uint16_t *input;
static lipi_buffer16 output;

/** The address of the pointer to the output of the last call. It is always the same. */
EXPORT(output_address) uint16_t **wasm_output_address(void) { return &output.data; }

/** Makes the input buffer `size` UTF-16 units long and returns its address */
EXPORT(input_buffer) uint16_t *wasm_input_buffer(size_t size) {
  LIPI_FREE(input);
  input = size > SIZE_MAX / 4 ? NULL : (uint16_t *)LIPI_MALLOC((size + 1) * sizeof(uint16_t));
  if (input == NULL) __builtin_trap();
  return input;
}

/**
 * Transliterates the first `length` units of the input buffer. Returns the length of the output in units,
 * its address is at `output_address` until the next call. An error (an unknown script, no memory) traps.
 */
EXPORT(transliterate)
size_t wasm_transliterate(size_t length, uint32_t from, uint32_t to, uint32_t options) {
  if (lipi_transliterate_utf16(input, length, (lipi_script)from, (lipi_script)to, options,
                               &output) != LIPI_OK) {
    __builtin_trap();
  }
  return output.len;
}
