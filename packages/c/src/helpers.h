/* What both encodings of the engine and typing share: the context, and the characters with a meaning
 * of their own. */
#ifndef LIPI_HELPERS_H
#define LIPI_HELPERS_H

#include "generated/alphabetic.h"
#include "script_data.h"

/**
 * The last (at most 3) items read, in one number:
 *
 *   byte 3: how many they are
 *   bytes 2, 1, 0: the items, the last one in byte 0: its `lipi_kind`, and `LIPI_NUQTA_BIT`
 */
typedef uint32_t lipi_prev;

#define LIPI_NUQTA_BIT 0x10u

/** Typing: if this is 0, the context can be cleared */
LIPI_INLINE size_t lipi_prev_count(lipi_prev prev) { return prev >> 24; }

LIPI_INLINE lipi_prev lipi_prev_push(lipi_prev prev, lipi_kind kind, bool is_nuqta) {
  uint32_t count = prev >> 24;
  if (count < 3) count++;
  return count << 24 | (prev << 8 & 0xFFFFFF) | (uint32_t)kind | (is_nuqta ? LIPI_NUQTA_BIT : 0);
}

LIPI_INLINE bool lipi_prev_last_is_vyanjana(lipi_prev prev) {
  return (prev & 0x0F) == LIPI_VYANJANA;
}

/**
 * The last item is a vyanjana, or a vyanjana and its nuqta (क़ as क + ़). A mAtrA goes right after a
 * vyanjana, but the inherent vowel and a late halant also after the nuqta.
 */
LIPI_INLINE bool lipi_prev_ends_with_vyanjana(lipi_prev prev) {
  return lipi_prev_last_is_vyanjana(prev) ||
         (prev & (0x0F00u | LIPI_NUQTA_BIT)) == ((uint32_t)LIPI_VYANJANA << 8 | LIPI_NUQTA_BIT);
}

/** Cleared if it is a vyanjana (+ nuqta) + mAtrA: the syllable is complete */
LIPI_INLINE lipi_prev lipi_prev_clear_syllable(lipi_prev prev) {
  return (prev & 0x0F) == LIPI_MATRA && lipi_prev_ends_with_vyanjana(prev >> 8) ? 0 : prev;
}

/** A Tamil-Extended superscript number: ² ³ ⁴ */
LIPI_INLINE bool lipi_is_superscript(uint32_t c) { return c == 0xB2 || c == 0xB3 || c == 0x2074; }

/** ॒ ॑ ᳚ ᳛ */
LIPI_INLINE bool lipi_is_vedic_svara(uint32_t c) {
  return c == 0x0952 || c == 0x0951 || c == 0x1CDA || c == 0x1CDB;
}

/** A Combining Diacritical Mark (U+0300 - U+036F), the marks of decomposed Latin letters (ā as
 * a + U+0304, ḥ as h + U+0323) */
LIPI_INLINE bool lipi_is_latin_mark(uint32_t c) { return c >= 0x0300 && c <= 0x036F; }

/** A letter: the Unicode `Alphabetic` property */
static bool lipi_is_alphabetic(uint32_t c) {
  if (c < 128) return (c | 0x20) >= 'a' && (c | 0x20) <= 'z';
  uint32_t change = 0;
  bool is_alphabetic = false;
  for (size_t i = 0; i < sizeof(LIPI_ALPHABETIC_CHANGES);) {
    int shift = 0;
    uint8_t byte;
    do {
      byte = LIPI_ALPHABETIC_CHANGES[i++];
      change += (uint32_t)(byte & 0x7F) << shift;
      shift += 7;
    } while (byte & 0x80);
    if (c < change) return is_alphabetic;
    is_alphabetic = !is_alphabetic;
  }
  return false;
}

/** A character of a word */
static bool lipi_is_in_word(uint32_t c) { return lipi_is_alphabetic(c) || lipi_is_latin_mark(c); }

static bool lipi_is_standard_scheme(const lipi_script_data *data) {
  return data->script == LIPI_SCRIPT_SLP1 || data->script == LIPI_SCRIPT_HARVARD_KYOTO ||
         data->script == LIPI_SCRIPT_ITRANS || data->script == LIPI_SCRIPT_IAST;
}

/**
 * Between two romanizations, one of them a standard scheme, ॐ is read only at the start of a word
 * (there is no vyanjana context to tell `logoṃ` लोगों from ॐ). Normal and Romanized are kept as they
 * were.
 */
static bool lipi_is_om_only_at_word_start(const lipi_script_data *from,
                                          const lipi_script_data *to) {
  return !from->is_brahmic && !to->is_brahmic &&
         (lipi_is_standard_scheme(from) || lipi_is_standard_scheme(to));
}

/** How the items read before are used, from the types of the two scripts */
typedef enum lipi_mode {
  /** brahmic -> brahmic, or other -> other without typing: not at all */
  LIPI_MODE_NONE,
  /** the inherent vowel (schwa) is written after a vyanjana */
  LIPI_BRAHMIC_TO_OTHER,
  /** a vowel after a vyanjana is its mAtrA, a vyanjana without a vowel takes the halant */
  LIPI_OTHER_TO_BRAHMIC,
  /** typing (`Normal`) into an `other` script: only the length of the context is used */
  LIPI_TYPING_TO_OTHER
} lipi_mode;

/** Where typing can resume: a place between two tokens of the input */
typedef struct lipi_checkpoint {
  /** position in the input */
  size_t in_pos;
  /** length of the output for the input before it, which is settled */
  size_t out_len;
  /** the context there */
  lipi_prev prev;
} lipi_checkpoint;

/**
 * The two places where the next key can resume. Typing into Devanagari, after `k` (क्) `before_last`
 * is before it and `end` after it. `h` continues it to `kh`, so it resumes at `before_last` and
 * reads `kh`. `a` does not, so it resumes at `end`.
 */
typedef struct lipi_checkpoints {
  /** before the last token */
  lipi_checkpoint before_last;
  /** after it, or the same as `before_last` if every key can change it */
  lipi_checkpoint end;
  /** The entry of the map of the last token, or `LIPI_NO_ENTRY` */
  size_t last_entry;
} lipi_checkpoints;

/** The units of a text that are stored in place (and written with one store) */
#define LIPI_TEXT_UNITS 8
/** See `usual_len` of `lipi_krama` */
#define LIPI_NOT_USUAL 0xFF
/** Units that are free in the output at the start of a step of the loop of the usual characters */
#define LIPI_ROOM 32

/** A character of the input of the loop of the usual ones */
typedef struct lipi_usual_char {
  /** In `items` of `lipi_usual_chars` */
  size_t index;
  size_t len;
} lipi_usual_char;

/** What is read at a position: a krama, or a text that is copied */
typedef struct lipi_item {
  /** The text read */
  lipi_str text;
  /** What is written for it: the text, if it has no kramas */
  lipi_str output;
  lipi_kramas kramas;
  /** Its kind in the brahmic script of the pair */
  lipi_kind kind;
  bool is_halant;
  /** Typing: longer keys start with this one, the context is kept while they can follow */
  bool has_next;
  /** Nothing before it matters for what comes after it */
  bool ends_context;
} lipi_item;

#endif
