/* Shared engine/typing helpers: recent-item context, Unicode checks, and checkpoints. */
#ifndef LIPI_HELPERS_H
#define LIPI_HELPERS_H

#include "generated/alphabetic.h"
#include "script_data.h"

/*
 * Packed history of up to 3 recently read items:
 *   byte 3      : item count (0..3)
 *   bytes 2..0  : items oldest-to-newest (each byte: `lipi_kind | LIPI_NUQTA_BIT?`)
 */
typedef uint32_t lipi_prev;

#define LIPI_NUQTA_BIT 0x10u

LIPI_INLINE size_t lipi_prev_count(lipi_prev prev) { return prev >> 24; }

LIPI_INLINE lipi_prev lipi_prev_push(lipi_prev prev, lipi_kind kind, bool is_nuqta) {
  uint32_t count = prev >> 24;
  if (count < 3) count++;
  return count << 24 | (prev << 8 & 0xFFFFFF) | (uint32_t)kind | (is_nuqta ? LIPI_NUQTA_BIT : 0);
}

LIPI_INLINE bool lipi_prev_last_is_vyanjana(lipi_prev prev) {
  return (prev & 0x0F) == LIPI_VYANJANA;
}

/** True if the last item is a vyanjana, or a vyanjana followed by a nuqta (क + ़). */
LIPI_INLINE bool lipi_prev_ends_with_vyanjana(lipi_prev prev) {
  return lipi_prev_last_is_vyanjana(prev) ||
         (prev & (0x0F00u | LIPI_NUQTA_BIT)) == ((uint32_t)LIPI_VYANJANA << 8 | LIPI_NUQTA_BIT);
}

/** Clears context after a complete syllable: vyanjana (+ optional nuqta) + mAtrA. */
LIPI_INLINE lipi_prev lipi_prev_clear_syllable(lipi_prev prev) {
  return (prev & 0x0F) == LIPI_MATRA && lipi_prev_ends_with_vyanjana(prev >> 8) ? 0 : prev;
}

/** Tamil-Extended superscript digits: ² ³ ⁴ */
LIPI_INLINE bool lipi_is_superscript(uint32_t c) { return c == 0xB2 || c == 0xB3 || c == 0x2074; }

/** Vedic svaras: ॒ ॑ ᳚ ᳛ */
LIPI_INLINE bool lipi_is_vedic_svara(uint32_t c) {
  return c == 0x0952 || c == 0x0951 || c == 0x1CDA || c == 0x1CDB;
}

/** Combining Diacritical Marks (U+0300..U+036F), used in NFD Latin letters. */
LIPI_INLINE bool lipi_is_latin_mark(uint32_t c) { return c >= 0x0300 && c <= 0x036F; }

/** Unicode `Alphabetic` property (delta-LEB128 table in `generated/alphabetic.h`). */
static bool lipi_is_alphabetic(uint32_t c) {
  if (c < 128) return (c | 0x20) >= 'a' && (c | 0x20) <= 'z';
  uint32_t cp = 0;
  bool alpha = false;
  for (size_t i = 0; i < sizeof(LIPI_ALPHABETIC_CHANGES);) {
    int shift = 0;
    uint8_t byte;
    do {
      byte = LIPI_ALPHABETIC_CHANGES[i++];
      cp += (uint32_t)(byte & 0x7F) << shift;
      shift += 7;
    } while (byte & 0x80);
    if (c < cp) return alpha;
    alpha = !alpha;
  }
  return false;
}

static bool lipi_is_in_word(uint32_t c) { return lipi_is_alphabetic(c) || lipi_is_latin_mark(c); }

static bool lipi_is_standard_scheme(const lipi_script_data *data) {
  return data->script == LIPI_SCRIPT_SLP1 || data->script == LIPI_SCRIPT_HARVARD_KYOTO ||
         data->script == LIPI_SCRIPT_ITRANS || data->script == LIPI_SCRIPT_IAST;
}

/** Between two romanizations involving a standard scheme, ॐ is matched only at word start. */
static bool lipi_is_om_only_at_word_start(const lipi_script_data *from,
                                          const lipi_script_data *to) {
  return !from->is_brahmic && !to->is_brahmic &&
         (lipi_is_standard_scheme(from) || lipi_is_standard_scheme(to));
}

typedef enum lipi_mode {
  LIPI_MODE_NONE,
  LIPI_BRAHMIC_TO_OTHER,
  LIPI_OTHER_TO_BRAHMIC,
  LIPI_TYPING_TO_OTHER
} lipi_mode;

typedef struct lipi_checkpoint {
  size_t in_pos;
  size_t out_len;
  lipi_prev prev;
} lipi_checkpoint;

typedef struct lipi_checkpoints {
  lipi_checkpoint before_last;
  lipi_checkpoint end;
  size_t last_entry;
} lipi_checkpoints;

#define LIPI_TEXT_UNITS 8
#define LIPI_NOT_USUAL 0xFF
#define LIPI_ROOM 32
#define LIPI_NO_POS ((size_t)-1)
#define LIPI_NEXT_FROM_INPUT (-2)

typedef struct lipi_usual_char {
  size_t index;
  size_t len;
} lipi_usual_char;

typedef struct lipi_item {
  lipi_str text;
  lipi_str output; /* literal output when no kramas apply */
  lipi_kramas kramas;
  lipi_kind kind;
  bool is_halant;
  bool has_next;
  bool ends_context;
} lipi_item;

#endif
