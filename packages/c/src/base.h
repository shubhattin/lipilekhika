/* The types and helpers that everything else uses: texts, memory, UTF-8. */
#ifndef LIPI_BASE_H
#define LIPI_BASE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "lipilekhika.h"

/* Other allocation functions: define all three */
#ifndef LIPI_MALLOC
#include <stdlib.h>
#define LIPI_MALLOC(size) malloc(size)
#define LIPI_REALLOC(block, size) realloc(block, size)
#define LIPI_FREE(block) free(block)
#endif

#if defined(__GNUC__) || defined(__clang__)
#define LIPI_INLINE static inline __attribute__((always_inline))
#define LIPI_COLD static __attribute__((noinline, cold))
#define LIPI_NOINLINE static __attribute__((noinline))
#define LIPI_LIKELY(condition) __builtin_expect(!!(condition), 1)
#define LIPI_UNLIKELY(condition) __builtin_expect(!!(condition), 0)
#elif defined(_MSC_VER)
#define LIPI_INLINE static __forceinline
#define LIPI_COLD static __declspec(noinline)
#define LIPI_NOINLINE static __declspec(noinline)
#define LIPI_LIKELY(condition) (condition)
#define LIPI_UNLIKELY(condition) (condition)
#else
#define LIPI_INLINE static inline
#define LIPI_COLD static
#define LIPI_NOINLINE static
#define LIPI_LIKELY(condition) (condition)
#define LIPI_UNLIKELY(condition) (condition)
#endif

/* A pointer that is set once, by whichever thread is first: everything before the store is seen by a
 * thread that loads it. (C11 atomics are still experimental in MSVC.) */
#if defined(_MSC_VER) && !defined(__clang__)
#include <intrin.h>
LIPI_INLINE void *lipi_load_once(void *volatile *slot) {
  return _InterlockedCompareExchangePointer(slot, NULL, NULL);
}
/** Returns the value that is in the slot then: `value`, or the one of the thread that was first */
LIPI_INLINE void *lipi_store_once(void *volatile *slot, void *value) {
  void *first = _InterlockedCompareExchangePointer(slot, value, NULL);
  return first != NULL ? first : value;
}
#else
LIPI_INLINE void *lipi_load_once(void *volatile *slot) {
  return __atomic_load_n(slot, __ATOMIC_ACQUIRE);
}
/** Returns the value that is in the slot then: `value`, or the one of the thread that was first */
LIPI_INLINE void *lipi_store_once(void *volatile *slot, void *value) {
  void *first = NULL;
  return __atomic_compare_exchange_n(slot, &first, value, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)
             ? value
             : first;
}
#endif

/* ---- Texts ---- */

/** A text that is not owned (and not NUL-terminated) */
typedef struct lipi_str {
  const char *data;
  size_t len;
} lipi_str;

LIPI_INLINE lipi_str lipi_str_of(const char *data, size_t len) {
  lipi_str text;
  text.data = data;
  text.len = len;
  return text;
}

LIPI_INLINE bool lipi_str_eq(lipi_str a, lipi_str b) {
  return a.len == b.len && (a.len == 0 || memcmp(a.data, b.data, a.len) == 0);
}

LIPI_INLINE bool lipi_str_starts_with(lipi_str text, lipi_str start) {
  return text.len >= start.len && (start.len == 0 || memcmp(text.data, start.data, start.len) == 0);
}

/** The order of the bytes, which is the one of the code points too */
static int lipi_str_cmp(lipi_str a, lipi_str b) {
  size_t len = a.len < b.len ? a.len : b.len;
  int order = len == 0 ? 0 : memcmp(a.data, b.data, len);
  return order != 0 ? order : (a.len > b.len) - (a.len < b.len);
}

static bool lipi_str_is(lipi_str text, const char *literal) {
  return lipi_str_eq(text, lipi_str_of(literal, strlen(literal)));
}

/* ---- Characters ---- */

/** Code points, and two values that are none and that no lookup finds */
#define LIPI_END 0xFFFFFFFFu
#define LIPI_INVALID 0xFFFFFFFEu

#define LIPI_ZWNJ 0x200Cu
#define LIPI_ZWJ 0x200Du
#define LIPI_REPLACEMENT 0xFFFDu

LIPI_INLINE size_t lipi_utf8_len(uint32_t c) {
  return c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
}

/** Writes a code point, returns its length */
static size_t lipi_utf8_put(char *at, uint32_t c) {
  size_t len = lipi_utf8_len(c);
  if (len == 1) {
    at[0] = (char)c;
    return 1;
  }
  static const uint8_t FIRST[5] = {0, 0, 0xC0, 0xE0, 0xF0};
  for (size_t i = len - 1; i > 0; i--) {
    at[i] = (char)(0x80 | (c & 0x3F));
    c >>= 6;
  }
  at[0] = (char)(FIRST[len] | c);
  return len;
}

/** See `lipi_utf8_at`, for a byte that is not ASCII */
LIPI_NOINLINE uint32_t lipi_utf8_at_multi(const char *data, size_t len, size_t pos) {
  const uint8_t *s = (const uint8_t *)data + pos;
  size_t left = len - pos;
  uint32_t a = s[0];
  if (a >= 0xE0 && a < 0xF0) {
    if (left < 3 || (s[1] & 0xC0) != 0x80 || (s[2] & 0xC0) != 0x80) return LIPI_INVALID;
    uint32_t c = (a & 0x0F) << 12 | (uint32_t)(s[1] & 0x3F) << 6 | (s[2] & 0x3F);
    return c < 0x800 || (c >= 0xD800 && c < 0xE000) ? LIPI_INVALID : c;
  }
  if (a >= 0xC2 && a < 0xE0) {
    if (left < 2 || (s[1] & 0xC0) != 0x80) return LIPI_INVALID;
    return (a & 0x1F) << 6 | (s[1] & 0x3F);
  }
  if (a >= 0xF0 && a < 0xF5) {
    if (left < 4 || (s[1] & 0xC0) != 0x80 || (s[2] & 0xC0) != 0x80 || (s[3] & 0xC0) != 0x80)
      return LIPI_INVALID;
    uint32_t c = (a & 0x07) << 18 | (uint32_t)(s[1] & 0x3F) << 12 | (uint32_t)(s[2] & 0x3F) << 6 |
                 (s[3] & 0x3F);
    return c < 0x10000 || c > 0x10FFFF ? LIPI_INVALID : c;
  }
  return LIPI_INVALID;
}

/**
 * The code point at `pos`. `LIPI_END` at the end of the text, `LIPI_INVALID` where it is not valid
 * UTF-8 (cut, overlong, a surrogate, above U+10FFFF).
 */
LIPI_INLINE uint32_t lipi_utf8_at(const char *data, size_t len, size_t pos) {
  if (pos >= len) return LIPI_END;
  uint8_t first = (uint8_t)data[pos];
  return LIPI_LIKELY(first < 0x80) ? first : lipi_utf8_at_multi(data, len, pos);
}

/** The last code point of a valid text, `LIPI_END` if it is empty */
static uint32_t lipi_utf8_last(const char *data, size_t len) {
  if (len == 0) return LIPI_END;
  size_t start = len - 1;
  while (start > 0 && ((uint8_t)data[start] & 0xC0) == 0x80) start--;
  return lipi_utf8_at(data, len, start);
}

static uint32_t lipi_str_at(lipi_str text, size_t pos) {
  return lipi_utf8_at(text.data, text.len, pos);
}

/** The code point of a text of one, else `LIPI_END` */
static uint32_t lipi_single_char(lipi_str text) {
  uint32_t c = lipi_str_at(text, 0);
  return c != LIPI_END && lipi_utf8_len(c) == text.len ? c : LIPI_END;
}

/** `text` without its last code point */
static lipi_str lipi_without_last(lipi_str text) {
  return lipi_str_of(text.data, text.len - lipi_utf8_len(lipi_utf8_last(text.data, text.len)));
}

static bool lipi_is_valid_utf8(const char *data, size_t len) {
  for (size_t pos = 0; pos < len;) {
    uint32_t c = lipi_utf8_at(data, len, pos);
    if (c == LIPI_INVALID) return false;
    pos += lipi_utf8_len(c);
  }
  return true;
}

/* ---- Memory ---- */

/** Memory that is freed all at once. The blocks are zeroed. */
typedef struct lipi_arena_chunk {
  struct lipi_arena_chunk *before;
  size_t used;
  size_t size;
} lipi_arena_chunk;

typedef struct lipi_arena {
  lipi_arena_chunk *last;
  /** An allocation failed: what was built is not complete */
  bool failed;
} lipi_arena;

#define LIPI_ALIGN 8
/** (a multiple of `LIPI_ALIGN`) */
#define LIPI_CHUNK_START ((sizeof(lipi_arena_chunk) + LIPI_ALIGN - 1) / LIPI_ALIGN * LIPI_ALIGN)
#ifndef LIPI_CHUNK_SIZE
#define LIPI_CHUNK_SIZE 8192
#endif

static void *lipi_arena_alloc(lipi_arena *arena, size_t size) {
  size = (size + LIPI_ALIGN - 1) / LIPI_ALIGN * LIPI_ALIGN;
  lipi_arena_chunk *chunk = arena->last;
  if (chunk == NULL || chunk->size - chunk->used < size) {
    size_t chunk_size = size > LIPI_CHUNK_SIZE ? size : LIPI_CHUNK_SIZE;
    chunk = (lipi_arena_chunk *)LIPI_MALLOC(LIPI_CHUNK_START + chunk_size);
    if (chunk == NULL) {
      arena->failed = true;
      return NULL;
    }
    chunk->before = arena->last;
    chunk->used = 0;
    chunk->size = chunk_size;
    arena->last = chunk;
  }
  char *block = (char *)chunk + LIPI_CHUNK_START + chunk->used;
  chunk->used += size;
  memset(block, 0, size);
  return block;
}

/** Gives back the end of the last block that was allocated */
static void lipi_arena_trim(lipi_arena *arena, const void *block, size_t size, size_t used) {
  if (block == NULL) return;
  size = (size + LIPI_ALIGN - 1) / LIPI_ALIGN * LIPI_ALIGN;
  used = (used + LIPI_ALIGN - 1) / LIPI_ALIGN * LIPI_ALIGN;
  lipi_arena_chunk *chunk = arena->last;
  const char *end = (const char *)chunk + LIPI_CHUNK_START + chunk->used;
  if ((const char *)block + size == end) chunk->used -= size - used;
}

#define LIPI_ARENA_ARRAY(arena, type, count) \
  ((type *)lipi_arena_alloc(arena, ((count) > 0 ? (count) : 1) * sizeof(type)))

static void lipi_arena_free(lipi_arena *arena) {
  lipi_arena_chunk *chunk = arena->last;
  while (chunk != NULL) {
    lipi_arena_chunk *before = chunk->before;
    LIPI_FREE(chunk);
    chunk = before;
  }
  arena->last = NULL;
}

/** Makes room for `needed` items in a growing array (`NULL` at first), false if there is no memory */
static bool lipi_grow(void **items, size_t *capacity, size_t needed, size_t item_size) {
  if (needed <= *capacity) return true;
  size_t size = *capacity + *capacity / 2;
  if (size < needed) size = needed;
  if (size < 16) size = 16;
  if (size > SIZE_MAX / 2 / item_size) return false;
  void *grown = LIPI_REALLOC(*items, size * item_size);
  if (grown == NULL) return false;
  *items = grown;
  *capacity = size;
  return true;
}

#endif
