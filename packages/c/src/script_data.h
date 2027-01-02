/*
 * Script data decoder and lazy caches.
 *
 * `generated/script_data.h` embeds `script_data.txt` (same format as JS, Rust, and Go):
 *   lines 0..2     : Brahmic compression alphabet and two offset tables
 *   lines 3..26    : per-script data
 *   next lines     : shared delta-encoded typing maps
 *   last lines     : custom option rules
 *
 * Each script, typing map, and option table is decoded once on first use and cached.
 */
#ifndef LIPI_SCRIPT_DATA_H
#define LIPI_SCRIPT_DATA_H

#include "base.h"
#include "generated/names.h"
#include "generated/script_data.h"

/** Krama categories (matching encoded data values). Only Brahmic scripts assign kinds. */
typedef enum lipi_kind {
  LIPI_KIND_NONE = 0,
  LIPI_ANYA = 1,
  LIPI_VYANJANA = 2,
  LIPI_MATRA = 3,
  LIPI_SVARA = 4
} lipi_kind;

/* Fixed krama indices shared across all scripts. */
#define LIPI_KRAMA_OM 0
#define LIPI_KRAMA_SCHWA 1
#define LIPI_KRAMA_HALANT 49
#define LIPI_KRAMA_NUQTA 50
#define LIPI_KRAMAS 117

#define LIPI_FIRST_SCRIPT 3
#define LIPI_FIRST_TYPING_MAP (LIPI_FIRST_SCRIPT + LIPI_SCRIPTS)
#define LIPI_FIRST_OPTION (sizeof(LIPI_DATA) / sizeof(LIPI_DATA[0]) - LIPI_OPTIONS)
#define LIPI_TYPING_MAPS (LIPI_FIRST_OPTION - LIPI_FIRST_TYPING_MAP)

LIPI_INLINE lipi_kind lipi_kind_of_krama(int krama) {
  if (krama >= 1 && krama <= 44) return krama % 2 == 1 ? LIPI_SVARA : LIPI_MATRA;
  return krama >= 52 && krama <= 100 ? LIPI_VYANJANA : LIPI_KIND_NONE;
}

/** Sequence of krama indices (`-1` marks a prefix-only entry). */
typedef struct lipi_kramas {
  const int16_t *items;
  size_t len;
} lipi_kramas;

/** Single-element `lipi_kramas` pointing into static storage, or empty if `krama < 0`. */
LIPI_INLINE lipi_kramas lipi_one_krama(int krama) {
#define LIPI_TEN(n) n, n + 1, n + 2, n + 3, n + 4, n + 5, n + 6, n + 7, n + 8, n + 9
  static const int16_t ONE[120] = {LIPI_TEN(0),  LIPI_TEN(10), LIPI_TEN(20),  LIPI_TEN(30),
                                   LIPI_TEN(40), LIPI_TEN(50), LIPI_TEN(60),  LIPI_TEN(70),
                                   LIPI_TEN(80), LIPI_TEN(90), LIPI_TEN(100), LIPI_TEN(110)};
#undef LIPI_TEN
  lipi_kramas list = {NULL, 0};
  if (krama >= 0 && krama < 120) {
    list.items = &ONE[krama];
    list.len = 1;
  }
  return list;
}

/* ---- Character lookup table ---- */

#define LIPI_EMPTY 0xFFFF
#define LIPI_SKIP_CHAR 0xFFFE
/* Tag bit for direct single-char krama index (low 15 bits) instead of a map entry index. */
#define LIPI_DIRECT_KRAMA 0x8000

typedef struct lipi_char_value {
  uint32_t c;
  uint16_t value;
} lipi_char_value;

/** Direct-indexed for ASCII and the script's 128-codepoint block; linear scan for rare extras. */
typedef struct lipi_char_table {
  uint16_t ascii[128];
  uint16_t block[128];
  uint32_t block_id; /* code point >> 7 */
  size_t other_count;
  lipi_char_value *others;
} lipi_char_table;

LIPI_INLINE uint16_t lipi_char_get(const lipi_char_table *table, uint32_t c) {
  if (c < 128) return table->ascii[c];
  if (c >> 7 == table->block_id) return table->block[c & 127];
  for (size_t i = 0; i < table->other_count; i++)
    if (table->others[i].c == c) return table->others[i].value;
  return LIPI_EMPTY;
}

static void lipi_char_table_init(lipi_char_table *table, lipi_arena *arena, uint32_t block,
                                 size_t max_others) {
  memset(table->ascii, 0xFF, sizeof(table->ascii));
  memset(table->block, 0xFF, sizeof(table->block));
  table->block_id = block >> 7;
  table->other_count = 0;
  table->others = LIPI_ARENA_ARRAY(arena, lipi_char_value, max_others);
}

/** Inserts `(c, value)` if `c` is not already present (first insertion wins). */
static void lipi_char_add(lipi_char_table *table, uint32_t c, unsigned value) {
  if (lipi_char_get(table, c) != LIPI_EMPTY) return;
  if (c < 128) {
    table->ascii[c] = (uint16_t)value;
  } else if (c >> 7 == table->block_id) {
    table->block[c & 127] = (uint16_t)value;
  } else if (table->others != NULL) {
    table->others[table->other_count].c = c;
    table->others[table->other_count++].value = (uint16_t)value;
  }
}

/* ---- Prefix trie / text-to-krama map ---- */

typedef struct lipi_entry {
  lipi_str text;
  lipi_kramas krama;
  lipi_char_value *next; /* child transitions: (next code point -> child entry index) */
  uint16_t next_count;
  int16_t custom; /* index into `lipi_typing_map.customs`, or -1 */
  uint8_t kind;
  bool has_krama;  /* entry explicitly defines `krama` (vs falling back to matching krama text) */
  bool has_output; /* produces output (not solely a prefix of longer keys) */
  bool is_fully_read; /* `has_krama` and contains no `-1` placeholder */
} lipi_entry;

#define LIPI_NO_ENTRY ((size_t)-1)

LIPI_INLINE size_t lipi_entry_next(const lipi_entry *entry, uint32_t c) {
  for (size_t i = 0; i < entry->next_count; i++)
    if (entry->next[i].c == c) return entry->next[i].value;
  return LIPI_NO_ENTRY;
}

LIPI_INLINE int lipi_entry_krama(const lipi_entry *entry) {
  return entry->has_krama && entry->krama.len == 1 ? entry->krama.items[0] : -1;
}

typedef struct lipi_map {
  lipi_entry *entries; /* sorted lexicographically by `text` */
  size_t count;
  lipi_char_table
      chars; /* first char -> entry index, `LIPI_DIRECT_KRAMA | k`, or `LIPI_SKIP_CHAR` */
} lipi_map;

/** Binary search on sorted `entries`; sets `*found` and returns index or insertion point. */
static size_t lipi_search(const lipi_entry *entries, size_t count, lipi_str text, bool *found) {
  size_t lo = 0, hi = count;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    int cmp = lipi_str_cmp(entries[mid].text, text);
    if (cmp == 0) {
      *found = true;
      return mid;
    }
    if (cmp < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  *found = false;
  return lo;
}

static size_t lipi_map_find(const lipi_map *map, lipi_str text) {
  bool found;
  size_t idx = lipi_search(map->entries, map->count, text, &found);
  return found ? idx : LIPI_NO_ENTRY;
}

static size_t lipi_map_find_two(const lipi_map *map, uint32_t first, uint32_t second) {
  size_t idx = lipi_char_get(&map->chars, first);
  return idx < LIPI_DIRECT_KRAMA ? lipi_entry_next(&map->entries[idx], second) : LIPI_NO_ENTRY;
}

typedef struct lipi_custom_char {
  lipi_str text;
  lipi_kind kind;
  int key; /* index into typing map entries, or -1 */
} lipi_custom_char;

typedef struct lipi_typing_map {
  lipi_map map;
  lipi_custom_char *customs;
  size_t custom_count;
  lipi_arena arena;
} lipi_typing_map;

/* ---- Action table for the fast transliteration loop ---- */

/*
 * Packs per-character fast-path metadata into one 64-bit word (`lipi_action`):
 *   bits  0..15 : bitmask of character classes that can extend this token into a longer match
 *   bit  16     : `LIPI_SLOW` (bail out to general `step`)
 *   bit  17     : `LIPI_IS_ASCII_DIGIT` (bail out when native numerals are off)
 *   bits 20..27 : output krama index (or `LIPI_FIRST_COPY + ascii`)
 *   bit  28     : `LIPI_AFTER_VYANJANA` (token is a vyanjana; selects second krama table half)
 *   bits 32..47 : this character's own continuation class bit
 */
typedef uint64_t lipi_action;

#define LIPI_NO_INDEX 256
#define LIPI_CLASSES 15
#define LIPI_NO_INDEX_CLASS ((lipi_action)1 << LIPI_CLASSES)
#define LIPI_CLASS_SHIFT 32
#define LIPI_SLOW ((lipi_action)1 << 16)
#define LIPI_IS_ASCII_DIGIT ((lipi_action)1 << 17)
#define LIPI_ACTION_KRAMA_SHIFT 20
#define LIPI_FIRST_COPY 0x80
#define LIPI_AFTER_VYANJANA 0x100

/* Mask of constant UTF-8 bits across a 128-codepoint BMP block (U+0800..U+D7FF). */
#define LIPI_BLOCK_KEY_MASK 0xC0FEFFu

typedef struct lipi_usual_entry {
  lipi_action item;
  uint8_t next[2]; /* up to 2 continuation char indices (0 = none; NUL is always LIPI_SLOW) */
  uint16_t longer[2];
} lipi_usual_entry;

typedef struct lipi_usual_chars {
  lipi_action items[LIPI_NO_INDEX + 1]; /* 0..127 ASCII, 128..255 script block, 256 fallback */
  uint16_t entries[LIPI_NO_INDEX + 1];  /* map entry index for each char index */
  uint32_t block_id;                    /* code point >> 7, or UINT32_MAX if none */
  uint32_t block_key; /* expected UTF-8 bytes & LIPI_BLOCK_KEY_MASK, or UINT32_MAX */
  lipi_usual_entry *entry_items;
} lipi_usual_chars;

/* ---- Per-script decoded data ---- */

typedef struct lipi_script_data {
  lipi_script script;
  lipi_str name;
  bool is_brahmic;
  bool deletes_schwa;
  lipi_str halant;
  lipi_str nuqta;
  lipi_str joiner; /* halant for Brahmic scripts, schwa for romanizations */
  lipi_map map;
  size_t
      dead_consonant_sign; /* map index of sign written as consonant+halant (Tamil ம்), or NO_ENTRY */
  lipi_str krama_texts[LIPI_KRAMAS];
  lipi_char_table krama_chars;
  size_t typing_map; /* index into typing maps, or `LIPI_TYPING_MAPS` for Normal */
  lipi_arena arena;
  /* Lazily initialized per-script tables (write-once atomic pointers). */
  void *volatile usual_chars;
  void *volatile utf8_kramas;
  void *volatile utf16_kramas;
} lipi_script_data;

LIPI_INLINE lipi_str lipi_krama_text(const lipi_script_data *data, int krama) {
  return (unsigned)krama < LIPI_KRAMAS ? data->krama_texts[krama] : LIPI_STR_EMPTY;
}

LIPI_INLINE lipi_kind lipi_krama_kind(const lipi_script_data *data, int krama) {
  return data->is_brahmic ? lipi_kind_of_krama(krama) : LIPI_KIND_NONE;
}

LIPI_INLINE int lipi_krama_of_char(const lipi_script_data *data, uint32_t c) {
  uint16_t krama = lipi_char_get(&data->krama_chars, c);
  return krama == LIPI_EMPTY ? -1 : krama;
}

LIPI_INLINE bool lipi_is_halant(const lipi_script_data *data, uint32_t c) {
  return lipi_krama_of_char(data, c) == LIPI_KRAMA_HALANT;
}

/* ---- Text format parsing ---- */

static lipi_str lipi_items(lipi_str text) {
  if (text.len == 0) text.data = NULL;
  return text;
}

static bool lipi_next_item(lipi_str *rest, char sep, lipi_str *item) {
  if (rest->data == NULL) return false;
  const char *end = (const char *)memchr(rest->data, sep, rest->len);
  size_t len = end == NULL ? rest->len : (size_t)(end - rest->data);
  *item = lipi_str_of(rest->data, len);
  *rest = end == NULL ? lipi_str_of(NULL, 0) : lipi_str_of(end + 1, rest->len - len - 1);
  return true;
}

static size_t lipi_count_items(lipi_str text, char sep) {
  size_t count = 0;
  lipi_str rest = lipi_items(text), item;
  while (lipi_next_item(&rest, sep, &item)) count++;
  return count;
}

static void lipi_fields(lipi_str text, char sep, lipi_str *fields, size_t count) {
  for (size_t i = 0; i < count; i++)
    if (!lipi_next_item(&text, sep, &fields[i])) fields[i] = LIPI_STR_EMPTY;
}

static int lipi_number(lipi_str text, int base, int fallback) {
  bool neg = text.len > 0 && text.data[0] == '-';
  size_t i = neg ? 1 : 0;
  if (i >= text.len) return fallback;
  int value = 0;
  for (; i < text.len; i++) {
    char c = text.data[i];
    int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : 99;
    if (d >= base) return fallback;
    value = value * base + d;
  }
  return neg ? -value : value;
}

static lipi_kramas lipi_read_kramas(lipi_arena *arena, lipi_str text) {
  lipi_kramas none = {NULL, 0};
  size_t count = lipi_count_items(text, '/');
  if (count == 0) return none;
  int first = lipi_number(text, 10, -1);
  if (count == 1 && first >= 0) return lipi_one_krama(first);
  int16_t *kramas = LIPI_ARENA_ARRAY(arena, int16_t, count);
  if (kramas == NULL) return none;
  lipi_str rest = lipi_items(text), item;
  for (size_t i = 0; lipi_next_item(&rest, '/', &item); i++)
    kramas[i] = (int16_t)lipi_number(item, 10, -1);
  lipi_kramas list = {kramas, count};
  return list;
}

static lipi_kind lipi_kind_of_kramas(lipi_kramas kramas) {
  bool has[5] = {false, false, false, false, false};
  lipi_kind first = LIPI_KIND_NONE, last = LIPI_KIND_NONE;
  bool seen = false;
  for (size_t i = 0; i < kramas.len; i++) {
    if (kramas.items[i] < 0) continue;
    last = lipi_kind_of_krama(kramas.items[i]);
    if (!seen) {
      first = last;
      seen = true;
    }
    has[last] = true;
  }
  if (has[LIPI_MATRA] && has[LIPI_VYANJANA]) return LIPI_ANYA;
  return has[LIPI_KIND_NONE] ? last : first;
}

/* ---- Brahmic block text decoder ---- */

typedef struct lipi_decoder {
  uint32_t block; /* base code point, or 0 for plain UTF-8 */
  uint8_t offsets[2][128];
} lipi_decoder;

static void lipi_decoder_init(lipi_decoder *decoder, uint32_t block) {
  decoder->block = block;
  if (block == 0) return;
  memset(decoder->offsets, 0xFF, sizeof(decoder->offsets));
  for (int list = 0; list < 2; list++) {
    lipi_str rest = lipi_items(LIPI_DATA[1 + list]), item;
    for (size_t at = 0; lipi_next_item(&rest, ',', &item); at++)
      decoder->offsets[list][(uint8_t)LIPI_DATA[0].data[at]] = (uint8_t)lipi_number(item, 10, 0xFF);
  }
}

static uint32_t lipi_decode_char(const lipi_decoder *decoder, int list, uint32_t c) {
  uint8_t off = c < 128 ? decoder->offsets[list][c] : 0xFF;
  return off == 0xFF ? c : decoder->block + off;
}

/** Decodes compressed Brahmic text (`~` = secondary alphabet, `` ` `` = literal escape). */
static lipi_str lipi_decode(const lipi_decoder *decoder, lipi_arena *arena, lipi_str text) {
  if (decoder == NULL || decoder->block == 0 || text.len == 0) return text;
  size_t room = text.len * 4;
  char *out = (char *)lipi_arena_alloc(arena, room);
  if (out == NULL) return LIPI_STR_EMPTY;
  size_t len = 0;
  for (size_t pos = 0; pos < text.len;) {
    uint32_t c = lipi_str_at(text, pos);
    pos += lipi_utf8_len(c);
    if ((c == '`' || c == '~') && pos < text.len) {
      uint32_t next = lipi_str_at(text, pos);
      pos += lipi_utf8_len(next);
      c = c == '`' ? next : lipi_decode_char(decoder, 1, next);
    } else {
      c = lipi_decode_char(decoder, 0, c);
    }
    len += lipi_utf8_put(out + len, c);
  }
  lipi_arena_trim(arena, out, room, len);
  return lipi_str_of(out, len);
}

/* ---- Map builder ---- */

typedef struct lipi_entries {
  lipi_entry *items;
  size_t count;
  size_t capacity;
  bool failed;
} lipi_entries;

/** Inserts `entry` in sorted order; returns true if a new slot was created. */
static bool lipi_entries_insert(lipi_entries *entries, const lipi_entry *entry, bool overwrite) {
  bool found = false;
  size_t at = entries->count;
  if (at > 0 && lipi_str_cmp(entries->items[at - 1].text, entry->text) >= 0)
    at = lipi_search(entries->items, entries->count, entry->text, &found);
  if (found) {
    if (overwrite) entries->items[at] = *entry;
    return false;
  }
  if (entries->count + 1 > entries->capacity) {
    lipi_entry *grown = (lipi_entry *)lipi_grow(entries->items, &entries->capacity,
                                                entries->count + 1, sizeof(lipi_entry));
    if (grown == NULL) {
      entries->failed = true;
      return false;
    }
    entries->items = grown;
  }
  memmove(&entries->items[at + 1], &entries->items[at], (entries->count - at) * sizeof(lipi_entry));
  entries->items[at] = *entry;
  entries->count++;
  return true;
}

static void lipi_read_entries(lipi_entries *entries, const lipi_decoder *decoder, lipi_arena *arena,
                              lipi_str text) {
  lipi_str rest = lipi_items(text), item;
  while (lipi_next_item(&rest, ',', &item)) {
    lipi_str f[4];
    lipi_fields(item, ':', f, 4);
    lipi_entry entry;
    memset(&entry, 0, sizeof(entry));
    entry.text = lipi_decode(decoder, arena, f[0]);
    entry.krama = lipi_read_kramas(arena, f[1]);
    entry.has_krama = f[1].len > 0;
    entry.kind = (uint8_t)lipi_number(f[2], 10, LIPI_KIND_NONE);
    entry.custom = (int16_t)lipi_number(f[3], 10, -1);
    lipi_entries_insert(entries, &entry, true);
  }
}

static int lipi_krama_with_text(const lipi_str *krama_texts, lipi_str text) {
  for (int i = 0; i < LIPI_KRAMAS; i++)
    if (lipi_str_eq(krama_texts[i], text)) return i;
  return -1;
}

static void lipi_build_map(lipi_map *map, lipi_arena *arena, const lipi_entries *from,
                           const lipi_str *krama_texts, uint32_t block) {
  size_t count = from->count;
  lipi_entry *entries = LIPI_ARENA_ARRAY(arena, lipi_entry, count);
  lipi_char_value *next = LIPI_ARENA_ARRAY(arena, lipi_char_value, count);
  size_t *parents = (size_t *)LIPI_MALLOC((count + 1) * sizeof(size_t));
  size_t max_others = count + LIPI_KRAMAS;
  lipi_char_table_init(&map->chars, arena, block, max_others);
  map->entries = entries;
  map->count = count;
  if (entries == NULL || next == NULL || parents == NULL || map->chars.others == NULL) {
    LIPI_FREE(parents);
    arena->failed = true;
    return;
  }
  if (count > 0) memcpy(entries, from->items, count * sizeof(lipi_entry));

  for (const char *c = " \n\r\t,!@?%"; *c != '\0'; c++)
    lipi_char_add(&map->chars, (uint8_t)*c, LIPI_SKIP_CHAR);

  /* Link each multi-char entry to its prefix parent (always earlier in sorted order). */
  size_t prev = LIPI_NO_ENTRY;
  for (size_t i = 0; i < count; i++) {
    lipi_entry *e = &entries[i];
    parents[i] = LIPI_NO_ENTRY;
    if (!e->has_krama) e->krama = lipi_one_krama(lipi_krama_with_text(krama_texts, e->text));
    if (e->kind == LIPI_KIND_NONE) e->kind = (uint8_t)lipi_kind_of_kramas(e->krama);
    e->has_output = e->krama.len > 1 || (e->krama.len == 1 && e->krama.items[0] != -1);
    e->is_fully_read = e->has_krama && e->krama.len > 0;
    for (size_t k = 0; k < e->krama.len; k++)
      if (e->krama.items[k] == -1) e->is_fully_read = false;
    if (e->text.len == 0) continue;

    lipi_str head = lipi_without_last(e->text);
    if (head.len == 0) {
      lipi_char_add(&map->chars, lipi_single_char(e->text), (unsigned)i);
    } else {
      size_t p = prev;
      while (p != LIPI_NO_ENTRY && !lipi_str_eq(entries[p].text, head)) p = parents[p];
      parents[i] = p;
      if (p != LIPI_NO_ENTRY) entries[p].next_count++;
    }
    prev = i;
  }

  for (size_t i = 0; i < count; i++) {
    entries[i].next = next;
    next += entries[i].next_count;
    entries[i].next_count = 0;
  }
  for (size_t i = 0; i < count; i++) {
    if (parents[i] == LIPI_NO_ENTRY) continue;
    lipi_entry *p = &entries[parents[i]];
    lipi_char_value *slot = &p->next[p->next_count++];
    slot->c = lipi_utf8_last(entries[i].text.data, entries[i].text.len);
    slot->value = (uint16_t)i;
  }
  LIPI_FREE(parents);

  for (int i = 0; i < LIPI_KRAMAS; i++) {
    uint32_t c = lipi_single_char(krama_texts[i]);
    if (c != LIPI_END) lipi_char_add(&map->chars, c, (unsigned)i | LIPI_DIRECT_KRAMA);
  }
  lipi_char_add(&map->chars, '~', LIPI_SKIP_CHAR);
  lipi_arena_trim(arena, map->chars.others, max_others * sizeof(lipi_char_value),
                  map->chars.other_count * sizeof(lipi_char_value));
}

/* Latin Extended Additional block used by romanization schemes (ṛ, ṭ, ḍ, ṇ, ṣ, ...). */
#define LIPI_DEFAULT_BLOCK 0x1E00

static bool lipi_add_own_text(lipi_entries *entries, const lipi_str *krama_texts, lipi_str text) {
  int krama = lipi_krama_with_text(krama_texts, text);
  lipi_entry entry;
  memset(&entry, 0, sizeof(entry));
  entry.text = text;
  entry.krama = lipi_one_krama(krama);
  entry.has_krama = krama != -1;
  entry.custom = -1;
  return lipi_entries_insert(entries, &entry, false);
}

/** Finds a Brahmic map entry written as consonant + halant that represents a non-vyanjana (Tamil ம்). */
static size_t lipi_find_dead_consonant_sign(const lipi_script_data *data) {
  if (!data->is_brahmic) return LIPI_NO_ENTRY;
  size_t hlen = data->halant.len;
  for (size_t i = 0; i < data->map.count; i++) {
    const lipi_entry *e = &data->map.entries[i];
    if (!e->has_krama || e->krama.len != 1 || e->text.len < hlen) continue;
    if (lipi_kind_of_krama(e->krama.items[0]) == LIPI_VYANJANA) continue;
    if (!lipi_str_eq(lipi_str_of(e->text.data + e->text.len - hlen, hlen), data->halant)) continue;
    uint32_t c = lipi_single_char(lipi_str_of(e->text.data, e->text.len - hlen));
    if (c != LIPI_END && lipi_kind_of_krama(lipi_krama_of_char(data, c)) == LIPI_VYANJANA) return i;
  }
  return LIPI_NO_ENTRY;
}

/** Decodes script line: `flags block typing_map kramas entries`. */
static void lipi_read_script(lipi_script_data *data, size_t index) {
  lipi_arena *arena = &data->arena;
  lipi_str f[5];
  lipi_fields(LIPI_DATA[LIPI_FIRST_SCRIPT + index], ' ', f, 5);
  int flags = lipi_number(f[0], 10, 0);
  uint32_t block = (uint32_t)lipi_number(f[1], 16, 0);
  lipi_decoder decoder;
  lipi_decoder_init(&decoder, block);

  data->script = LIPI_NAMES[index].script;
  data->name = lipi_str_of(LIPI_NAMES[index].name, strlen(LIPI_NAMES[index].name));
  data->is_brahmic = flags != 0;
  data->deletes_schwa = flags == 2 || flags == 4;
  data->typing_map = (size_t)lipi_number(f[2], 10, (int)LIPI_TYPING_MAPS);

  lipi_fields(lipi_decode(&decoder, arena, f[3]), ',', data->krama_texts, LIPI_KRAMAS);
  if (data->is_brahmic) {
    data->halant = data->krama_texts[LIPI_KRAMA_HALANT];
    data->nuqta = data->krama_texts[LIPI_KRAMA_NUQTA];
  } else {
    data->halant = data->nuqta = LIPI_STR_EMPTY;
  }
  data->joiner = data->krama_texts[data->is_brahmic ? LIPI_KRAMA_HALANT : LIPI_KRAMA_SCHWA];

  lipi_entries entries = {NULL, 0, 0, false};
  lipi_read_entries(&entries, &decoder, arena, f[4]);

  /* Synthesize multi-char krama entries omitted by compression (except vocalic r/l when flags > 2). */
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    lipi_str text = data->krama_texts[i];
    bool is_read = flags <= 2 || i < 37 || i > 44;
    if (is_read && text.len > 0 && lipi_single_char(text) == LIPI_END)
      lipi_add_own_text(&entries, data->krama_texts, text);
  }
  /* Synthesize missing prefix entries so the trie is complete. */
  for (size_t i = 0; i < entries.count; i++) {
    lipi_str head = entries.items[i].text;
    while (head.len > 0 && !entries.failed) {
      head = lipi_without_last(head);
      if (head.len == 0 || !lipi_add_own_text(&entries, data->krama_texts, head)) break;
      i++;
    }
  }

  if (block == 0) block = LIPI_DEFAULT_BLOCK;
  lipi_build_map(&data->map, arena, &entries, data->krama_texts, block);
  if (entries.failed) arena->failed = true;
  LIPI_FREE(entries.items);

  lipi_char_table_init(&data->krama_chars, arena, block, LIPI_KRAMAS);
  if (arena->failed) return;
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    uint32_t c = lipi_single_char(data->krama_texts[i]);
    if (c != LIPI_END) lipi_char_add(&data->krama_chars, c, (unsigned)i);
  }
  lipi_arena_trim(arena, data->krama_chars.others, LIPI_KRAMAS * sizeof(lipi_char_value),
                  data->krama_chars.other_count * sizeof(lipi_char_value));
  data->dead_consonant_sign = lipi_find_dead_consonant_sign(data);
}

/* ---- Global lazy caches ---- */

static void *volatile lipi_all_script_data[LIPI_SCRIPTS];
static void *volatile lipi_all_typing_maps[LIPI_TYPING_MAPS + 1];
static void *volatile lipi_all_options;

static void lipi_free_script_data(lipi_script_data *data) {
  if (data == NULL) return;
  LIPI_FREE(data->usual_chars);
  LIPI_FREE(data->utf8_kramas);
  LIPI_FREE(data->utf16_kramas);
  lipi_arena_free(&data->arena);
  LIPI_FREE(data);
}

LIPI_COLD const lipi_script_data *lipi_load_script(size_t index) {
  lipi_script_data *data = (lipi_script_data *)lipi_zalloc(sizeof(*data));
  if (data == NULL) return NULL;
  lipi_read_script(data, index);
  if (data->arena.failed) {
    lipi_free_script_data(data);
    return NULL;
  }
  void *first = lipi_store_once(&lipi_all_script_data[index], data);
  if (first != data) lipi_free_script_data(data);
  return (const lipi_script_data *)first;
}

/** Maps a `lipi_script` ID to its index in `LIPI_NAMES`, or `LIPI_SCRIPTS` if invalid. */
LIPI_INLINE size_t lipi_script_index(lipi_script script) {
  /* IDs are strictly increasing with small gaps, so index <= (unsigned)script - 1. */
  size_t index = (size_t)script;
  if (index > LIPI_SCRIPTS) index = LIPI_SCRIPTS;
  while (index > 0 && LIPI_NAMES[index - 1].script != script) index--;
  return index == 0 ? LIPI_SCRIPTS : index - 1;
}

LIPI_INLINE const lipi_script_data *lipi_get_script_data(size_t index) {
  void *data = lipi_load_once(&lipi_all_script_data[index]);
  return LIPI_LIKELY(data != NULL) ? (const lipi_script_data *)data : lipi_load_script(index);
}

/* ---- Typing maps ---- */

static void lipi_read_typing_entries(lipi_entries *entries, lipi_arena *arena, size_t index) {
  lipi_str f[2];
  lipi_fields(LIPI_DATA[LIPI_FIRST_TYPING_MAP + index], ' ', f, 2);
  int parent = lipi_number(f[0], 10, -1);
  if (parent >= 0) lipi_read_typing_entries(entries, arena, (size_t)parent);
  lipi_read_entries(entries, NULL, arena, f[1]);
}

static void lipi_read_custom_chars(lipi_typing_map *tmap, lipi_str text) {
  size_t count = lipi_count_items(text, ',');
  tmap->customs = LIPI_ARENA_ARRAY(&tmap->arena, lipi_custom_char, count);
  if (tmap->customs == NULL) return;
  lipi_str rest = lipi_items(text), item;
  while (lipi_next_item(&rest, ',', &item)) {
    lipi_str f[3];
    lipi_fields(item, ':', f, 3);
    lipi_custom_char *c = &tmap->customs[tmap->custom_count++];
    c->text = f[0];
    c->key = lipi_number(f[1], 10, -1);
    c->kind = (lipi_kind)lipi_number(f[2], 10, LIPI_KIND_NONE);
  }
}

static void lipi_free_typing_map(lipi_typing_map *tmap) {
  if (tmap == NULL) return;
  lipi_arena_free(&tmap->arena);
  LIPI_FREE(tmap);
}

LIPI_COLD const lipi_typing_map *lipi_load_typing_map(size_t index) {
  const lipi_script_data *normal = lipi_get_script_data(lipi_script_index(LIPI_SCRIPT_NORMAL));
  lipi_typing_map *tmap = (lipi_typing_map *)lipi_zalloc(sizeof(*tmap));
  if (normal == NULL || tmap == NULL) {
    LIPI_FREE(tmap);
    return NULL;
  }
  lipi_entries entries = {NULL, 0, 0, false};
  if (index < LIPI_TYPING_MAPS) {
    lipi_str f[3];
    lipi_fields(LIPI_DATA[LIPI_FIRST_TYPING_MAP + index], ' ', f, 3);
    lipi_read_typing_entries(&entries, &tmap->arena, index);
    lipi_read_custom_chars(tmap, f[2]);
  }
  lipi_build_map(&tmap->map, &tmap->arena, &entries, normal->krama_texts, LIPI_DEFAULT_BLOCK);
  LIPI_FREE(entries.items);
  if (tmap->arena.failed || entries.failed) {
    lipi_free_typing_map(tmap);
    return NULL;
  }
  void *first = lipi_store_once(&lipi_all_typing_maps[index], tmap);
  if (first != tmap) lipi_free_typing_map(tmap);
  return (const lipi_typing_map *)first;
}

static const lipi_typing_map *lipi_get_typing_map(const lipi_script_data *data) {
  void *map = lipi_load_once(&lipi_all_typing_maps[data->typing_map]);
  return map != NULL ? (const lipi_typing_map *)map : lipi_load_typing_map(data->typing_map);
}

/* ---- Custom options ---- */

typedef struct lipi_rule {
  bool is_prev; /* true: match `to_replace` before `following`; false: match output `to_replace` */
  lipi_kramas to_replace;
  lipi_kramas following;
  lipi_kramas replace_with;
  lipi_str replace_text; /* direct rules only: literal text appended after `replace_with` */
} lipi_rule;

typedef struct lipi_option {
  lipi_str from;
  lipi_str to;
  lipi_rule *rules;
  size_t rule_count;
} lipi_option;

typedef struct lipi_options {
  lipi_option items[LIPI_OPTIONS];
  lipi_arena arena;
} lipi_options;

static void lipi_free_options(lipi_options *options) {
  if (options == NULL) return;
  lipi_arena_free(&options->arena);
  LIPI_FREE(options);
}

static void lipi_read_option(lipi_option *opt, lipi_arena *arena, lipi_str text) {
  lipi_str f[3], item;
  lipi_fields(text, ' ', f, 3);
  opt->from = f[0];
  opt->to = f[1];
  opt->rules = LIPI_ARENA_ARRAY(arena, lipi_rule, lipi_count_items(f[2], ';'));
  if (opt->rules == NULL) return;
  lipi_str rest = lipi_items(f[2]);
  while (lipi_next_item(&rest, ';', &item)) {
    lipi_str p[4];
    lipi_fields(item, ':', p, 4);
    lipi_rule *rule = &opt->rules[opt->rule_count++];
    rule->is_prev = lipi_str_is(p[0], "prev");
    rule->to_replace = lipi_read_kramas(arena, p[1]);
    if (rule->is_prev) {
      rule->following = lipi_read_kramas(arena, p[2]);
      rule->replace_with = lipi_read_kramas(arena, p[3]);
    } else {
      rule->replace_with = lipi_read_kramas(arena, p[2]);
      rule->replace_text = p[3];
    }
  }
}

LIPI_COLD const lipi_options *lipi_load_options(void) {
  lipi_options *options = (lipi_options *)lipi_zalloc(sizeof(*options));
  if (options == NULL) return NULL;
  for (size_t i = 0; i < LIPI_OPTIONS; i++)
    lipi_read_option(&options->items[i], &options->arena, LIPI_DATA[LIPI_FIRST_OPTION + i]);
  if (options->arena.failed) {
    lipi_free_options(options);
    return NULL;
  }
  void *first = lipi_store_once(&lipi_all_options, options);
  if (first != options) lipi_free_options(options);
  return (const lipi_options *)first;
}

static const lipi_options *lipi_get_options(void) {
  void *loaded = lipi_load_once(&lipi_all_options);
  return loaded != NULL ? (const lipi_options *)loaded : lipi_load_options();
}

static bool lipi_list_has_script(lipi_str list, const lipi_script_data *data) {
  lipi_str rest = lipi_items(list), name;
  while (lipi_next_item(&rest, '/', &name)) {
    if (lipi_str_eq(name, data->name) || lipi_str_is(name, "all") ||
        lipi_str_is(name, data->is_brahmic ? "brahmic" : "other")) {
      return true;
    }
  }
  return false;
}

static bool lipi_option_is_for(const lipi_option *opt, const lipi_script_data *from,
                               const lipi_script_data *to) {
  return lipi_list_has_script(opt->from, from) && lipi_list_has_script(opt->to, to);
}

/* ---- Action table builder ---- */

static lipi_action lipi_krama_item(const lipi_script_data *data, int krama) {
  lipi_str text = lipi_krama_text(data, krama);
  lipi_kind kind = lipi_kind_of_krama(krama);
  bool is_halant = krama == LIPI_KRAMA_HALANT;
  bool is_slow = data->is_brahmic ? lipi_str_eq(text, data->nuqta) ||
                                        (!is_halant && lipi_str_eq(text, data->halant))
                                  : is_halant || kind == LIPI_MATRA;
  unsigned idx = (unsigned)krama | (kind == LIPI_VYANJANA ? LIPI_AFTER_VYANJANA : 0);
  return (lipi_action)idx << LIPI_ACTION_KRAMA_SHIFT | (is_slow ? LIPI_SLOW : 0);
}

static lipi_usual_entry lipi_make_usual_entry(const lipi_script_data *data, const lipi_entry *e,
                                              uint32_t block_id) {
  lipi_usual_entry usual = {LIPI_SLOW, {0, 0}, {0, 0}};
  int krama = e->krama.len == 1 ? e->krama.items[0] : -1;
  bool single_ok = krama > 0 || (krama == LIPI_KRAMA_OM && lipi_single_char(e->text) != LIPI_END);
  if (single_ok && e->kind == (uint8_t)lipi_kind_of_krama(krama))
    usual.item = lipi_krama_item(data, krama);

  int used = 0;
  for (size_t i = 0; i < e->next_count; i++) {
    uint32_t c = e->next[i].c;
    if (c >= 128 && c >> 7 != block_id) {
      usual.item |= LIPI_NO_INDEX_CLASS;
    } else if (used < 2) {
      usual.next[used] = (uint8_t)(c < 128 ? c : 128 | (c & 127));
      usual.longer[used++] = e->next[i].value;
    } else {
      usual.item |= LIPI_SLOW;
    }
  }
  return usual;
}

LIPI_COLD const lipi_usual_chars *lipi_load_usual_chars(const lipi_script_data *data) {
  const lipi_map *map = &data->map;
  size_t size = sizeof(lipi_usual_chars) + map->count * sizeof(lipi_usual_entry);
  lipi_usual_chars *usual = (lipi_usual_chars *)lipi_zalloc(size);
  if (usual == NULL) return NULL;
  usual->entry_items = (lipi_usual_entry *)(usual + 1);

  uint32_t id = map->chars.block_id;
  bool has_block = data->is_brahmic && id << 7 >= 0x800 && id << 7 < 0xD800;
  usual->block_id = has_block ? id : UINT32_MAX;
  usual->block_key =
      has_block ? 0x800000 | (0x80 | (id << 1 & 0x3F)) << 8 | 0xE0 | id >> 5 : UINT32_MAX;

  /* Assign continuation character classes (up to LIPI_CLASSES bits; extras share bits). */
  lipi_action classes[LIPI_NO_INDEX] = {0};
  unsigned used = 0;
  for (size_t i = 0; i < map->count; i++) {
    lipi_usual_entry *e = &usual->entry_items[i];
    *e = lipi_make_usual_entry(data, &map->entries[i], usual->block_id);
    if (i == data->dead_consonant_sign) e->item |= LIPI_SLOW;
    for (int n = 0; n < 2; n++) {
      unsigned next = e->next[n];
      if (next == 0) continue;
      if (classes[next] == 0) classes[next] = (lipi_action)1 << (used++ % LIPI_CLASSES);
      e->item |= classes[next];
    }
  }

  for (uint32_t i = 0; i <= LIPI_NO_INDEX; i++) {
    lipi_action *item = &usual->items[i];
    *item = LIPI_SLOW | (i == LIPI_NO_INDEX ? LIPI_NO_INDEX_CLASS << LIPI_CLASS_SHIFT : 0);
    if (i == 0 || i == LIPI_NO_INDEX || (i >= 128 && !has_block)) continue;
    uint16_t found = lipi_char_get(&map->chars, i < 128 ? i : id << 7 | (i & 127));
    if (found >= LIPI_SKIP_CHAR) {
      if (i < 128) *item = (lipi_action)(LIPI_FIRST_COPY + i) << LIPI_ACTION_KRAMA_SHIFT;
    } else if (found >= LIPI_DIRECT_KRAMA) {
      *item = lipi_krama_item(data, found - LIPI_DIRECT_KRAMA);
    } else {
      usual->entries[i] = found;
      *item = usual->entry_items[found].item;
    }
    *item |= classes[i] << LIPI_CLASS_SHIFT;
    if (i >= '0' && i <= '9') *item |= LIPI_IS_ASCII_DIGIT;
  }

  void *first = lipi_store_once(&((lipi_script_data *)data)->usual_chars, usual);
  if (first != usual) LIPI_FREE(usual);
  return (const lipi_usual_chars *)first;
}

LIPI_INLINE const lipi_usual_chars *lipi_get_usual_chars(const lipi_script_data *data) {
  void *usual = lipi_load_once(&((lipi_script_data *)data)->usual_chars);
  return LIPI_LIKELY(usual != NULL) ? (const lipi_usual_chars *)usual : lipi_load_usual_chars(data);
}

#endif
