/* Shared primitives: string slices, UTF-8 helpers, arena allocator, and atomics. */
#ifndef LIPI_BASE_H
#define LIPI_BASE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "lipilekhika.h"

/* Override all three macros to plug in a custom allocator. */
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
#define LIPI_LIKELY(cond) __builtin_expect(!!(cond), 1)
#define LIPI_UNLIKELY(cond) __builtin_expect(!!(cond), 0)
#elif defined(_MSC_VER)
#define LIPI_INLINE static __forceinline
#define LIPI_COLD static __declspec(noinline)
#define LIPI_NOINLINE static __declspec(noinline)
#define LIPI_LIKELY(cond) (cond)
#define LIPI_UNLIKELY(cond) (cond)
#else
#define LIPI_INLINE static inline
#define LIPI_COLD static
#define LIPI_NOINLINE static
#define LIPI_LIKELY(cond) (cond)
#define LIPI_UNLIKELY(cond) (cond)
#endif

/* Write-once atomic pointer (avoids MSVC's experimental <stdatomic.h>). */
#if defined(_MSC_VER) && !defined(__clang__)
#include <intrin.h>
LIPI_INLINE void *lipi_load_once(void *volatile *slot) {
  return _InterlockedCompareExchangePointer(slot, NULL, NULL);
}
LIPI_INLINE void *lipi_store_once(void *volatile *slot, void *value) {
  void *first = _InterlockedCompareExchangePointer(slot, value, NULL);
  return first != NULL ? first : value;
}
#else
LIPI_INLINE void *lipi_load_once(void *volatile *slot) {
  return __atomic_load_n(slot, __ATOMIC_ACQUIRE);
}
LIPI_INLINE void *lipi_store_once(void *volatile *slot, void *value) {
  void *first = NULL;
  return __atomic_compare_exchange_n(slot, &first, value, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)
             ? value
             : first;
}
#endif

/* ---- String slices (non-owning, not NUL-terminated) ---- */

typedef struct lipi_str {
  const char *data;
  size_t len;
} lipi_str;

LIPI_INLINE lipi_str lipi_str_of(const char *data, size_t len) {
  lipi_str s = {data, len};
  return s;
}

#define LIPI_STR_EMPTY lipi_str_of("", 0)

LIPI_INLINE bool lipi_str_eq(lipi_str a, lipi_str b) {
  return a.len == b.len && (a.len == 0 || memcmp(a.data, b.data, a.len) == 0);
}

LIPI_INLINE bool lipi_str_starts_with(lipi_str s, lipi_str prefix) {
  return s.len >= prefix.len && (prefix.len == 0 || memcmp(s.data, prefix.data, prefix.len) == 0);
}

static int lipi_str_cmp(lipi_str a, lipi_str b) {
  size_t len = a.len < b.len ? a.len : b.len;
  int cmp = len == 0 ? 0 : memcmp(a.data, b.data, len);
  return cmp != 0 ? cmp : (a.len > b.len) - (a.len < b.len);
}

static bool lipi_str_is(lipi_str s, const char *lit) {
  return lipi_str_eq(s, lipi_str_of(lit, strlen(lit)));
}

/* ---- UTF-8 & code points ---- */

/* Sentinel values that never match any valid Unicode scalar value. */
#define LIPI_END 0xFFFFFFFFu
#define LIPI_INVALID 0xFFFFFFFEu

#define LIPI_ZWNJ 0x200Cu
#define LIPI_ZWJ 0x200Du
#define LIPI_REPLACEMENT 0xFFFDu

LIPI_INLINE size_t lipi_utf8_len(uint32_t c) {
  return c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
}

/** Encodes `c` as UTF-8 into `dst` (must hold at least 4 bytes) and returns bytes written. */
static size_t lipi_utf8_put(char *dst, uint32_t c) {
  size_t len = lipi_utf8_len(c);
  if (len == 1) {
    dst[0] = (char)c;
    return 1;
  }
  static const uint8_t LEAD[5] = {0, 0, 0xC0, 0xE0, 0xF0};
  for (size_t i = len - 1; i > 0; i--) {
    dst[i] = (char)(0x80 | (c & 0x3F));
    c >>= 6;
  }
  dst[0] = (char)(LEAD[len] | c);
  return len;
}

/* Kept out-of-line so `lipi_utf8_at` inlines cleanly on the ASCII fast path. */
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

/** Decodes one UTF-8 scalar at `pos`, returning `LIPI_END` at EOF or `LIPI_INVALID` on bad UTF-8. */
LIPI_INLINE uint32_t lipi_utf8_at(const char *data, size_t len, size_t pos) {
  if (pos >= len) return LIPI_END;
  uint8_t first = (uint8_t)data[pos];
  return LIPI_LIKELY(first < 0x80) ? first : lipi_utf8_at_multi(data, len, pos);
}

/** Returns the last code point of valid UTF-8, or `LIPI_END` if empty. */
static uint32_t lipi_utf8_last(const char *data, size_t len) {
  if (len == 0) return LIPI_END;
  size_t pos = len - 1;
  while (pos > 0 && ((uint8_t)data[pos] & 0xC0) == 0x80) pos--;
  return lipi_utf8_at(data, len, pos);
}

LIPI_INLINE uint32_t lipi_str_at(lipi_str s, size_t pos) {
  return lipi_utf8_at(s.data, s.len, pos);
}

/** Returns the single code point of `s`, or `LIPI_END` if `s` has 0 or >1 code points. */
static uint32_t lipi_single_char(lipi_str s) {
  uint32_t c = lipi_str_at(s, 0);
  return c != LIPI_END && lipi_utf8_len(c) == s.len ? c : LIPI_END;
}

/** Returns `s` with its last code point removed (empty if already empty). */
static lipi_str lipi_without_last(lipi_str s) {
  if (s.len == 0) return s;
  return lipi_str_of(s.data, s.len - lipi_utf8_len(lipi_utf8_last(s.data, s.len)));
}

static bool lipi_is_valid_utf8(const char *data, size_t len) {
  for (size_t pos = 0; pos < len;) {
    uint32_t c = lipi_utf8_at(data, len, pos);
    if (c == LIPI_INVALID) return false;
    pos += lipi_utf8_len(c);
  }
  return true;
}

/* ---- Memory: zeroed alloc, arena, and growable arrays ---- */

static void *lipi_zalloc(size_t size) {
  void *p = LIPI_MALLOC(size);
  if (p != NULL) memset(p, 0, size);
  return p;
}

typedef struct lipi_arena_chunk {
  struct lipi_arena_chunk *prev;
  size_t used;
  size_t size;
} lipi_arena_chunk;

typedef struct lipi_arena {
  lipi_arena_chunk *last;
  bool failed;
} lipi_arena;

#define LIPI_ALIGN 8u
#define LIPI_ALIGN_UP(n) (((n) + LIPI_ALIGN - 1) & ~(size_t)(LIPI_ALIGN - 1))
#define LIPI_CHUNK_HDR LIPI_ALIGN_UP(sizeof(lipi_arena_chunk))
#ifndef LIPI_CHUNK_SIZE
#define LIPI_CHUNK_SIZE 8192
#endif

static void *lipi_arena_alloc(lipi_arena *arena, size_t size) {
  size = LIPI_ALIGN_UP(size);
  lipi_arena_chunk *chunk = arena->last;
  if (chunk == NULL || chunk->size - chunk->used < size) {
    size_t chunk_size = size > LIPI_CHUNK_SIZE ? size : LIPI_CHUNK_SIZE;
    chunk = (lipi_arena_chunk *)LIPI_MALLOC(LIPI_CHUNK_HDR + chunk_size);
    if (chunk == NULL) {
      arena->failed = true;
      return NULL;
    }
    chunk->prev = arena->last;
    chunk->used = 0;
    chunk->size = chunk_size;
    arena->last = chunk;
  }
  char *block = (char *)chunk + LIPI_CHUNK_HDR + chunk->used;
  chunk->used += size;
  memset(block, 0, size);
  return block;
}

/** Reclaims unused tail bytes of the most recently allocated block. */
static void lipi_arena_trim(lipi_arena *arena, const void *block, size_t size, size_t used) {
  if (block == NULL) return;
  size = LIPI_ALIGN_UP(size);
  used = LIPI_ALIGN_UP(used);
  lipi_arena_chunk *chunk = arena->last;
  if ((const char *)block + size == (const char *)chunk + LIPI_CHUNK_HDR + chunk->used) {
    chunk->used -= size - used;
  }
}

#define LIPI_ARENA_ARRAY(arena, type, count) \
  ((type *)lipi_arena_alloc(arena, ((count) > 0 ? (count) : 1) * sizeof(type)))

static void lipi_arena_free(lipi_arena *arena) {
  for (lipi_arena_chunk *chunk = arena->last; chunk != NULL;) {
    lipi_arena_chunk *prev = chunk->prev;
    LIPI_FREE(chunk);
    chunk = prev;
  }
  arena->last = NULL;
}

/** Reallocates `ptr` to hold at least `needed` elements (`needed > *cap`); returns NULL on OOM. */
static void *lipi_grow(void *ptr, size_t *cap, size_t needed, size_t elem_size) {
  size_t n = *cap + *cap / 2;
  if (n < needed) n = needed;
  if (n < 16) n = 16;
  if (n > SIZE_MAX / 2 / elem_size) return NULL;
  void *grown = LIPI_REALLOC(ptr, n * elem_size);
  if (grown != NULL) *cap = n;
  return grown;
}

#endif
