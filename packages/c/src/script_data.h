/*
 * Reading the script data: `generated/script_data.h` has the lines of `script_data.txt`, written by
 * `bun run make-script-data` (`write_js_script_data` of `make_output_script_data.ts`) in the
 * encoding that the JS, Rust and Go packages embed too.
 *
 * A script is decoded and its lookup tables are built on its first use, and kept (a few KB each).
 * The lines are, in this order: the alphabet and its two lists of offsets, a script each, a typing
 * map each and a custom option each.
 */
#ifndef LIPI_SCRIPT_DATA_H
#define LIPI_SCRIPT_DATA_H

#include "base.h"
#include "generated/names.h"
#include "generated/script_data.h"

/** What an item is (the numbers of the data). A krama has a kind in the brahmic scripts only. */
typedef enum lipi_kind {
  LIPI_KIND_NONE = 0,
  LIPI_ANYA = 1,
  LIPI_VYANJANA = 2,
  LIPI_MATRA = 3,
  LIPI_SVARA = 4
} lipi_kind;

/* The krama indexes with a meaning of their own, the same in every script (checked by the generator
 * of the script data) */
#define LIPI_KRAMA_OM 0
#define LIPI_KRAMA_SCHWA 1
#define LIPI_KRAMA_HALANT 49
#define LIPI_KRAMA_NUQTA 50
/** The number of kramas of every script */
#define LIPI_KRAMAS 117

#define LIPI_FIRST_SCRIPT 3
#define LIPI_FIRST_TYPING_MAP (LIPI_FIRST_SCRIPT + LIPI_SCRIPTS)
#define LIPI_FIRST_OPTION (sizeof(LIPI_DATA) / sizeof(LIPI_DATA[0]) - LIPI_OPTIONS)
#define LIPI_TYPING_MAPS (LIPI_FIRST_OPTION - LIPI_FIRST_TYPING_MAP)

/** The kind of a krama in every brahmic script, none for `-1` */
LIPI_INLINE lipi_kind lipi_kind_of_krama(int krama) {
  /* (a svara, then its mAtrA) */
  if (krama >= 1 && krama <= 44) return krama % 2 == 1 ? LIPI_SVARA : LIPI_MATRA;
  return krama >= 52 && krama <= 100 ? LIPI_VYANJANA : LIPI_KIND_NONE;
}

/** Some kramas. `-1` in it: only the start of longer texts. */
typedef struct lipi_kramas {
  const int16_t *items;
  size_t len;
} lipi_kramas;

/** The list of one krama, empty if there is none (`-1`) */
LIPI_INLINE lipi_kramas lipi_one_krama(int krama) {
#define LIPI_TEN(n) n, n + 1, n + 2, n + 3, n + 4, n + 5, n + 6, n + 7, n + 8, n + 9
  static const int16_t ONE_KRAMA[120] = {LIPI_TEN(0),  LIPI_TEN(10), LIPI_TEN(20),  LIPI_TEN(30),
                                         LIPI_TEN(40), LIPI_TEN(50), LIPI_TEN(60),  LIPI_TEN(70),
                                         LIPI_TEN(80), LIPI_TEN(90), LIPI_TEN(100), LIPI_TEN(110)};
#undef LIPI_TEN
  lipi_kramas list = {NULL, 0};
  if (krama >= 0 && krama < 120) {
    list.items = &ONE_KRAMA[krama];
    list.len = 1;
  }
  return list;
}

/* ---- The lookup of characters ---- */

/** Not present in a `lipi_char_table` (`-1` as a krama) */
#define LIPI_EMPTY 0xFFFF
/** A blank space or punctuation, copied as it is */
#define LIPI_SKIP_CHAR 0xFFFE
/** Tag bit (of a value below `LIPI_SKIP_CHAR`): the low 15 bits are the index of a krama text and
 * not of an entry of the map */
#define LIPI_DIRECT_KRAMA 0x8000

typedef struct lipi_char_value {
  uint32_t c;
  uint16_t value;
} lipi_char_value;

/** Character -> number: a table each for ASCII and the block of the script (128 code points), the
 * few other characters are searched */
typedef struct lipi_char_table {
  uint16_t ascii[128];
  uint16_t block[128];
  /** `code point >> 7` of the block */
  uint32_t block_id;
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

/** - `block`: the first code point of the block of the script
 * - `max_others`: room for that many other characters */
static void lipi_char_table_init(lipi_char_table *table, lipi_arena *arena, uint32_t block,
                                 size_t max_others) {
  memset(table->ascii, 0xFF, sizeof(table->ascii));
  memset(table->block, 0xFF, sizeof(table->block));
  table->block_id = block >> 7;
  table->other_count = 0;
  table->others = LIPI_ARENA_ARRAY(arena, lipi_char_value, max_others);
}

/** Sets the value of `c`, the first one set is kept */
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

/* ---- The maps of texts ---- */

/** A text of a map and what it is read as */
typedef struct lipi_entry {
  lipi_str text;
  lipi_kramas krama;
  /** The characters that continue the text to a longer one, and the index of that one */
  const lipi_char_value *next;
  uint16_t next_count;
  /** In a typing map: the index in `customs` of the character only this script has, else `-1` */
  int16_t custom;
  /** The kind of the text: the one of its kramas, if the data has no other one */
  uint8_t kind;
  /** `krama` is of this text. Else it is the krama with the same text, or empty if there is none. */
  bool has_krama;
  /** The text is read as some krama, it is not only the start of longer texts (`c` of `ch`) */
  bool has_output;
  /** Like `has_output`, and no part of it is only the start of a longer text */
  bool is_fully_read;
} lipi_entry;

#define LIPI_NO_ENTRY ((size_t)-1)

/** The entry that `c` continues this one to, `LIPI_NO_ENTRY` if it does not */
LIPI_INLINE size_t lipi_entry_next(const lipi_entry *entry, uint32_t c) {
  for (size_t i = 0; i < entry->next_count; i++)
    if (entry->next[i].c == c) return entry->next[i].value;
  return LIPI_NO_ENTRY;
}

/** The krama of an entry with just one of its own, else `-1` */
LIPI_INLINE int lipi_entry_krama(const lipi_entry *entry) {
  return entry->has_krama && entry->krama.len == 1 ? entry->krama.items[0] : -1;
}

/**
 * Texts and the krama they are read as: the texts of a script which are not a krama text of one
 * character, or the keys of a typing map. The longest text is found from the first character on by
 * following `next`.
 */
typedef struct lipi_map {
  /** In the order of their texts */
  lipi_entry *entries;
  size_t count;
  /** What a character starts: an entry, a krama text of one character (`LIPI_DIRECT_KRAMA`), or it
   * is copied */
  lipi_char_table chars;
} lipi_map;

/** The index of a text in sorted entries. If it is not there `found` is false, and the index is the
 * one where it would be. */
static size_t lipi_search(const lipi_entry *entries, size_t count, lipi_str text, bool *found) {
  size_t low = 0, high = count;
  while (low < high) {
    size_t middle = (low + high) / 2;
    int order = lipi_str_cmp(entries[middle].text, text);
    if (order == 0) {
      *found = true;
      return middle;
    }
    if (order < 0) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  *found = false;
  return low;
}

static size_t lipi_map_find(const lipi_map *map, lipi_str text) {
  bool found;
  size_t index = lipi_search(map->entries, map->count, text, &found);
  return found ? index : LIPI_NO_ENTRY;
}

/** The entry with the text of two characters, or `LIPI_NO_ENTRY` */
static size_t lipi_map_find_two(const lipi_map *map, uint32_t first, uint32_t second) {
  size_t index = lipi_char_get(&map->chars, first);
  return index < LIPI_DIRECT_KRAMA ? lipi_entry_next(&map->entries[index], second) : LIPI_NO_ENTRY;
}

/** A character that only one script has, or that is typed with a key of its own */
typedef struct lipi_custom_char {
  lipi_str text;
  lipi_kind kind;
  /** The index of its key in the map, `-1` if there is none */
  int key;
} lipi_custom_char;

/** The keys of typing. Shared by the scripts with the same ones. */
typedef struct lipi_typing_map {
  lipi_map map;
  lipi_custom_char *customs;
  size_t custom_count;
  lipi_arena arena;
} lipi_typing_map;

/* ---- The action table of the usual characters ---- */

/*
 * For the loop of `engine.h`. Most of a text is characters which are read on their own and written
 * as one krama. Whether that is so for a character depends on its combined lookup, the entry of the
 * map it starts and the character after it. Here all of it is one number per character, so the loop
 * needs one load and one (well predicted) branch. A character the table can not describe has the
 * `LIPI_SLOW` bit: the loop then leaves it to the general step, which is always right (the table
 * only makes the usual case fast).
 *
 *   bits  0..16 : the classes of the characters that continue it to a longer text
 *   bits 16..18 : `LIPI_SLOW`, `LIPI_IS_ASCII_DIGIT`
 *   bits 20..28 : the krama that is written
 *   bit  28     : it is a vyanjana (`LIPI_AFTER_VYANJANA` of what comes next)
 *   bits 32..48 : the class of the character itself
 *
 * A script has some 10 characters that continue a text (ITRANS has 21), each has a class: a bit. So
 * the class of the next character `&` the ones that an item takes tells that it does not continue
 * it, in the same test as `LIPI_SLOW`. Else the map is followed.
 */
typedef uint64_t lipi_action;

/** The index of a character without one in `items` */
#define LIPI_NO_INDEX 256

#define LIPI_CLASSES 15
/** The class of the characters without an index, eg. a diacritic or one outside the script's block */
#define LIPI_NO_INDEX_CLASS ((lipi_action)1 << LIPI_CLASSES)
/** From the class of a character to the classes that an item takes */
#define LIPI_CLASS_SHIFT 32
/** Left to the step */
#define LIPI_SLOW ((lipi_action)1 << 16)
/** An ASCII digit (kept as it is when the native numerals are off) */
#define LIPI_IS_ASCII_DIGIT ((lipi_action)1 << 17)
#define LIPI_ACTION_KRAMA_SHIFT 20
/** An ASCII character that is copied as it is, is the "krama" of this index + its code */
#define LIPI_FIRST_COPY 0x80
/** The place of the kramas as they are written after a vyanjana (see `load_kramas`). An item of a
 * vyanjana has this bit next to its krama. */
#define LIPI_AFTER_VYANJANA 0x100

/**
 * The bits of the first three bytes of a text (read as a little-endian number) that are the same for
 * every character of a block of 128 code points between U+0800 and U+D7FF. They are all that makes
 * the three bytes valid UTF-8, so a text is checked by reading it. What is left are the two parts of
 * the place in the block: the lowest bit of the second byte and six bits of the third.
 */
#define LIPI_BLOCK_KEY_MASK 0xC0FEFFu

/** The item of an entry of the map, and the first two characters that continue it: their indexes (`0`:
 * none, as NUL is always `LIPI_SLOW`) and the entries they lead to */
typedef struct lipi_usual_entry {
  lipi_action item;
  uint8_t next[2];
  uint16_t longer[2];
} lipi_usual_entry;

typedef struct lipi_usual_chars {
  /** By index: an ASCII character is its code, one of the block of the script is `128 +` its place in
   * it, every other one is `LIPI_NO_INDEX` (`LIPI_SLOW`) */
  lipi_action items[LIPI_NO_INDEX + 1];
  /** The entry of the map that a character starts (same indexes) */
  uint16_t entries[LIPI_NO_INDEX + 1];
  /** `code point >> 7` of the block, `UINT32_MAX` if there is none */
  uint32_t block_id;
  /** Its characters in UTF-8, `& LIPI_BLOCK_KEY_MASK` (`UINT32_MAX`: no block) */
  uint32_t block_key;
  /** The item of each entry of the map, for the texts of more than one character */
  lipi_usual_entry *entry_items;
} lipi_usual_chars;

/* ---- The data of a script ---- */

typedef struct lipi_script_data {
  lipi_script script;
  lipi_str name;
  bool is_brahmic;
  /** The inherent vowel is not read at the end of a word (brahmic) */
  bool deletes_schwa;
  /** Empty if it is not a brahmic script (or has no nuqta) */
  lipi_str halant;
  lipi_str nuqta;
  /** What joins the items when writing this script: the halant (brahmic), else the inherent vowel */
  lipi_str joiner;
  lipi_map map;
  /** Index in `map` of a sign written as a consonant + halant (the Tamil anusvAra ம்), or
   * `LIPI_NO_ENTRY`. Where the sign cannot be it is that consonant + halant. */
  size_t dead_consonant_sign;
  /** The text of each krama. The same index is the same letter in every script. */
  lipi_str krama_texts[LIPI_KRAMAS];
  /** The first krama with a text of one character */
  lipi_char_table krama_chars;
  /** The index of its typing map, `LIPI_TYPING_MAPS` for `Normal` (it has no keys) */
  size_t typing_map;
  lipi_arena arena;
  /* made on their first use */
  void *volatile usual_chars;
  /** The kramas as the engine writes them, per encoding */
  void *volatile utf8_kramas;
  void *volatile utf16_kramas;
} lipi_script_data;

/** The text of a krama, empty if there is none (`-1`) */
LIPI_INLINE lipi_str lipi_krama_text(const lipi_script_data *data, int krama) {
  return (unsigned)krama < LIPI_KRAMAS ? data->krama_texts[krama] : lipi_str_of("", 0);
}

/** The kind of a krama, none if there is none (`-1`) or this is not a brahmic script */
LIPI_INLINE lipi_kind lipi_krama_kind(const lipi_script_data *data, int krama) {
  return data->is_brahmic ? lipi_kind_of_krama(krama) : LIPI_KIND_NONE;
}

/** The first krama with the text `c`, `-1` if none */
LIPI_INLINE int lipi_krama_of_char(const lipi_script_data *data, uint32_t c) {
  uint16_t krama = lipi_char_get(&data->krama_chars, c);
  return krama == LIPI_EMPTY ? -1 : krama;
}

LIPI_INLINE bool lipi_is_halant(const lipi_script_data *data, uint32_t c) {
  return lipi_krama_of_char(data, c) == LIPI_KRAMA_HALANT;
}

/* ---- Decoding ---- */

/** The items of a list. Start with `lipi_items`. */
static lipi_str lipi_items(lipi_str text) {
  if (text.len == 0) text.data = NULL;
  return text;
}

static bool lipi_next_item(lipi_str *rest, char separator, lipi_str *item) {
  if (rest->data == NULL) return false;
  const char *end = (const char *)memchr(rest->data, separator, rest->len);
  size_t len = end == NULL ? rest->len : (size_t)(end - rest->data);
  *item = lipi_str_of(rest->data, len);
  *rest = end == NULL ? lipi_str_of(NULL, 0) : lipi_str_of(end + 1, rest->len - len - 1);
  return true;
}

/** The fields of a record, a missing one is empty */
static void lipi_fields(lipi_str text, char separator, lipi_str *fields, size_t count) {
  for (size_t i = 0; i < count; i++)
    if (!lipi_next_item(&text, separator, &fields[i])) fields[i] = lipi_str_of("", 0);
}

/** A number of the data, `otherwise` if it is not one */
static int lipi_number(lipi_str text, int base, int otherwise) {
  bool is_negative = text.len > 0 && text.data[0] == '-';
  size_t i = is_negative ? 1 : 0;
  if (i >= text.len) return otherwise;
  int number = 0;
  for (; i < text.len; i++) {
    char c = text.data[i];
    int digit = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : 99;
    if (digit >= base) return otherwise;
    number = number * base + digit;
  }
  return is_negative ? -number : number;
}

static lipi_kramas lipi_read_kramas(lipi_arena *arena, lipi_str text) {
  lipi_str rest = lipi_items(text), item;
  lipi_kramas none = {NULL, 0};
  size_t count = 0;
  while (lipi_next_item(&rest, '/', &item)) count++;
  if (count == 0) return none;
  int first = lipi_number(text, 10, -1);
  if (count == 1 && first >= 0) return lipi_one_krama(first);
  int16_t *kramas = LIPI_ARENA_ARRAY(arena, int16_t, count);
  if (kramas == NULL) return none;
  rest = lipi_items(text);
  for (size_t i = 0; lipi_next_item(&rest, '/', &item); i++)
    kramas[i] = (int16_t)lipi_number(item, 10, -1);
  lipi_kramas list;
  list.items = kramas;
  list.len = count;
  return list;
}

/** The kind of a text which is read as `kramas` */
static lipi_kind lipi_kind_of_kramas(lipi_kramas kramas) {
  bool has[5] = {false, false, false, false, false};
  lipi_kind first = LIPI_KIND_NONE, last = LIPI_KIND_NONE;
  bool is_first = true;
  for (size_t i = 0; i < kramas.len; i++) {
    if (kramas.items[i] == -1) continue;
    last = lipi_kind_of_krama(kramas.items[i]);
    if (is_first) first = last;
    is_first = false;
    has[last] = true;
  }
  if (has[LIPI_MATRA] && has[LIPI_VYANJANA]) return LIPI_ANYA;
  return has[LIPI_KIND_NONE] ? last : first;
}

/** What the texts of a script are decoded with */
typedef struct lipi_decoder {
  /** The first code point of its block, `0`: the texts are not encoded */
  uint32_t block;
  /** The places in the block of the characters of the alphabet, and of the ones after a `~` (`0xFF`:
   * not in the alphabet) */
  uint8_t offsets[2][128];
} lipi_decoder;

static void lipi_decoder_init(lipi_decoder *decoder, uint32_t block) {
  decoder->block = block;
  if (block == 0) return;
  memset(decoder->offsets, 0xFF, sizeof(decoder->offsets));
  for (int i = 0; i < 2; i++) {
    lipi_str rest = lipi_items(LIPI_DATA[1 + i]), item;
    for (size_t at = 0; lipi_next_item(&rest, ',', &item); at++)
      decoder->offsets[i][(uint8_t)LIPI_DATA[0].data[at]] = (uint8_t)lipi_number(item, 10, 0xFF);
  }
}

static uint32_t lipi_decode_char(const lipi_decoder *decoder, int list, uint32_t c) {
  uint8_t offset = c < 128 ? decoder->offsets[list][c] : 0xFF;
  return offset == 0xFF ? c : decoder->block + offset;
}

/** A text of a script: a character of the block is one of the alphabet, or `~` and one, and `` ` ``
 * is before a character which is not */
static lipi_str lipi_decode(const lipi_decoder *decoder, lipi_arena *arena, lipi_str text) {
  if (decoder->block == 0 || text.len == 0) return text;
  /* (a byte is at most a character of 4) */
  size_t room = text.len * 4;
  char *decoded = (char *)lipi_arena_alloc(arena, room);
  if (decoded == NULL) return lipi_str_of("", 0);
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
    len += lipi_utf8_put(decoded + len, c);
  }
  lipi_arena_trim(arena, decoded, room, len);
  return lipi_str_of(decoded, len);
}

/** The entries of a map while it is built, in the order of their texts */
typedef struct lipi_entries {
  lipi_entry *items;
  size_t count;
  size_t capacity;
  bool failed;
} lipi_entries;

/** Adds an entry, it takes the place of one with the same text */
static void lipi_entries_insert(lipi_entries *entries, const lipi_entry *entry) {
  bool found = false;
  size_t at = entries->count;
  /* (the data is mostly in order) */
  if (at > 0 && lipi_str_cmp(entries->items[at - 1].text, entry->text) >= 0)
    at = lipi_search(entries->items, entries->count, entry->text, &found);
  if (!found) {
    void *items = entries->items;
    if (!lipi_grow(&items, &entries->capacity, entries->count + 1, sizeof(lipi_entry))) {
      entries->failed = true;
      return;
    }
    entries->items = (lipi_entry *)items;
    memmove(&entries->items[at + 1], &entries->items[at],
            (entries->count - at) * sizeof(lipi_entry));
    entries->count++;
  }
  entries->items[at] = *entry;
}

static bool lipi_entries_have(const lipi_entries *entries, lipi_str text) {
  bool found;
  lipi_search(entries->items, entries->count, text, &found);
  return found;
}

/** Adds `text:krama/krama:kind:custom,...`, the parts after the text may be missing or empty */
static void lipi_read_entries(lipi_entries *entries, const lipi_decoder *decoder, lipi_arena *arena,
                              lipi_str text) {
  lipi_str rest = lipi_items(text), item;
  while (lipi_next_item(&rest, ',', &item)) {
    lipi_str fields[4];
    lipi_fields(item, ':', fields, 4);
    lipi_entry entry;
    memset(&entry, 0, sizeof(entry));
    entry.text = lipi_decode(decoder, arena, fields[0]);
    entry.krama = lipi_read_kramas(arena, fields[1]);
    entry.has_krama = fields[1].len > 0;
    entry.kind = (uint8_t)lipi_number(fields[2], 10, LIPI_KIND_NONE);
    entry.custom = (int16_t)lipi_number(fields[3], 10, -1);
    lipi_entries_insert(entries, &entry);
  }
}

/** The first krama with the text, `-1` if there is none */
static int lipi_krama_with_text(const lipi_str *krama_texts, lipi_str text) {
  for (int i = 0; i < LIPI_KRAMAS; i++)
    if (lipi_str_eq(krama_texts[i], text)) return i;
  return -1;
}

/**
 * Makes the map of some entries.
 *
 * - `krama_texts`: of the script the texts are in (`Normal` for the keys of a typing map)
 */
static void lipi_build_map(lipi_map *map, lipi_arena *arena, const lipi_entries *from,
                           const lipi_str *krama_texts, uint32_t block) {
  size_t count = from->count;
  lipi_entry *entries = LIPI_ARENA_ARRAY(arena, lipi_entry, count);
  lipi_char_value *next = LIPI_ARENA_ARRAY(arena, lipi_char_value, count);
  size_t *parents = (size_t *)LIPI_MALLOC((count + 1) * sizeof(size_t));
  lipi_char_table *chars = &map->chars;
  size_t max_others = count + LIPI_KRAMAS;
  lipi_char_table_init(chars, arena, block, max_others);
  map->entries = entries;
  map->count = count;
  if (entries == NULL || next == NULL || parents == NULL || chars->others == NULL) {
    LIPI_FREE(parents);
    arena->failed = true;
    return;
  }
  if (count > 0) memcpy(entries, from->items, count * sizeof(lipi_entry));
  /* blank spaces and punctuation */
  for (const char *c = " \n\r\t,!@?%"; *c != '\0'; c++) {
    lipi_char_add(chars, (uint8_t)*c, LIPI_SKIP_CHAR);
  }
  /* The entry a text continues is the one without its last character. In the order of the texts a
   * start comes before everything it starts, so it is the entry before or one of its own starts. */
  size_t before = LIPI_NO_ENTRY;
  for (size_t i = 0; i < count; i++) {
    lipi_entry *entry = &entries[i];
    parents[i] = LIPI_NO_ENTRY;
    if (!entry->has_krama) {
      entry->krama = lipi_one_krama(lipi_krama_with_text(krama_texts, entry->text));
    }
    if (entry->kind == LIPI_KIND_NONE) entry->kind = (uint8_t)lipi_kind_of_kramas(entry->krama);
    entry->has_output =
        entry->krama.len > 1 || (entry->krama.len == 1 && entry->krama.items[0] != -1);
    entry->is_fully_read = entry->has_krama && entry->krama.len > 0;
    for (size_t k = 0; k < entry->krama.len; k++)
      if (entry->krama.items[k] == -1) entry->is_fully_read = false;
    if (entry->text.len == 0) continue;
    lipi_str head = lipi_without_last(entry->text);
    if (head.len == 0) {
      lipi_char_add(chars, lipi_single_char(entry->text), (unsigned)i);
    } else {
      size_t parent = before;
      while (parent != LIPI_NO_ENTRY && !lipi_str_eq(entries[parent].text, head)) {
        parent = parents[parent];
      }
      parents[i] = parent;
      if (parent != LIPI_NO_ENTRY) entries[parent].next_count++;
    }
    before = i;
  }
  /* each entry has a part of `next` */
  for (size_t i = 0; i < count; i++) {
    entries[i].next = next;
    next += entries[i].next_count;
    entries[i].next_count = 0;
  }
  for (size_t i = 0; i < count; i++) {
    if (parents[i] == LIPI_NO_ENTRY) continue;
    lipi_entry *parent = &entries[parents[i]];
    lipi_str text = entries[i].text;
    lipi_char_value *slot = (lipi_char_value *)&parent->next[parent->next_count++];
    slot->c = lipi_utf8_last(text.data, text.len);
    slot->value = (uint16_t)i;
  }
  LIPI_FREE(parents);
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    uint32_t c = lipi_single_char(krama_texts[i]);
    if (c != LIPI_END) lipi_char_add(chars, c, (unsigned)i | LIPI_DIRECT_KRAMA);
  }
  /* (a letter in some romanization schemes) */
  lipi_char_add(chars, '~', LIPI_SKIP_CHAR);
  lipi_arena_trim(arena, chars->others, max_others * sizeof(lipi_char_value),
                  chars->other_count * sizeof(lipi_char_value));
}

/** The block of the characters of a script without one of its own: Latin Extended Additional, of the
 * romanizations (ṛ ṭ ḍ ṇ ṣ ...) */
#define LIPI_DEFAULT_BLOCK 0x1E00

/** Adds a text that is read as the krama with the same text, if there is one */
static void lipi_add_own_text(lipi_entries *entries, const lipi_str *krama_texts, lipi_str text) {
  int krama = lipi_krama_with_text(krama_texts, text);
  lipi_entry entry;
  memset(&entry, 0, sizeof(entry));
  entry.text = text;
  entry.krama = lipi_one_krama(krama);
  entry.has_krama = krama != -1;
  entry.custom = -1;
  lipi_entries_insert(entries, &entry);
}

/** The sign of `dead_consonant_sign`, see there */
static size_t lipi_find_dead_consonant_sign(const lipi_script_data *data) {
  if (!data->is_brahmic) return LIPI_NO_ENTRY;
  for (size_t i = 0; i < data->map.count; i++) {
    const lipi_entry *entry = &data->map.entries[i];
    size_t halant_len = data->halant.len, len = entry->text.len;
    if (!entry->has_krama || entry->krama.len != 1 || len < halant_len) continue;
    if (lipi_kind_of_krama(entry->krama.items[0]) == LIPI_VYANJANA) continue;
    lipi_str end = lipi_str_of(entry->text.data + len - halant_len, halant_len);
    if (!lipi_str_eq(end, data->halant)) continue;
    uint32_t c = lipi_single_char(lipi_str_of(entry->text.data, len - halant_len));
    if (c != LIPI_END && lipi_kind_of_krama(lipi_krama_of_char(data, c)) == LIPI_VYANJANA) return i;
  }
  return LIPI_NO_ENTRY;
}

/**
 * `flags block typing_map kramas entries` (flags: `0` not a brahmic script, `1`, `2` with the schwa
 * property, `3` and `4` the same without letters for the vocalic r and l)
 */
static void lipi_read_script(lipi_script_data *data, size_t index) {
  lipi_arena *arena = &data->arena;
  lipi_str fields[5];
  lipi_fields(LIPI_DATA[LIPI_FIRST_SCRIPT + index], ' ', fields, 5);
  int flags = lipi_number(fields[0], 10, 0);
  uint32_t block = (uint32_t)lipi_number(fields[1], 16, 0);
  lipi_decoder decoder;
  lipi_decoder_init(&decoder, block);
  data->script = LIPI_NAMES[index].script;
  data->name = lipi_str_of(LIPI_NAMES[index].name, strlen(LIPI_NAMES[index].name));
  data->is_brahmic = flags != 0;
  data->deletes_schwa = flags == 2 || flags == 4;
  data->typing_map = (size_t)lipi_number(fields[2], 10, (int)LIPI_TYPING_MAPS);

  lipi_fields(lipi_decode(&decoder, arena, fields[3]), ',', data->krama_texts, LIPI_KRAMAS);
  if (data->is_brahmic) {
    data->halant = data->krama_texts[LIPI_KRAMA_HALANT];
    data->nuqta = data->krama_texts[LIPI_KRAMA_NUQTA];
  } else {
    data->halant = data->nuqta = lipi_str_of("", 0);
  }
  data->joiner = data->krama_texts[data->is_brahmic ? LIPI_KRAMA_HALANT : LIPI_KRAMA_SCHWA];

  lipi_entries entries = {NULL, 0, 0, false};
  lipi_read_entries(&entries, &decoder, arena, fields[4]);
  /* The data leaves out the entries that can be made from the rest: the krama texts of several
   * characters... */
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    lipi_str text = data->krama_texts[i];
    /* (Tamil ரு is ர + ு, not the vocalic r) */
    bool is_read = flags <= 2 || i < 37 || i > 44;
    if (is_read && text.len > 0 && lipi_single_char(text) == LIPI_END &&
        !lipi_entries_have(&entries, text)) {
      lipi_add_own_text(&entries, data->krama_texts, text);
    }
  }
  /* ...and the starts of longer texts. (They are added before the entry they are a start of.) */
  for (size_t i = 0; i < entries.count; i++) {
    lipi_str head = entries.items[i].text;
    while (head.len > 0 && !entries.failed) {
      head = lipi_without_last(head);
      if (head.len == 0 || lipi_entries_have(&entries, head)) break;
      lipi_add_own_text(&entries, data->krama_texts, head);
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

/* What was read so far (`NULL`: not yet) */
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
  lipi_script_data *data = (lipi_script_data *)LIPI_MALLOC(sizeof(lipi_script_data));
  if (data == NULL) return NULL;
  memset(data, 0, sizeof(*data));
  lipi_read_script(data, index);
  if (data->arena.failed) {
    lipi_free_script_data(data);
    return NULL;
  }
  void *first = lipi_store_once(&lipi_all_script_data[index], data);
  if (first != data) lipi_free_script_data(data);
  return (const lipi_script_data *)first;
}

/** The index of a script in the list, `LIPI_SCRIPTS` if it is not one */
LIPI_INLINE size_t lipi_script_index(lipi_script script) {
  /* (the ids go up, a few are not used: the index is at most `id - 1`) */
  size_t index = (size_t)script;
  if (index > LIPI_SCRIPTS) index = LIPI_SCRIPTS;
  while (index > 0 && LIPI_NAMES[index - 1].script != script) index--;
  return index == 0 ? LIPI_SCRIPTS : index - 1;
}

/** The data of a script by its index, decoded on its first use. `NULL` if there is no memory. */
LIPI_INLINE const lipi_script_data *lipi_get_script_data(size_t index) {
  void *data = lipi_load_once(&lipi_all_script_data[index]);
  return LIPI_LIKELY(data != NULL) ? (const lipi_script_data *)data : lipi_load_script(index);
}

/** `parent entries customs`: the entries are the ones that differ from the typing map `parent` */
static void lipi_read_typing_entries(lipi_entries *entries, lipi_arena *arena, size_t index) {
  lipi_str fields[2];
  lipi_fields(LIPI_DATA[LIPI_FIRST_TYPING_MAP + index], ' ', fields, 2);
  int parent = lipi_number(fields[0], 10, -1);
  if (parent >= 0) lipi_read_typing_entries(entries, arena, (size_t)parent);
  lipi_decoder decoder;
  lipi_decoder_init(&decoder, 0);
  lipi_read_entries(entries, &decoder, arena, fields[1]);
}

static void lipi_read_custom_chars(lipi_typing_map *typing_map, lipi_str text) {
  lipi_str rest = lipi_items(text), item;
  size_t count = 0;
  while (lipi_next_item(&rest, ',', &item)) count++;
  typing_map->customs = LIPI_ARENA_ARRAY(&typing_map->arena, lipi_custom_char, count);
  if (typing_map->customs == NULL) return;
  rest = lipi_items(text);
  while (lipi_next_item(&rest, ',', &item)) {
    lipi_str fields[3];
    lipi_fields(item, ':', fields, 3);
    lipi_custom_char *custom = &typing_map->customs[typing_map->custom_count++];
    custom->text = fields[0];
    custom->key = lipi_number(fields[1], 10, -1);
    custom->kind = (lipi_kind)lipi_number(fields[2], 10, LIPI_KIND_NONE);
  }
}

static void lipi_free_typing_map(lipi_typing_map *typing_map) {
  if (typing_map == NULL) return;
  lipi_arena_free(&typing_map->arena);
  LIPI_FREE(typing_map);
}

static size_t lipi_normal_index(void) { return lipi_script_index(LIPI_SCRIPT_NORMAL); }

LIPI_COLD const lipi_typing_map *lipi_load_typing_map(size_t index) {
  const lipi_script_data *normal = lipi_get_script_data(lipi_normal_index());
  lipi_typing_map *typing_map = (lipi_typing_map *)LIPI_MALLOC(sizeof(lipi_typing_map));
  if (normal == NULL || typing_map == NULL) {
    LIPI_FREE(typing_map);
    return NULL;
  }
  memset(typing_map, 0, sizeof(*typing_map));
  lipi_arena *arena = &typing_map->arena;
  lipi_entries entries = {NULL, 0, 0, false};
  if (index < LIPI_TYPING_MAPS) {
    lipi_str fields[3];
    lipi_fields(LIPI_DATA[LIPI_FIRST_TYPING_MAP + index], ' ', fields, 3);
    lipi_read_typing_entries(&entries, arena, index);
    lipi_read_custom_chars(typing_map, fields[2]);
  }
  lipi_build_map(&typing_map->map, arena, &entries, normal->krama_texts, LIPI_DEFAULT_BLOCK);
  LIPI_FREE(entries.items);
  if (arena->failed || entries.failed) {
    lipi_free_typing_map(typing_map);
    return NULL;
  }
  void *first = lipi_store_once(&lipi_all_typing_maps[index], typing_map);
  if (first != typing_map) lipi_free_typing_map(typing_map);
  return (const lipi_typing_map *)first;
}

/** The typing map of a script, built on its first use: only typing and the options with the typing
 * characters read it. `NULL` if there is no memory. */
static const lipi_typing_map *lipi_get_typing_map(const lipi_script_data *data) {
  void *map = lipi_load_once(&lipi_all_typing_maps[data->typing_map]);
  return map != NULL ? (const lipi_typing_map *)map : lipi_load_typing_map(data->typing_map);
}

/* ---- The custom options ---- */

/** A rule of a custom option, on kramas */
typedef struct lipi_rule {
  /**
   * true: checked in the input, `to_replace` that comes before any one of `following`.
   * false: checked in the output, after every krama that is written: any one of `to_replace`.
   */
  bool is_prev;
  lipi_kramas to_replace;
  lipi_kramas following;
  lipi_kramas replace_with;
  /** (not for `is_prev`) if it is not empty it is written instead of `replace_with` */
  lipi_str replace_text;
} lipi_rule;

typedef struct lipi_option {
  /** The scripts it applies to */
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

/** `from to rules`, the rules: `prev:<prev>:<following>:<replace_with>` or
 * `direct:<to_replace>:<replace_with>:<replace_text>` */
static void lipi_read_option(lipi_option *option, lipi_arena *arena, lipi_str text) {
  lipi_str fields[3], item;
  lipi_fields(text, ' ', fields, 3);
  option->from = fields[0];
  option->to = fields[1];
  size_t count = 0;
  lipi_str rest = lipi_items(fields[2]);
  while (lipi_next_item(&rest, ';', &item)) count++;
  option->rules = LIPI_ARENA_ARRAY(arena, lipi_rule, count);
  if (option->rules == NULL) return;
  rest = lipi_items(fields[2]);
  while (lipi_next_item(&rest, ';', &item)) {
    lipi_str parts[4];
    lipi_fields(item, ':', parts, 4);
    lipi_rule *rule = &option->rules[option->rule_count++];
    rule->is_prev = lipi_str_is(parts[0], "prev");
    rule->to_replace = lipi_read_kramas(arena, parts[1]);
    if (rule->is_prev) {
      rule->following = lipi_read_kramas(arena, parts[2]);
      rule->replace_with = lipi_read_kramas(arena, parts[3]);
    } else {
      rule->replace_with = lipi_read_kramas(arena, parts[2]);
      rule->replace_text = parts[3];
    }
  }
}

/** The options by their bit. `NULL` if there is no memory. */
static const lipi_options *lipi_get_options(void) {
  void *loaded = lipi_load_once(&lipi_all_options);
  if (loaded != NULL) return (const lipi_options *)loaded;
  lipi_options *options = (lipi_options *)LIPI_MALLOC(sizeof(lipi_options));
  if (options == NULL) return NULL;
  memset(options, 0, sizeof(*options));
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

/** - `list`: script names and types */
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

static bool lipi_option_is_for(const lipi_option *option, const lipi_script_data *from,
                               const lipi_script_data *to) {
  return lipi_list_has_script(option->from, from) && lipi_list_has_script(option->to, to);
}

/* ---- Making the action table ---- */

static lipi_action lipi_krama_item(const lipi_script_data *data, int krama) {
  lipi_str text = lipi_krama_text(data, krama);
  lipi_kind kind = lipi_kind_of_krama(krama);
  bool is_halant = krama == LIPI_KRAMA_HALANT;
  /* (only the halant of `LIPI_KRAMA_HALANT` is written without a joiner, see `load_kramas`) */
  bool is_slow = data->is_brahmic ? lipi_str_eq(text, data->nuqta) ||
                                        (!is_halant && lipi_str_eq(text, data->halant))
                                  : is_halant || kind == LIPI_MATRA;
  unsigned index = (unsigned)krama | (kind == LIPI_VYANJANA ? LIPI_AFTER_VYANJANA : 0);
  return (lipi_action)index << LIPI_ACTION_KRAMA_SHIFT | (is_slow ? LIPI_SLOW : 0);
}

/**
 * The item of an entry, without the classes of its characters. Left to the step (`LIPI_SLOW`) are:
 * - a text of several kramas, or which is only the start of longer ones
 * - ॐ as several characters (`AUM`): after a vyanjana or inside a word it is not read as ॐ
 * - one of another kind than its krama
 * - one which more than two characters continue
 */
static lipi_usual_entry lipi_make_usual_entry(const lipi_script_data *data, const lipi_entry *entry,
                                              uint32_t block_id) {
  lipi_usual_entry usual = {LIPI_SLOW, {0, 0}, {0, 0}};
  int krama = entry->krama.len == 1 ? entry->krama.items[0] : -1;
  bool is_read_alone =
      krama > 0 || (krama == LIPI_KRAMA_OM && lipi_single_char(entry->text) != LIPI_END);
  if (is_read_alone && entry->kind == (uint8_t)lipi_kind_of_krama(krama)) {
    usual.item = lipi_krama_item(data, krama);
  }
  int used = 0;
  for (size_t i = 0; i < entry->next_count; i++) {
    uint32_t c = entry->next[i].c;
    if (c >= 128 && c >> 7 != block_id) {
      usual.item |= LIPI_NO_INDEX_CLASS;
    } else if (used < 2) {
      usual.next[used] = (uint8_t)(c < 128 ? c : 128 | (c & 127));
      usual.longer[used++] = entry->next[i].value;
    } else {
      usual.item |= LIPI_SLOW;
    }
  }
  return usual;
}

LIPI_COLD const lipi_usual_chars *lipi_load_usual_chars(const lipi_script_data *data) {
  const lipi_map *map = &data->map;
  size_t size = sizeof(lipi_usual_chars) + map->count * sizeof(lipi_usual_entry);
  lipi_usual_chars *usual = (lipi_usual_chars *)LIPI_MALLOC(size);
  if (usual == NULL) return NULL;
  memset(usual, 0, size);
  usual->entry_items = (lipi_usual_entry *)(usual + 1);
  uint32_t id = map->chars.block_id;
  bool has_block = data->is_brahmic && id << 7 >= 0x800 && id << 7 < 0xD800;
  usual->block_id = has_block ? id : UINT32_MAX;
  usual->block_key =
      has_block ? 0x800000 | (0x80 | (id << 1 & 0x3F)) << 8 | 0xE0 | id >> 5 : UINT32_MAX;
  /* the class of each character, as they come up (with more than `LIPI_CLASSES` some share one) */
  lipi_action classes[LIPI_NO_INDEX] = {0};
  unsigned used = 0;
  for (size_t i = 0; i < map->count; i++) {
    lipi_usual_entry *entry = &usual->entry_items[i];
    *entry = lipi_make_usual_entry(data, &map->entries[i], usual->block_id);
    if (i == data->dead_consonant_sign) entry->item |= LIPI_SLOW;
    for (int n = 0; n < 2; n++) {
      unsigned next = entry->next[n];
      if (next == 0) continue;
      if (classes[next] == 0) classes[next] = (lipi_action)1 << (used++ % LIPI_CLASSES);
      entry->item |= classes[next];
    }
  }
  for (uint32_t i = 0; i <= LIPI_NO_INDEX; i++) {
    lipi_action *item = &usual->items[i];
    *item = LIPI_SLOW | (i == LIPI_NO_INDEX ? LIPI_NO_INDEX_CLASS << LIPI_CLASS_SHIFT : 0);
    /* (NUL is always left to the step, `0` is no character in `lipi_usual_entry`) */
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
  /* (the slots are all that changes in the data of a script after it was read) */
  void *first = lipi_store_once(&((lipi_script_data *)data)->usual_chars, usual);
  if (first != usual) LIPI_FREE(usual);
  return (const lipi_usual_chars *)first;
}

/** The action table when reading this script (not for typing). `NULL` if there is no memory. */
LIPI_INLINE const lipi_usual_chars *lipi_get_usual_chars(const lipi_script_data *data) {
  void *usual = lipi_load_once(&((lipi_script_data *)data)->usual_chars);
  return LIPI_LIKELY(usual != NULL) ? (const lipi_usual_chars *)usual : lipi_load_usual_chars(data);
}

#endif
