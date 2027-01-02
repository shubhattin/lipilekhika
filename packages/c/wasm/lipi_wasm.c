/*
 * Standalone WebAssembly wrapper matching the exports of `packages/js/wasm` (UTF-16 linear memory
 * buffers, zero host imports). Built as both C and C++ by `./wasm/build.sh`.
 */
#include <stddef.h>
#include <stdint.h>

/* ---- Minimal power-of-two segregated free-list allocator over `memory.grow` ---- */

#define WASM_PAGE 65536u
#define WASM_HEADER 8u

extern unsigned char __heap_base;
static void *free_blocks[32];
static uintptr_t next_unused, memory_end;

static void wasm_free(void *block) {
  if (block == NULL) return;
  uint32_t cls = *(uint32_t *)((uintptr_t)block - WASM_HEADER);
  *(void **)block = free_blocks[cls];
  free_blocks[cls] = block;
}

static void *wasm_malloc(size_t size) {
  if (size > 0x7FFFFFF0u) return NULL;
  size_t total = size + WASM_HEADER;
  if (total < 16) total = 16;
  uint32_t cls = 32 - (uint32_t)__builtin_clz((uint32_t)(total - 1));
  void *block = free_blocks[cls];
  if (block != NULL) {
    free_blocks[cls] = *(void **)block;
    return block;
  }
  if (next_unused == 0) {
    next_unused = ((uintptr_t)&__heap_base + 7) & ~(uintptr_t)7;
    memory_end = __builtin_wasm_memory_size(0) * WASM_PAGE;
  }
  uint64_t end = (uint64_t)next_unused + ((uint64_t)1 << cls);
  if (end > 0xFFFF0000u) return NULL;
  if (end > memory_end) {
    size_t pages = ((uintptr_t)end - memory_end + WASM_PAGE - 1) / WASM_PAGE;
    if (__builtin_wasm_memory_grow(0, pages) == (size_t)-1) return NULL;
    memory_end += pages * WASM_PAGE;
  }
  uintptr_t start = next_unused;
  next_unused = (uintptr_t)end;
  *(uint32_t *)start = cls;
  return (void *)(start + WASM_HEADER);
}

static void *wasm_realloc(void *block, size_t size) {
  if (block == NULL) return wasm_malloc(size);
  size_t room = ((size_t)1 << *(uint32_t *)((uintptr_t)block - WASM_HEADER)) - WASM_HEADER;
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

/* ---- Exports ---- */

#ifdef __cplusplus
#define EXPORT(name) extern "C" __attribute__((export_name(#name)))
#else
#define EXPORT(name) __attribute__((export_name(#name)))
#endif

static uint16_t *input;
static lipi_buffer16 output;

EXPORT(output_address) uint16_t **wasm_output_address(void) { return &output.data; }

EXPORT(input_buffer) uint16_t *wasm_input_buffer(size_t size) {
  LIPI_FREE(input);
  input = size > SIZE_MAX / 4 ? NULL : (uint16_t *)LIPI_MALLOC((size + 1) * sizeof(uint16_t));
  if (input == NULL) __builtin_trap();
  return input;
}

EXPORT(transliterate)
size_t wasm_transliterate(size_t length, uint32_t from, uint32_t to, uint32_t options) {
  if (lipi_transliterate_utf16(input, length, (lipi_script)from, (lipi_script)to, options,
                               &output) != LIPI_OK) {
    __builtin_trap();
  }
  return output.len;
}
