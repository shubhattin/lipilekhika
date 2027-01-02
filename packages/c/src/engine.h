/*
 * The transliteration engine. This file is included once for each encoding (`lipilekhika.c`), with
 * LIPI_UTF16 as 0 or 1: what is written as `FN(name)` is `name_u8` or `name_u16`. For the languages
 * whose strings are UTF-16 a transliteration in UTF-8 would be converted twice, which costs more
 * than the transliteration.
 *
 * The input is read once, from the start to the end, by two functions:
 *
 * - `step` reads the text at a position, whatever it is:
 *   1. A character that is copied as it is (space, punctuation, an ASCII digit when native numerals
 *      are off) or a preserved custom character.
 *   2. Step 1 (`match`): the longest text of the text to krama map at this position.
 *   3. Step 2: a character without a match (or a match without a krama of its own) is the krama with
 *      the same text. An unknown character is copied.
 *
 *   Before an item is written `join` looks at the last ones: between a brahmic and an `other` script
 *   the inherent vowel, the halant and the mAtrA form of a vowel depend on what came before. After it
 *   the custom rules of the enabled options are applied.
 * - `read_usual` is a loop for the usual characters, the ones that are read on their own (or as a text
 *   of them) and written as one krama. What to do with one is a number of the action table of the
 *   script (`lipi_usual_chars`), and one check tells if the next character could make a longer text
 *   with it. Everything else is left to `step`: the loop only makes the usual case fast.
 *
 * UTF-8 is not trusted: a character is only read when its bytes are valid, by both functions.
 */

#if LIPI_UTF16
#define UNIT uint16_t
#define FN(name) name##_u16
#else
#define UNIT uint8_t
#define FN(name) name##_u8
#endif

/* ---- The encoding ---- */

/** A krama as it is written. (Also the text that joins the items.) */
typedef struct FN(lipi_krama) {
  union {
    UNIT units[LIPI_TEXT_UNITS];
    uint64_t align;
  } text;
  /** The length of the text, more than `LIPI_TEXT_UNITS` if it is not in `text` (UTF-8 only) */
  uint8_t len;
  /** `len`, or `LIPI_NOT_USUAL` if the loop of the usual characters has to look at it: the text is
   * too long, or ends with a superscript */
  uint8_t usual_len;
  /** The text ends with a Tamil-Extended superscript */
  bool ends_with_superscript;
  /** The krama whose text this is or ends with: after a vyanjana (to a brahmic script) it is the
   * mAtrA of a svara */
  uint8_t written;
  /** The joiner is before the text of `written` */
  bool has_joiner;
} FN(lipi_krama);

/** The character at `pos`, `LIPI_END` at the end of the text */
LIPI_INLINE uint32_t FN(char_at)(const UNIT *text, size_t len, size_t pos) {
#if LIPI_UTF16
  if (pos >= len) return LIPI_END;
  uint32_t unit = text[pos];
  if (LIPI_LIKELY((unit & 0xF800) != 0xD800)) return unit;
  /* (a surrogate without its other half is U+FFFD) */
  uint32_t next = pos + 1 < len ? text[pos + 1] : 0;
  if (unit >= 0xDC00 || (next & 0xFC00) != 0xDC00) return LIPI_REPLACEMENT;
  return 0x10000 + ((unit & 0x3FF) << 10 | (next & 0x3FF));
#else
  return lipi_utf8_at((const char *)text, len, pos);
#endif
}

/** The last character of a text that was read or written before, `LIPI_END` if it is empty */
LIPI_INLINE uint32_t FN(last_char)(const UNIT *text, size_t len) {
#if LIPI_UTF16
  if (len == 0) return LIPI_END;
  uint32_t unit = text[len - 1];
  if (LIPI_LIKELY((unit & 0xF800) != 0xD800)) return unit;
  uint32_t before = len > 1 ? text[len - 2] : 0;
  if (unit < 0xDC00 || (before & 0xFC00) != 0xD800) return LIPI_REPLACEMENT;
  return 0x10000 + ((before & 0x3FF) << 10 | (unit & 0x3FF));
#else
  return lipi_utf8_last((const char *)text, len);
#endif
}

LIPI_INLINE size_t FN(char_len)(uint32_t c) {
#if LIPI_UTF16
  return c < 0x10000 ? 1 : 2;
#else
  return lipi_utf8_len(c);
#endif
}

/** The units of a text */
static size_t FN(encoded_len)(lipi_str text) {
#if LIPI_UTF16
  size_t len = 0;
  for (size_t i = 0; i < text.len; i++) {
    uint8_t byte = (uint8_t)text.data[i];
    len += ((byte & 0xC0) != 0x80) + (size_t)(byte >= 0xF0);
  }
  return len;
#else
  return text.len;
#endif
}

/** Writes a text, there has to be room for its `encoded_len` */
static void FN(encode)(UNIT *at, lipi_str text) {
#if LIPI_UTF16
  for (size_t pos = 0; pos < text.len;) {
    uint32_t c = lipi_str_at(text, pos);
    pos += lipi_utf8_len(c);
    if (c < 0x10000) {
      *at++ = (UNIT)c;
    } else {
      *at++ = (UNIT)(0xD7C0 + (c >> 10));
      *at++ = (UNIT)(0xDC00 | (c & 0x3FF));
    }
  }
#else
  if (text.len > 0) memcpy(at, text.data, text.len);
#endif
}

static bool FN(units_are)(const UNIT *units, size_t len, lipi_str text) {
#if LIPI_UTF16
  if (len != FN(encoded_len)(text)) return false;
  for (size_t at = 0, pos = 0; pos < text.len;) {
    uint32_t c = lipi_str_at(text, pos);
    if (c != FN(char_at)(units, len, at)) return false;
    pos += lipi_utf8_len(c);
    at += FN(char_len)(c);
  }
  return true;
#else
  return lipi_str_eq(lipi_str_of((const char *)units, len), text);
#endif
}

/** The krama with the text of `joiner` and `text` together */
static FN(lipi_krama) FN(make_krama)(lipi_str joiner, lipi_str text) {
  FN(lipi_krama) krama;
  memset(&krama, 0, sizeof(krama));
  size_t joiner_len = FN(encoded_len)(joiner), len = joiner_len + FN(encoded_len)(text);
  krama.len = (uint8_t)len;
  if (len <= LIPI_TEXT_UNITS) {
    FN(encode)(krama.text.units, joiner);
    FN(encode)(krama.text.units + joiner_len, text);
  }
  krama.ends_with_superscript = lipi_is_superscript(lipi_utf8_last(text.data, text.len));
  bool is_usual = len <= LIPI_TEXT_UNITS && !krama.ends_with_superscript;
  krama.usual_len = is_usual ? krama.len : LIPI_NOT_USUAL;
  return krama;
}

/** Sets a krama in both halves, see `load_kramas` */
static void FN(set_krama)(FN(lipi_krama) * kramas, size_t at, lipi_str text, lipi_str joiner,
                          size_t written, lipi_str written_text) {
  FN(lipi_krama) *alone = &kramas[at], *after = &kramas[LIPI_AFTER_VYANJANA + at];
  *alone = FN(make_krama)(lipi_str_of("", 0), text);
  alone->written = (uint8_t)at;
  *after = FN(make_krama)(joiner, written_text);
  after->written = (uint8_t)written;
  after->has_joiner = joiner.len > 0;
}

/** (the slots are all that changes in the data of a script after it was read) */
LIPI_INLINE void *volatile *FN(kramas_slot)(const lipi_script_data *data) {
#if LIPI_UTF16
  return &((lipi_script_data *)data)->utf16_kramas;
#else
  return &((lipi_script_data *)data)->utf8_kramas;
#endif
}

/**
 * The kramas of a script in this encoding: on their own, and from `LIPI_AFTER_VYANJANA` on as they are
 * written after a vyanjana that still needs its joiner (the inherent vowel from a brahmic script, the
 * halant to one): the joiner and the krama, or of a vowel its mAtrA. So what is written for a character
 * is always one of them, and the loop of the usual characters only chooses the half. Both start with the
 * kramas, and have the ASCII characters as they are copied from `LIPI_FIRST_COPY` on.
 *
 * `NULL` if there is no memory.
 */
LIPI_COLD const FN(lipi_krama) * FN(load_kramas)(const lipi_script_data *data) {
  const size_t size = 2 * LIPI_AFTER_VYANJANA * sizeof(FN(lipi_krama));
  FN(lipi_krama) *kramas = (FN(lipi_krama) *)LIPI_MALLOC(size);
  if (kramas == NULL) return NULL;
  /* (the places without a krama are never read) */
  memset(kramas, 0, size);
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    lipi_str text = data->krama_texts[i], joiner = data->joiner;
    lipi_kind kind = lipi_kind_of_krama(i);
    int written = i;
    if (kind == LIPI_SVARA && data->is_brahmic) {
      /* (A svara is followed by its mAtrA. A short and a long vowel written the same have the mAtrA of
       * the short one.) */
      bool is_same = i >= 3 && lipi_str_eq(text, data->krama_texts[i - 2]);
      written = is_same ? i - 1 : i + 1;
      joiner.len = 0;
    } else if (kind == LIPI_MATRA || i == LIPI_KRAMA_HALANT) {
      joiner.len = 0;
    }
    FN(set_krama)(kramas, (size_t)i, text, joiner, (size_t)written, data->krama_texts[written]);
  }
  for (size_t i = 0; i < 128; i++) {
    char c = (char)i;
    lipi_str text = lipi_str_of(&c, 1);
    FN(set_krama)(kramas, LIPI_FIRST_COPY + i, text, data->joiner, LIPI_FIRST_COPY + i, text);
  }
  void *first = lipi_store_once(FN(kramas_slot)(data), kramas);
  if (first != kramas) LIPI_FREE(kramas);
  return (const FN(lipi_krama) *)first;
}

/** The kramas of a script, see `load_kramas` */
LIPI_INLINE const FN(lipi_krama) * FN(get_kramas)(const lipi_script_data *data) {
  void *kramas = lipi_load_once(FN(kramas_slot)(data));
  return LIPI_LIKELY(kramas != NULL) ? (const FN(lipi_krama) *)kramas : FN(load_kramas)(data);
}

/* ---- What a transliteration works with ---- */

/** The data of the two scripts, and the options resolved once */
typedef struct FN(lipi_config) {
  const lipi_script_data *from;
  const lipi_script_data *to;
  /** The brahmic script of the two (`to` if there is none), whose krama kinds are used */
  const lipi_script_data *brahmic;
  lipi_mode mode;
  bool is_to_tamil_ext;
  bool is_from_tamil_ext;
  bool use_native_numerals;
  bool include_inherent_vowel;
  /** (only for the tests: everything is left to the step) */
  bool has_no_usual_loop;
  /** The map that is read: the keys of the target script (in typing mode, or with the
   * `normal_to_all:use_typing_chars` option), else the one of the source script */
  const lipi_map *map;
  /** The custom characters of the target script, if its keys are read, else `NULL` */
  const lipi_custom_char *customs;
  const FN(lipi_krama) * kramas;
  /** What joins the items: the halant (to a brahmic script), else the inherent vowel */
  FN(lipi_krama) joiner;
  /** `joiner` is not the one in `kramas` */
  bool has_custom_joiner;
  /** The enabled custom options which have rules */
  uint32_t rule_mask;
  const lipi_option *options;
  /** the `all_to_normal:preserve_specific_chars` option: the typing map of the source script, whose
   * keys are written for its custom characters */
  const lipi_typing_map *preserved_chars;
} FN(lipi_config);

/** The keys of the target script are read. `false` if there is no memory. */
static bool FN(read_typing_chars)(FN(lipi_config) * config) {
  const lipi_typing_map *typing_map = lipi_get_typing_map(config->to);
  if (typing_map == NULL) return false;
  config->map = &typing_map->map;
  config->customs = typing_map->customs;
  return true;
}

/** Without custom options. `false` if there is no memory. */
static bool FN(config_init)(FN(lipi_config) * config, const lipi_script_data *from,
                            const lipi_script_data *to, bool is_typing) {
  memset(config, 0, sizeof(*config));
  const FN(lipi_krama) *kramas = FN(get_kramas)(to);
  if (kramas == NULL) return false;
  config->from = from;
  config->to = to;
  config->mode = from->is_brahmic && !to->is_brahmic   ? LIPI_BRAHMIC_TO_OTHER
                 : !from->is_brahmic && to->is_brahmic ? LIPI_OTHER_TO_BRAHMIC
                 : is_typing                           ? LIPI_TYPING_TO_OTHER
                                                       : LIPI_MODE_NONE;
  config->brahmic = config->mode == LIPI_BRAHMIC_TO_OTHER ? from : to;
  config->is_to_tamil_ext = to->script == LIPI_SCRIPT_TAMIL_EXTENDED;
  config->is_from_tamil_ext = from->script == LIPI_SCRIPT_TAMIL_EXTENDED;
  config->use_native_numerals = true;
  config->map = &from->map;
  config->kramas = kramas;
  config->joiner = kramas[to->is_brahmic ? LIPI_KRAMA_HALANT : LIPI_KRAMA_SCHWA];
  return !is_typing || FN(read_typing_chars)(config);
}

/** The `all_to_sinhala:use_conjunct_enabling_halant` option: the halant and a ZWJ */
static void FN(join_with_zwj)(FN(lipi_config) * config) {
  config->joiner = FN(make_krama)(config->to->halant, lipi_str_of("\342\200\215", 3));
  config->has_custom_joiner = true;
}

/** The custom options (the ones that are for the two scripts). `false` if there is no memory. */
static bool FN(config_options)(FN(lipi_config) * config, uint32_t enabled) {
  const lipi_options *options = lipi_get_options();
  if (options == NULL) return false;
  uint32_t active = 0;
  for (size_t i = 0; i < LIPI_OPTIONS; i++) {
    const lipi_option *option = &options->items[i];
    if ((enabled >> i & 1) == 0 || !lipi_option_is_for(option, config->from, config->to)) continue;
    active |= 1u << i;
    if (option->rule_count > 0) config->rule_mask |= 1u << i;
  }
  config->options = options->items;
  config->use_native_numerals = (active & LIPI_OPT_NORMAL_TO_BRAHMIC_KEEP_ASCII_NUMERALS) == 0;
  config->include_inherent_vowel =
      (active & LIPI_OPT_NORMAL_TO_BRAHMIC_INCLUDE_INHERENT_VOWEL) != 0;
  if ((active & LIPI_OPT_NORMAL_TO_ALL_USE_TYPING_CHARS) != 0 && !FN(read_typing_chars)(config)) {
    return false;
  }
  if ((active & LIPI_OPT_ALL_TO_NORMAL_PRESERVE_SPECIFIC_CHARS) != 0) {
    config->preserved_chars = lipi_get_typing_map(config->from);
    if (config->preserved_chars == NULL) return false;
  }
  if ((active & LIPI_OPT_ALL_TO_SINHALA_USE_CONJUNCT_ENABLING_HALANT) != 0) {
    FN(join_with_zwj)(config);
  }
  return true;
}

/** A pass over an input */
typedef struct FN(lipi_run) {
  const FN(lipi_config) * config;
  const UNIT *text;
  size_t len;
  /** The unit of `text` that is read next */
  size_t pos;
  UNIT *out;
  size_t out_len;
  size_t out_capacity;
  /** Where each text written starts, only kept when there are custom rules (which replace the last
   * ones) */
  size_t *pieces;
  size_t piece_count;
  size_t piece_capacity;
  /** The last items read. The kinds are the ones of the brahmic script of the pair (in both
   * directions), the texts were the ones of the input. */
  lipi_prev prev;
  /** The run ends at an error */
  lipi_status status;
  /** The entry of the map that was read last, `LIPI_NO_ENTRY` for a character without one */
  size_t last_entry;
  /** Typing: the text starts inside a word, whose start is not in the context any more */
  bool starts_in_word;
  /** Typing: ॐ at the end of the text was split (`split_om`) */
  bool is_om_split_at_end;
  /** From Tamil-Extended: the superscript that was read with the match before it (the halant, mAtrA or
   * Vedic svaras in between are read next), it is skipped. Else `LIPI_NO_POS`. */
  size_t skipped_superscript;
} FN(lipi_run);

#ifndef LIPI_NO_POS
#define LIPI_NO_POS ((size_t)-1)
#endif

static void FN(run_init)(FN(lipi_run) * run, const FN(lipi_config) * config, const UNIT *text,
                         size_t len) {
  memset(run, 0, sizeof(*run));
  run->config = config;
  run->text = text;
  run->len = len;
  run->status = LIPI_OK;
  run->last_entry = LIPI_NO_ENTRY;
  run->skipped_superscript = LIPI_NO_POS;
}

/* ---- Writing ---- */

/** Makes room for `units` more, `false` if there is no memory */
LIPI_COLD bool FN(grow)(FN(lipi_run) * run, size_t units) {
  void *out = run->out;
  if (units > SIZE_MAX / 4 - run->out_len ||
      !lipi_grow(&out, &run->out_capacity, run->out_len + units, sizeof(UNIT))) {
    run->status = LIPI_ERR_NO_MEMORY;
    return false;
  }
  run->out = (UNIT *)out;
  return true;
}

LIPI_INLINE bool FN(reserve)(FN(lipi_run) * run, size_t units) {
  return LIPI_LIKELY(run->out_capacity - run->out_len >= units) || FN(grow)(run, units);
}

static void FN(add_piece)(FN(lipi_run) * run) {
  void *pieces = run->pieces;
  if (!lipi_grow(&pieces, &run->piece_capacity, run->piece_count + 1, sizeof(size_t))) {
    run->status = LIPI_ERR_NO_MEMORY;
    return;
  }
  run->pieces = (size_t *)pieces;
  run->pieces[run->piece_count++] = run->out_len;
}

LIPI_INLINE void FN(start_piece)(FN(lipi_run) * run) {
  if (LIPI_UNLIKELY(run->config->rule_mask != 0)) FN(add_piece)(run);
}

static void FN(put_text)(FN(lipi_run) * run, lipi_str text) {
  size_t len = FN(encoded_len)(text);
  if (len == 0 || !FN(reserve)(run, len)) return;
  FN(start_piece)(run);
  FN(encode)(run->out + run->out_len, text);
  run->out_len += len;
}

/** A krama of at most `LIPI_TEXT_UNITS`: all of its units are stored, which is faster than its length.
 * `is_typing` is a constant (see `step`): typing has no custom rules. */
LIPI_INLINE void FN(put)(FN(lipi_run) * run, const FN(lipi_krama) * krama, const bool is_typing) {
  if (!FN(reserve)(run, LIPI_TEXT_UNITS)) return;
  if (!is_typing && krama->len > 0) FN(start_piece)(run);
  memcpy(run->out + run->out_len, krama->text.units, sizeof(krama->text.units));
  run->out_len += krama->len;
}

/** The text of a krama of the target script, nothing if there is none (`-1`) */
LIPI_INLINE void FN(put_krama)(FN(lipi_run) * run, int index, const bool is_typing) {
  if ((unsigned)index >= LIPI_KRAMAS) return;
  const FN(lipi_krama) *krama = &run->config->kramas[index];
  if (LIPI_LIKELY(krama->len <= LIPI_TEXT_UNITS)) {
    FN(put)(run, krama, is_typing);
  } else {
    FN(put_text)(run, run->config->to->krama_texts[index]);
  }
}

/** The output ends with a Tamil-Extended superscript: a mAtrA, halant or Vedic svara written next
 * goes before it */
LIPI_INLINE bool FN(is_after_superscript)(const FN(lipi_run) * run) {
  return run->config->is_to_tamil_ext && lipi_is_superscript(FN(last_char)(run->out, run->out_len));
}

/**
 * To Tamil-Extended, after an item was written from `start` on: if a superscript is before it, a mAtrA
 * / halant or a Vedic svara goes before the superscript, and of a mAtrA which starts with the halant
 * (்ரு²) only that.
 */
LIPI_NOINLINE void FN(move_before_superscript)(FN(lipi_run) * run, size_t start, lipi_kind kind) {
  uint32_t superscript = FN(last_char)(run->out, start);
  if (!lipi_is_superscript(superscript)) return;
  size_t superscript_len = FN(char_len)(superscript);
  UNIT *at = run->out + start - superscript_len;
  const UNIT *item = run->out + start;
  size_t item_len = run->out_len - start;
  size_t halant_len = run->config->joiner.len;
  bool is_matra = kind == LIPI_MATRA;
  bool starts_with_halant = item_len >= halant_len && memcmp(item, run->config->joiner.text.units,
                                                             halant_len * sizeof(UNIT)) == 0;
  size_t moved = 0;
  if (starts_with_halant && (is_matra || item_len == halant_len)) {
    moved = halant_len;
  } else if (is_matra || lipi_is_vedic_svara(FN(last_char)(item, item_len))) {
    moved = item_len;
  }
  UNIT saved[4];
  memcpy(saved, at, superscript_len * sizeof(UNIT));
  memmove(at, item, moved * sizeof(UNIT));
  memcpy(at + moved, saved, superscript_len * sizeof(UNIT));
}

/** Whether the last item is a vyanjana that still needs the inherent vowel or halant */
LIPI_INLINE bool FN(needs_joiner)(const FN(lipi_run) * run) {
  if (run->config->mode == LIPI_BRAHMIC_TO_OTHER) return lipi_prev_ends_with_vyanjana(run->prev);
  return run->config->mode == LIPI_OTHER_TO_BRAHMIC && lipi_prev_last_is_vyanjana(run->prev);
}

/**
 * Called before an item is written: writes what the vyanjana before it still needs (the inherent
 * vowel, the halant, or the item itself as its mAtrA), then adds the item to the context.
 *
 * Returns true when the item itself was already written here (a vowel after a vyanjana, as its mAtrA).
 */
LIPI_INLINE bool FN(join)(FN(lipi_run) * run, const lipi_item *item, const bool is_typing) {
  const FN(lipi_config) *config = run->config;
  if (config->mode == LIPI_MODE_NONE) return false;
  if (is_typing && config->mode == LIPI_TYPING_TO_OTHER) {
    run->prev = item->has_next ? lipi_prev_push(run->prev, LIPI_KIND_NONE, false) : 0;
    return false;
  }
  lipi_kind kind = item->kind;
  /* the syllable is complete, an `anya` after it starts with an empty context */
  if (kind == LIPI_ANYA) run->prev = lipi_prev_clear_syllable(run->prev);
  bool is_nuqta = lipi_str_eq(item->text, config->brahmic->nuqta);
  bool is_written = false;
  if (config->mode == LIPI_BRAHMIC_TO_OTHER) {
    if (kind != LIPI_MATRA && !item->is_halant && !is_nuqta &&
        lipi_prev_ends_with_vyanjana(run->prev)) {
      FN(put)(run, &config->joiner, is_typing);
    }
  } else {
    size_t start = run->out_len;
    bool after_vyanjana = lipi_prev_last_is_vyanjana(run->prev);
    bool needs_halant = config->include_inherent_vowel
                            /* the skipped halant is added when a vyanjana follows */
                            ? kind == LIPI_VYANJANA && lipi_prev_ends_with_vyanjana(run->prev)
                            /* default transliteration behavior (without schwa deletion) */
                            : after_vyanjana && !item->is_halant;
    is_written = after_vyanjana && (kind == LIPI_SVARA || kind == LIPI_MATRA);
    if (is_written && kind == LIPI_SVARA) {
      int svara = item->kramas.len > 0 ? item->kramas.items[0] : -1;
      if ((unsigned)svara < LIPI_KRAMAS) {
        FN(put_krama)(run, config->kramas[LIPI_AFTER_VYANJANA + svara].written, is_typing);
      }
    } else if (is_written) {
      FN(put_text)(run, item->text);
    } else if (needs_halant) {
      FN(put)(run, &config->joiner, is_typing);
    }
    if (config->is_to_tamil_ext) FN(move_before_superscript)(run, start, LIPI_MATRA);
  }
  /* Typing: the context is also kept after a superscript, so that a Vedic svara typed next goes
   * before it (eg `RR` -> `ரூ²`) */
  bool ends_context = is_typing && !item->has_next && kind != LIPI_VYANJANA;
  if (ends_context && config->is_to_tamil_ext) {
    int last = item->kramas.len > 0 ? item->kramas.items[item->kramas.len - 1] : -1;
    ends_context = !((unsigned)last < LIPI_KRAMAS && config->kramas[last].ends_with_superscript) &&
                   !FN(is_after_superscript)(run);
  }
  run->prev = ends_context ? 0 : lipi_prev_push(run->prev, kind, is_nuqta);
  return is_written;
}

/* ---- The custom rules ---- */

/** The character before the unit `end`, which is moved before it. `LIPI_END` at the start. */
LIPI_INLINE uint32_t FN(char_before)(const FN(lipi_run) * run, size_t *end) {
  uint32_t c = FN(last_char)(run->text, *end);
  if (c != LIPI_END) *end -= FN(char_len)(c);
  return c;
}

/**
 * Whether the text that was written last is `krama`. Kramas can have the same text in a script (the
 * short and long `e` in Devanagari), a rule means the first one with it.
 */
static bool FN(last_piece_is)(const FN(lipi_run) * run, int krama) {
  const lipi_script_data *to = run->config->to;
  lipi_str text = lipi_krama_text(to, krama);
  if (run->piece_count == 0 || text.len == 0) return false;
  size_t start = run->pieces[run->piece_count - 1];
  if (!FN(units_are)(run->out + start, run->out_len - start, text)) return false;
  for (int i = 0; i < krama; i++)
    if (lipi_str_eq(to->krama_texts[i], text)) return false;
  return true;
}

/** Writes some kramas in the place of the last `count` texts */
static void FN(replace_last_pieces)(FN(lipi_run) * run, size_t count, lipi_kramas kramas) {
  size_t kept = run->piece_count > count ? run->piece_count - count : 0;
  if (kept < run->piece_count) {
    run->out_len = run->pieces[kept];
    run->piece_count = kept;
  }
  for (size_t i = 0; i < kramas.len; i++) FN(put_krama)(run, kramas.items[i], false);
}

/**
 * Whether `prev` is what was read before the end of the match.
 *
 * The letters read, not the input characters: the end of `prev` is compared with the krama of this
 * match (a Tamil-Extended ்ரு² (ृ) starts with the halant character but is no halant, a Sinhala ඟ is
 * ङ्ग), the rest with the characters before the match.
 */
static bool FN(was_read)(const FN(lipi_run) * run, lipi_kramas prev, lipi_kramas match,
                         size_t match_start) {
  size_t in_match = match.len;
  for (size_t i = prev.len; i > 0; i--) {
    while (in_match > 0 && match.items[in_match - 1] < 0) in_match--;
    int krama;
    if (in_match > 0) {
      krama = match.items[--in_match];
    } else {
      uint32_t c = FN(char_before)(run, &match_start);
      if (c == LIPI_END) return false;
      krama = lipi_krama_of_char(run->config->from, c);
    }
    if (krama != prev.items[i - 1]) return false;
  }
  return true;
}

static bool FN(has_krama)(lipi_kramas kramas, int krama) {
  for (size_t i = 0; i < kramas.len; i++)
    if (kramas.items[i] == krama) return true;
  return false;
}

static void FN(apply_rule)(FN(lipi_run) * run, const lipi_rule *rule, size_t match_start,
                           lipi_kramas match, uint32_t next_char, int next_krama) {
  if (rule->is_prev) {
    if (FN(has_krama)(rule->following, next_krama) &&
        FN(was_read)(run, rule->to_replace, match, match_start)) {
      FN(replace_last_pieces)(run, rule->to_replace.len, rule->replace_with);
    }
    return;
  }
  /* a joiner is not added next to one already in the text (the Sinhala conjunct ZWJ before a ZWJ, or
   * before a ZWNJ asking for no conjunct) */
  lipi_str text = rule->replace_text;
  if ((next_char == LIPI_ZWJ || next_char == LIPI_ZWNJ) &&
      lipi_utf8_last(text.data, text.len) == LIPI_ZWJ) {
    return;
  }
  for (size_t i = 0; i < rule->to_replace.len; i++) {
    if (!FN(last_piece_is)(run, rule->to_replace.items[i])) continue;
    FN(replace_last_pieces)(run, 1, rule->replace_with);
    /* (a text is not krama specific for a certain script) */
    FN(put_text)(run, text);
    return;
  }
}

/**
 * Applies the custom rules after a match (`next_in_match` is `-2`), or between two pieces of one
 * match, `next_in_match` then is the krama of the next piece.
 *
 * - `match_start`: the first character of the match in the input, `pos` is after it
 * - `match`: the krama of the match read so far (all of it after the match)
 */
static void FN(apply_rules)(FN(lipi_run) * run, size_t match_start, lipi_kramas match,
                            int next_in_match) {
  const FN(lipi_config) *config = run->config;
  uint32_t next_char = LIPI_END;
  int next_krama = next_in_match;
  if (next_in_match == -2) {
    next_char = FN(char_at)(run->text, run->len, run->pos);
    if (next_char != LIPI_END) next_krama = lipi_krama_of_char(config->from, next_char);
  }
  for (size_t i = 0; i < LIPI_OPTIONS; i++) {
    if ((config->rule_mask >> i & 1) == 0) continue;
    const lipi_option *option = &config->options[i];
    for (size_t r = 0; r < option->rule_count; r++)
      FN(apply_rule)(run, &option->rules[r], match_start, match, next_char, next_krama);
  }
}

/* ---- From Tamil-Extended ---- */

/*
 * An aspirated / voiced consonant is the Tamil consonant + a superscript number (க² is ख), and the
 * writer puts the halant, the mAtrA and the Vedic svaras **before** the superscript (க்² is ख्,
 * கி⁴ is घि). So the superscript is read with the consonant before these. (Going to it these are
 * written before the superscript, see `move_before_superscript`.)
 */

/** The superscript at `pos` or after the Vedic svaras there, else `LIPI_END`. `pos` is moved to it. */
static uint32_t FN(superscript_after_svaras)(const FN(lipi_run) * run, size_t *pos) {
  uint32_t c = FN(char_at)(run->text, run->len, *pos);
  while (lipi_is_vedic_svara(c)) {
    *pos += FN(char_len)(c);
    c = FN(char_at)(run->text, run->len, *pos);
  }
  return lipi_is_superscript(c) ? c : LIPI_END;
}

/**
 * The entry of the match `index` with the superscript that belongs to it, after a halant or mAtrAs and
 * Vedic svaras: `[halant | mAtrA | mAtrA mAtrA]? svara* superscript`. Else `LIPI_NO_ENTRY`.
 *
 * Examples: க்² (ख्), கி⁴ (घि), கொ⁴ (घो as ெ + ா), க॒॑⁴ (घ॒॑), க்॒² (ख्॒), கி॒⁴ (घि॒), ரு॒॑² (ऋ॒॑).
 *
 * `pos` is not moved: what is in between is read next as usual, and the superscript is skipped when it
 * is reached (`skipped_superscript`).
 */
static size_t FN(match_with_later_superscript)(FN(lipi_run) * run, size_t index) {
  const lipi_script_data *from = run->config->from;
  size_t pos = run->pos;
  uint32_t c = FN(char_at)(run->text, run->len, pos);
  if (lipi_is_halant(from, c)) {
    pos += FN(char_len)(c);
  } else {
    /* (a vowel sign can be two characters) */
    for (int i = 0; i < 2 && lipi_krama_kind(from, lipi_krama_of_char(from, c)) == LIPI_MATRA;
         i++) {
      pos += FN(char_len)(c);
      c = FN(char_at)(run->text, run->len, pos);
    }
  }
  bool has_sign = pos > run->pos;
  uint32_t superscript = FN(superscript_after_svaras)(run, &pos);
  if (superscript == LIPI_END || pos == run->pos) return LIPI_NO_ENTRY;
  /* One that is skipped already can be behind `pos`: in க்²ரு॑² (खृ॑) the match ்ரு went over the first
   * ², then only svaras can be before the second one. */
  bool can_skip =
      run->skipped_superscript == LIPI_NO_POS || (!has_sign && run->skipped_superscript < run->pos);
  if (!can_skip) return LIPI_NO_ENTRY;
  size_t found = lipi_entry_next(&from->map.entries[index], superscript);
  if (found != LIPI_NO_ENTRY) run->skipped_superscript = pos;
  return found;
}

/**
 * The match `index` ends with a halant, or a halant + a letter, that cannot be continued (ல் and ல்ர
 * are the start of ல்ரி² ல்ரீ² (ऌ ॡ)), but the halant starts a mAtrA ending in a superscript (்ரு² ்ரூ²
 * ்ல்ரி² ்ல்ரீ²): stop the match before the halant, so ல்ரு² is read as ல + ்ரு² (लृ) and ல்ல்ரி² as
 * ல + ்ல்ரி² (लॢ, like க்ல்ரி² कॢ)
 *
 * Returns the entry of the text before the halant (else `LIPI_NO_ENTRY`), `pos` is then moved there.
 */
static size_t FN(split_before_halant_matra)(FN(lipi_run) * run, size_t index) {
  const lipi_script_data *from = run->config->from;
  lipi_str text = from->map.entries[index].text;
  /* the halant is the last character of the match, or the one before it */
  lipi_str head = lipi_without_last(text);
  if (!lipi_is_halant(from, lipi_str_at(text, head.len))) {
    if (head.len == 0) return LIPI_NO_ENTRY;
    head = lipi_without_last(head);
    if (!lipi_is_halant(from, lipi_str_at(text, head.len))) return LIPI_NO_ENTRY;
  }
  if (head.len == 0) return LIPI_NO_ENTRY;
  lipi_str tail = lipi_str_of(text.data + head.len, text.len - head.len);
  /* (a superscript that was skipped can be in between) */
  size_t tail_start = run->pos;
  for (lipi_str rest = tail; rest.len > 0; rest = lipi_without_last(rest))
    if (FN(char_before)(run, &tail_start) != lipi_utf8_last(rest.data, rest.len))
      return LIPI_NO_ENTRY;
  /* the longest text of the map from the halant up to the superscript (after Vedic svaras) */
  size_t matra = lipi_map_find(&from->map, tail);
  size_t pos = run->pos;
  while (matra != LIPI_NO_ENTRY) {
    uint32_t c = FN(char_at)(run->text, run->len, pos);
    size_t longer = c >= LIPI_INVALID || lipi_is_superscript(c)
                        ? LIPI_NO_ENTRY
                        : lipi_entry_next(&from->map.entries[matra], c);
    if (longer == LIPI_NO_ENTRY) break;
    matra = longer;
    pos += FN(char_len)(c);
  }
  uint32_t superscript = FN(superscript_after_svaras)(run, &pos);
  if (matra == LIPI_NO_ENTRY || superscript == LIPI_END) return LIPI_NO_ENTRY;
  matra = lipi_entry_next(&from->map.entries[matra], superscript);
  if (matra == LIPI_NO_ENTRY) return LIPI_NO_ENTRY;
  lipi_kramas kramas = from->map.entries[matra].krama;
  if (kramas.len != 1 || lipi_krama_kind(from, kramas.items[0]) != LIPI_MATRA) return LIPI_NO_ENTRY;
  size_t found = lipi_map_find(&from->map, head);
  if (found != LIPI_NO_ENTRY) run->pos = tail_start;
  return found;
}

/**
 * Follows the map from its text `index` to the longest text, and moves `pos` with it. `LIPI_NO_ENTRY`
 * if only the first character is read.
 *
 * A superscript that was already read with the token before it is skipped in between: in க்⁴ரு² (घृ)
 * க⁴ took the ⁴, and this reads ் + (skips ⁴) + ரு² as the mAtrA ்ரு² (ृ).
 */
static size_t FN(match_tamil_ext)(FN(lipi_run) * run, size_t index) {
  const lipi_entry *entries = run->config->map->entries;
  for (;;) {
    uint32_t next = FN(char_at)(run->text, run->len, run->pos);
    if (run->skipped_superscript != LIPI_NO_POS && lipi_is_superscript(next)) {
      /* (another one than the skipped one, the ² at the end of ்ரு², is read) */
      if (run->skipped_superscript != run->pos) {
        index = lipi_entry_next(&entries[index], next);
        if (index == LIPI_NO_ENTRY) return index;
      }
      run->pos += FN(char_len)(next);
      next = FN(char_at)(run->text, run->len, run->pos);
    }
    if (entries[index].next_count == 0) return index;
    size_t with_superscript = FN(match_with_later_superscript)(run, index);
    if (with_superscript != LIPI_NO_ENTRY) return with_superscript;
    if (next == LIPI_END) return index;
    size_t longer = lipi_entry_next(&entries[index], next);
    if (longer == LIPI_NO_ENTRY) {
      size_t shorter = FN(split_before_halant_matra)(run, index);
      return shorter != LIPI_NO_ENTRY ? shorter : index;
    }
    index = longer;
    run->pos += FN(char_len)(next);
  }
}

/* ---- Step 1: the entry of the map to read at a position ---- */

/*
 * The map holds the texts of more than one character (and the ones that do not map to a single krama
 * entry). Every entry has the characters that can continue it, `match` follows them to the longest
 * text. It does not back out of a longer text, the few cases where the longest text is not the one to
 * read are handled here by name. They return `LIPI_NO_ENTRY` if they are not the case.
 */

/**
 * Decomposed (NFD) text: a letter is its base + combining marks (ī is i + U+0304), and the base can
 * continue the letter before it (a + i is ai, k + h is kh). When the match `text` cannot take the `mark`
 * after it but its last letter can, the match stops before that letter: kaī is k a ī (कई), not
 * kai + U+0304
 */
static size_t FN(split_before_mark)(const lipi_map *map, lipi_str text, uint32_t mark) {
  lipi_str head = lipi_without_last(text);
  size_t index = lipi_map_find(map, head);
  if (index == LIPI_NO_ENTRY || !map->entries[index].is_fully_read) return LIPI_NO_ENTRY;
  uint32_t last = lipi_str_at(text, head.len);
  return lipi_map_find_two(map, last, mark) != LIPI_NO_ENTRY ? index : LIPI_NO_ENTRY;
}

/**
 * ॐ inside a word (after a letter) is read as the letters of its text, the longest part of it which is
 * read: IAST logoṃ is लोगों, SLP1 jAUM जाऊं (to a brahmic script the same is done after a vyanjana)
 */
static size_t FN(split_om)(const lipi_map *map, lipi_str om) {
  while (om.len > 0) {
    om = lipi_without_last(om);
    size_t part = lipi_map_find(map, om);
    if (part != LIPI_NO_ENTRY && map->entries[part].is_fully_read) return part;
  }
  return LIPI_NO_ENTRY;
}

/**
 * After a vyanjana, a match that starts with a vowel and then becomes something else (`kAUM`: `A` `AU`
 * `AUM` = ॐ) is read only up to that vowel.
 */
static size_t FN(retract_to_vowel)(const FN(lipi_run) * run, lipi_str text) {
  const lipi_map *map = run->config->map;
  size_t vowel = LIPI_NO_ENTRY;
  uint32_t c = lipi_str_at(text, 0);
  size_t pos = lipi_utf8_len(c);
  size_t index = lipi_char_get(&map->chars, c);
  for (;;) {
    const lipi_entry *entry = &map->entries[index];
    lipi_kind kind = lipi_krama_kind(run->config->to, lipi_entry_krama(entry));
    if (kind == LIPI_SVARA || kind == LIPI_MATRA) {
      vowel = index;
    } else if (vowel != LIPI_NO_ENTRY && entry->has_krama) {
      return vowel;
    }
    c = lipi_str_at(text, pos);
    if (c == LIPI_END) return LIPI_NO_ENTRY;
    pos += lipi_utf8_len(c);
    index = lipi_entry_next(entry, c);
    if (index == LIPI_NO_ENTRY) return index;
  }
}

/** From an `other` script: the entry to read when the longest match `index` from `start` on, of several
 * characters, is not the one */
static size_t FN(shorten_match)(FN(lipi_run) * run, size_t index, size_t start) {
  const FN(lipi_config) *config = run->config;
  const lipi_map *map = config->map;
  const lipi_entry *entry = &map->entries[index];
  int krama = lipi_entry_krama(entry);
  /* (no match with another single krama is past a vowel and something else, there is a test for it) */
  if (krama <= 0 && config->mode == LIPI_OTHER_TO_BRAHMIC &&
      lipi_prev_ends_with_vyanjana(run->prev)) {
    size_t vowel = FN(retract_to_vowel)(run, entry->text);
    if (vowel != LIPI_NO_ENTRY) return vowel;
  }
  uint32_t next = FN(char_at)(run->text, run->len, run->pos);
  if (lipi_is_latin_mark(next)) {
    size_t head = FN(split_before_mark)(map, entry->text, next);
    if (head != LIPI_NO_ENTRY) return head;
  }
  if (krama == LIPI_KRAMA_OM && lipi_is_om_only_at_word_start(config->from, config->to)) {
    uint32_t before = FN(char_before)(run, &start);
    if (before == LIPI_END ? run->starts_in_word : lipi_is_in_word(before)) {
      /* (the next key can change where it is split, see `type_text`) */
      run->is_om_split_at_end = next == LIPI_END;
      return FN(split_om)(map, entry->text);
    }
  }
  return LIPI_NO_ENTRY;
}

/**
 * Whether the text before `start` is a syllable that a sign written as a dead consonant (the Tamil
 * anusvAra ம், see `dead_consonant_sign`) can go with: a vyanjana (with its inherent vowel), a svara or
 * a mAtrA, looking past Vedic svaras. Else (the start of a word, after a halant, a digit or a sign) it
 * is the consonant + halant (ஸாத்ம்ய -> सात्म्य, not सात्ंय).
 */
static bool FN(sign_has_base)(const FN(lipi_run) * run, size_t start) {
  const lipi_script_data *from = run->config->from;
  uint32_t last;
  do {
    last = FN(char_before)(run, &start);
  } while (lipi_is_vedic_svara(last));
  if (last == LIPI_END) return false;
  int krama = lipi_krama_of_char(from, last);
  if (krama == -1) {
    /* a vowel sign or vowel written as its parts (ௌ as ெ + ௗ): the text of the last two */
    uint32_t first = FN(char_before)(run, &start);
    if (first == LIPI_END) return false;
    size_t index = lipi_map_find_two(&from->map, first, last);
    if (index == LIPI_NO_ENTRY) return false;
    lipi_kramas kramas = from->map.entries[index].krama;
    krama = kramas.len > 0 ? kramas.items[kramas.len - 1] : -1;
  }
  return lipi_krama_kind(from, krama) != LIPI_KIND_NONE;
}

/**
 * The entry of the map to read, `pos` is moved to the end of its text. `LIPI_NO_ENTRY` if only the first
 * character is read (in Step 2).
 *
 * - `index`: the entry of the first character, which starts at `start` (`pos` is after it)
 */
LIPI_INLINE size_t FN(match)(FN(lipi_run) * run, size_t index, size_t start, const bool is_typing) {
  const FN(lipi_config) *config = run->config;
  const lipi_script_data *from = config->from;
  const lipi_entry *entries = config->map->entries;
  size_t first_end = run->pos;
  if (!is_typing && config->is_from_tamil_ext) {
    index = FN(match_tamil_ext)(run, index);
  } else {
    while (entries[index].next_count > 0) {
      uint32_t c = FN(char_at)(run->text, run->len, run->pos);
      size_t next = lipi_entry_next(&entries[index], c);
      if (next == LIPI_NO_ENTRY) break;
      index = next;
      run->pos += FN(char_len)(c);
    }
  }
  if (!is_typing && from->is_brahmic) {
    /* (a sign written as a dead consonant (Tamil anusvAra ம்) with no syllable to go with, at the
     * start of a word or after a halant: only the consonant is read, the halant next) */
    bool is_sign = index == from->dead_consonant_sign;
    if (index == LIPI_NO_ENTRY || (is_sign && !FN(sign_has_base)(run, start))) {
      run->pos = first_end;
      return LIPI_NO_ENTRY;
    }
  } else if (run->pos != first_end) {
    size_t shorter = FN(shorten_match)(run, index, start);
    if (shorter != LIPI_NO_ENTRY) {
      run->pos = start + FN(encoded_len)(entries[shorter].text);
      return shorter;
    }
  }
  return index;
}

/* ---- The general step ---- */

/** Whether the character `c`, which was just read, is not read by itself but starts a longer text that
 * is. The Sinhala ZWJ + al-lakuna `‍්` is a halant, while the ZWJ by itself is a custom script
 * character. */
static bool FN(is_only_read_in_longer_text)(const FN(lipi_run) * run, lipi_str text) {
  const lipi_script_data *from = run->config->from;
  if (lipi_krama_of_char(from, lipi_str_at(text, 0)) != -1) return false;
  size_t index = lipi_map_find(&from->map, text);
  size_t pos = run->pos;
  bool is_first = true;
  while (index != LIPI_NO_ENTRY) {
    const lipi_entry *entry = &from->map.entries[index];
    if (entry->has_krama && entry->has_output) return !is_first;
    is_first = false;
    uint32_t c = FN(char_at)(run->text, run->len, pos);
    if (c >= LIPI_INVALID) return false;
    index = lipi_entry_next(entry, c);
    pos += FN(char_len)(c);
  }
  return false;
}

/** The key of the character `text`, if that is a custom character of the source script whose key is
 * written (unless it starts a longer text, the Sinhala ZWJ + al-lakuna `‍්` is a halant) */
static bool FN(preserved_char)(const FN(lipi_run) * run, lipi_str text, lipi_item *item) {
  const lipi_typing_map *typing_map = run->config->preserved_chars;
  for (size_t i = typing_map->custom_count; i > 0; i--) {
    const lipi_custom_char *custom = &typing_map->customs[i - 1];
    if (!lipi_str_eq(custom->text, text)) continue;
    if (FN(is_only_read_in_longer_text)(run, text)) return false;
    item->text = custom->text;
    item->kind = custom->kind;
    if (custom->key >= 0) item->output = typing_map->map.entries[custom->key].text;
    return true;
  }
  return false;
}

/** The item at `pos`, `false` if nothing is written for it. (`utf8` holds the text of an unknown
 * character, `item` is all zeros.) */
LIPI_INLINE bool FN(read)(FN(lipi_run) * run, char *utf8, lipi_item *item, const bool is_typing) {
  const FN(lipi_config) *config = run->config;
  const lipi_script_data *from = config->from;
  const lipi_map *map = config->map;
  size_t start = run->pos;
  uint32_t c = FN(char_at)(run->text, run->len, start);
#if !LIPI_UTF16
  if (LIPI_UNLIKELY(c == LIPI_INVALID)) {
    run->status = LIPI_ERR_INVALID_UTF8;
    return false;
  }
#endif
  run->pos += FN(char_len)(c);
  if (!is_typing && run->skipped_superscript != LIPI_NO_POS && start >= run->skipped_superscript) {
    /* a Tamil-Extended superscript that was read with a match before it (and is not inside another) */
    bool is_skipped = start == run->skipped_superscript;
    run->skipped_superscript = LIPI_NO_POS;
    if (is_skipped) return false;
  }
  lipi_str c_text = lipi_str_of(utf8, lipi_utf8_put(utf8, c));
  if (!is_typing && LIPI_UNLIKELY(config->preserved_chars != NULL) &&
      FN(preserved_char)(run, c_text, item)) {
    return true;
  }

  /* Step 1: Search for the character in the text to krama map */
  unsigned first_index = lipi_char_get(&map->chars, c);
  bool is_kept_digit = !config->use_native_numerals && c >= '0' && c <= '9';
  size_t index = first_index < LIPI_DIRECT_KRAMA && !is_kept_digit
                     ? FN(match)(run, first_index, start, is_typing)
                     : LIPI_NO_ENTRY;
  run->last_entry = index;
  if (index != LIPI_NO_ENTRY) {
    const lipi_entry *entry = &map->entries[index];
    item->text = entry->text;
    item->has_next = entry->next_count > 0;
    if (config->customs != NULL && entry->custom >= 0) {
      /* A key that is a custom script character of the target script */
      const lipi_custom_char *custom = &config->customs[entry->custom];
      item->kind = custom->kind;
      item->output = custom->text;
      return true;
    }
    item->kind = (lipi_kind)entry->kind;
    item->kramas = entry->krama;
    /* (a Tamil-Extended mAtrA can start with the halant: ்ரு²) */
    item->is_halant = (entry->krama.len == 1 && entry->krama.items[0] == LIPI_KRAMA_HALANT) ||
                      (!is_typing && config->is_from_tamil_ext &&
                       lipi_str_starts_with(entry->text, from->halant));
    /* (to a brahmic script only one with a krama of its own keeps the context) */
    if (!entry->has_krama && config->mode == LIPI_OTHER_TO_BRAHMIC) item->has_next = false;
    if (entry->has_output) return true;
  } else {
    /* Step 2: Search for it in the krama texts */
    int krama = is_kept_digit                     ? -1
                : first_index < LIPI_DIRECT_KRAMA ? lipi_krama_of_char(from, c)
                : first_index >= LIPI_SKIP_CHAR   ? -1
                                                  : (int)(first_index - LIPI_DIRECT_KRAMA);
    item->text = c_text;
    item->kind = lipi_kind_of_krama(krama);
    item->is_halant = krama == LIPI_KRAMA_HALANT;
    item->kramas = lipi_one_krama(krama);
    if (krama != -1) return true;
  }

  /* Not read as any krama: written as it is. A ZWJ / ZWNJ only changes how a Brahmic text is shown (a
   * conjunct, half form or the eyelash ra र‍्), it is not written in Normal / Romanized and does not end
   * the syllable: क्‍ष and क‍्ष are kSha (were k‍Sha and ka‍Sha) */
  if (config->mode == LIPI_BRAHMIC_TO_OTHER && (c == LIPI_ZWJ || c == LIPI_ZWNJ)) return false;
  /* (the start of longer keys keeps the context in typing, like `c` of `ch`) */
  bool is_prefix = item->kramas.len > 0;
  item->kind = LIPI_KIND_NONE;
  item->kramas.len = 0;
  item->is_halant = lipi_str_eq(item->text, config->brahmic->halant);
  item->has_next = item->has_next && is_prefix;
  item->ends_context = !(is_kept_digit || (is_prefix && is_typing));
  item->output = item->text;
  return true;
}

/** See `step`. `is_typing` is a constant: a text is typed (from `Normal`) key by key. That has no custom
 * options and its source is not Tamil-Extended, so the code for these is not in it. */
LIPI_INLINE void FN(step_of)(FN(lipi_run) * run, const bool is_typing) {
  size_t start = run->pos;
  char utf8[4];
  lipi_item item;
  memset(&item, 0, sizeof(item));
  if (!FN(read)(run, utf8, &item, is_typing)) return;
  lipi_kramas kramas = item.kramas;
  bool has_rules = !is_typing && run->config->rule_mask != 0;
  if (!FN(join)(run, &item, is_typing)) {
    size_t item_start = run->out_len;
    if (item.output.len > 0) FN(put_text)(run, item.output);
    for (size_t i = 0; i < kramas.len; i++) {
      FN(put_krama)(run, kramas.items[i], is_typing);
      /* The rules see every piece of a match, not only the last: Romanized sh (स्ह) -> ස්‍හ with the
       * Sinhala conjunct ZWJ, Sinhala ඟ (ङ्ग) -> nga, or -> ंग with the anusvAra option */
      if (has_rules && i + 1 < kramas.len) {
        lipi_kramas so_far = {kramas.items, i + 1};
        FN(apply_rules)(run, start, so_far, kramas.items[i + 1]);
      }
    }
    if (run->config->is_to_tamil_ext && kramas.len > 0) {
      FN(move_before_superscript)(run, item_start,
                                  lipi_krama_kind(run->config->to, kramas.items[kramas.len - 1]));
    }
  }
  if (item.ends_context) run->prev = 0;
  if (has_rules && kramas.len > 0) FN(apply_rules)(run, start, kramas, -2);
}

/** Reads the text at `pos`: one character or the longest text of the map there */
LIPI_NOINLINE void FN(step)(FN(lipi_run) * run) { FN(step_of)(run, false); }

/** The inherent vowel / halant that a last vyanjana still needs */
LIPI_INLINE void FN(finish)(FN(lipi_run) * run, const bool is_typing) {
  const FN(lipi_config) *config = run->config;
  bool is_left_out = config->mode == LIPI_OTHER_TO_BRAHMIC && config->include_inherent_vowel;
  if (!FN(needs_joiner)(run) || is_left_out) return;
  size_t start = run->out_len;
  FN(put)(run, &config->joiner, is_typing);
  if (config->is_to_tamil_ext) FN(move_before_superscript)(run, start, LIPI_MATRA);
}

/* ---- The loop of the usual characters ---- */

/** The character at `pos` for the loop. `has_block` is a constant: an `other` script has none. */
LIPI_INLINE lipi_usual_char FN(usual_char)(const UNIT *text, size_t len, size_t pos, uint32_t block,
                                           const bool has_block) {
  lipi_usual_char usual = {LIPI_NO_INDEX, 1};
#if LIPI_UTF16
  /* - `block`: its id */
  if (LIPI_UNLIKELY(pos >= len)) return usual;
  uint32_t unit = text[pos];
  if (has_block && unit >> 7 == block) {
    usual.index = 0x80 | (unit & 0x7F);
  } else if (unit < 0x80) {
    usual.index = unit;
  }
#else
  /* - `block`: the key of it, see `LIPI_BLOCK_KEY_MASK` */
  if (!has_block) {
    if (LIPI_LIKELY(pos < len) && text[pos] < 0x80) usual.index = text[pos];
    return usual;
  }
  uint32_t bytes;
  if (LIPI_LIKELY(pos + 4 <= len)) {
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_BIG_ENDIAN__
    bytes = text[pos] | (uint32_t)text[pos + 1] << 8 | (uint32_t)text[pos + 2] << 16;
#else
    memcpy(&bytes, text + pos, 4);
#endif
  } else {
    if (pos >= len) return usual;
    bytes = text[pos];
    if (pos + 1 < len) bytes |= (uint32_t)text[pos + 1] << 8;
    if (pos + 2 < len) bytes |= (uint32_t)text[pos + 2] << 16;
  }
  /* (a branch: it is predicted well enough, and without one the next load waits for the length) */
  uint32_t first = bytes & 0xFF;
  if (first < 0x80) {
    usual.index = first;
  } else if ((bytes & LIPI_BLOCK_KEY_MASK) == block) {
    usual.index = 0x80 | (bytes >> 2 & 0x40) | (bytes >> 16 & 0x3F);
    usual.len = 3;
  }
#endif
  return usual;
}

/**
 * The text at `pos` starts with a usual character that the next one seems to continue: follows the map
 * to the longest text, and sets its item and its end.
 *
 * Returns false if it is left to the step.
 */
LIPI_NOINLINE bool FN(follow_usual)(const lipi_usual_chars *table, const UNIT *text, size_t len,
                                    size_t pos, lipi_action *item, size_t *end) {
#if LIPI_UTF16
  const uint32_t block = table->block_id;
#else
  const uint32_t block = table->block_key;
#endif
  lipi_usual_char first = FN(usual_char)(text, len, pos, block, true);
  /* (the item of a character has also what it is as a next one, or that it is a digit) */
  *item = table->items[first.index];
  *end = pos + first.len;
  const lipi_usual_entry *entry = &table->entry_items[table->entries[first.index]];
  for (;;) {
    lipi_usual_char next = FN(usual_char)(text, len, *end, block, true);
    /* (`0` is "no character" in `next`) */
    if (next.index == 0) return false;
    /* (one without an index can continue it, or be a combining mark that splits it, see
     * `split_before_mark`) */
    if (next.index == LIPI_NO_INDEX) return *end == len;
    int n = next.index == entry->next[0] ? 0 : next.index == entry->next[1] ? 1 : -1;
    if (n < 0) return true;
    entry = &table->entry_items[entry->longer[n]];
    *item = entry->item;
    *end += next.len;
  }
}

/** What comes after an item is in this half of the kramas (`0` or `LIPI_AFTER_VYANJANA`) */
LIPI_INLINE size_t FN(half_after)(lipi_action item, const bool has_context) {
  return has_context ? (size_t)(item >> LIPI_ACTION_KRAMA_SHIFT) & LIPI_AFTER_VYANJANA : 0;
}

/**
 * Reads the usual characters from `pos` on, up to one that is left to the step.
 *
 * What makes it fast: everything it uses is in registers (the input and the output are a place and a
 * limit), and at the start of a step `LIPI_ROOM` units are free, so that a text is one store of all of
 * its units. Of the items before only `half` is kept: whether a vyanjana needs its joiner. The krama is
 * then read from the other half of the table, where the joiner is before it (see `load_kramas`), without
 * a branch. What needs more of the context is left to the step.
 *
 * The constants, it is compiled once for each pair of them:
 * - `has_context`: one of the scripts is a brahmic one and the other is not
 * - `has_block`: the source script is a brahmic one
 */
LIPI_INLINE void FN(read_usual)(FN(lipi_run) * run, const lipi_usual_chars *table,
                                const bool has_context, const bool has_block) {
  const FN(lipi_config) *config = run->config;
  const FN(lipi_krama) *const kramas = config->kramas;
  const lipi_action *const items = table->items;
#if LIPI_UTF16
  const uint32_t block = table->block_id;
#else
  const uint32_t block = table->block_key;
#endif
  const lipi_action slow_bits = LIPI_SLOW | (config->use_native_numerals ? 0 : LIPI_IS_ASCII_DIGIT);
  size_t half = has_context && FN(needs_joiner)(run) ? LIPI_AFTER_VYANJANA : 0;
  const UNIT *const text = run->text;
  const size_t len = run->len;
  if (!FN(reserve)(run, LIPI_ROOM)) return;
  UNIT *at = run->out + run->out_len;
  const UNIT *limit = run->out + run->out_capacity - LIPI_ROOM;
  /* the character or text that is read, from `pos` to `end` */
  size_t pos = run->pos;
  lipi_usual_char first = FN(usual_char)(text, len, pos, block, has_block);
  size_t end = pos + first.len;
  lipi_action item = items[first.index];
  for (;;) {
    lipi_usual_char next = FN(usual_char)(text, len, end, block, has_block);
    lipi_action next_item = items[next.index];
    if (LIPI_UNLIKELY((item & (next_item >> LIPI_CLASS_SHIFT | slow_bits)) != 0)) {
      /* (only a character that the next one seems to continue is in the map, and a digit that is kept
       * does not start a longer text) */
      bool is_continued = (item & next_item >> LIPI_CLASS_SHIFT) != 0;
      if (!is_continued || (item & slow_bits & LIPI_IS_ASCII_DIGIT) != 0) break;
      if (!FN(follow_usual)(table, text, len, pos, &item, &end)) break;
      if ((item & slow_bits) != 0) break;
      next = FN(usual_char)(text, len, end, block, has_block);
      next_item = items[next.index];
    }
    const FN(lipi_krama) *krama = &kramas[half | (item >> LIPI_ACTION_KRAMA_SHIFT & 0xFF)];
    if (LIPI_UNLIKELY(at > limit)) {
      run->out_len = (size_t)(at - run->out);
      if (!FN(grow)(run, LIPI_ROOM)) return;
      at = run->out + run->out_len;
      limit = run->out + run->out_capacity - LIPI_ROOM;
    }
    if (LIPI_UNLIKELY(krama->usual_len == LIPI_NOT_USUAL)) {
      /* with its joiner it is too long, or it ends with a superscript */
      const FN(lipi_krama) *written = &kramas[krama->written];
      if (written->len > LIPI_TEXT_UNITS) break;
      if (krama->has_joiner) {
        memcpy(at, config->joiner.text.units, sizeof(config->joiner.text.units));
        at += config->joiner.len;
      }
      memcpy(at, written->text.units, sizeof(written->text.units));
      at += written->len;
      if (written->ends_with_superscript) {
        /* (what comes next is moved before it, by the step) */
        half = FN(half_after)(item, has_context);
        pos = end;
        break;
      }
    } else {
      memcpy(at, krama->text.units, sizeof(krama->text.units));
      at += krama->usual_len;
    }
    half = FN(half_after)(item, has_context);
    pos = end;
    end += next.len;
    item = next_item;
  }
  run->out_len = (size_t)(at - run->out);
  /* (if nothing was read, the context of the step says more) */
  if (pos != run->pos) {
    run->pos = pos;
    run->prev = half != 0 ? lipi_prev_push(0, LIPI_VYANJANA, false) : 0;
  }
}

LIPI_NOINLINE void FN(read_brahmic_to_other)(FN(lipi_run) * run, const lipi_usual_chars *table) {
  FN(read_usual)(run, table, true, true);
}
LIPI_NOINLINE void FN(read_other_to_brahmic)(FN(lipi_run) * run, const lipi_usual_chars *table) {
  FN(read_usual)(run, table, true, false);
}
LIPI_NOINLINE void FN(read_brahmic_to_brahmic)(FN(lipi_run) * run, const lipi_usual_chars *table) {
  FN(read_usual)(run, table, false, true);
}
LIPI_NOINLINE void FN(read_other_to_other)(FN(lipi_run) * run, const lipi_usual_chars *table) {
  FN(read_usual)(run, table, false, false);
}

/** Whether the loop can read the text */
static bool FN(has_usual_loop)(const FN(lipi_config) * config) {
  return !config->has_no_usual_loop && config->rule_mask == 0 && config->preserved_chars == NULL &&
         config->customs == NULL && !config->has_custom_joiner && !config->is_from_tamil_ext &&
         !(config->mode == LIPI_OTHER_TO_BRAHMIC && config->include_inherent_vowel);
}

/* ---- The passes ---- */

/** Transliterates all of the text of a run */
static void FN(run_all)(FN(lipi_run) * run) {
  const FN(lipi_config) *config = run->config;
  const lipi_usual_chars *table = NULL;
  if (FN(has_usual_loop)(config)) {
    table = lipi_get_usual_chars(config->from);
    if (table == NULL) run->status = LIPI_ERR_NO_MEMORY;
  }
  while (run->pos < run->len && run->status == LIPI_OK) {
    if (table != NULL && !FN(is_after_superscript)(run)) {
      if (config->mode == LIPI_BRAHMIC_TO_OTHER) {
        FN(read_brahmic_to_other)(run, table);
      } else if (config->mode == LIPI_OTHER_TO_BRAHMIC) {
        FN(read_other_to_brahmic)(run, table);
      } else if (config->from->is_brahmic) {
        FN(read_brahmic_to_brahmic)(run, table);
      } else {
        FN(read_other_to_other)(run, table);
      }
      if (run->pos >= run->len) break;
    }
    FN(step)(run);
  }
  FN(finish)(run, false);
}

/** Units to allocate for the output of a text, so that it rarely has to grow */
static size_t FN(capacity_for)(size_t len, const FN(lipi_config) * config) {
#if LIPI_UTF16
  /* a character of a script outside the BMP (its halant too) is two units */
  if (FN(encoded_len)(config->to->joiner) > 1) return len < SIZE_MAX / 2 ? len * 2 : len;
  /* (a very long text can still grow: the memory of a WASM module is 4 GB) */
  return len + (len / 4 < 1 << 20 ? len / 4 : 1 << 20);
#else
  /* ASCII to 3 bytes, or 3 to 4 bytes (or to a letter and its inherent vowel) */
  if (config->mode == LIPI_OTHER_TO_BRAHMIC) return len < SIZE_MAX / 4 ? len * 3 : len;
  return len + len / 2;
#endif
}

/** - `out`: has the memory of an earlier output, or none. It is changed. */
static lipi_status FN(transliterate)(const FN(lipi_config) * config, const UNIT *text, size_t len,
                                     UNIT **out, size_t *out_len, size_t *capacity) {
  FN(lipi_run) run;
  FN(run_init)(&run, config, text, len);
  run.out = *out;
  run.out_capacity = *capacity;
  size_t needed = FN(capacity_for)(len, config) + LIPI_ROOM + 1;
  if (run.out_capacity < needed) {
    /* (the old text is not copied) */
    LIPI_FREE(run.out);
    run.out = needed > SIZE_MAX / sizeof(UNIT) ? NULL : (UNIT *)LIPI_MALLOC(needed * sizeof(UNIT));
    run.out_capacity = run.out != NULL ? needed : 0;
    if (run.out == NULL) run.status = LIPI_ERR_NO_MEMORY;
  }
  FN(run_all)(&run);
  LIPI_FREE(run.pieces);
  if (run.status != LIPI_OK || !FN(reserve)(&run, 1)) run.out_len = 0;
  if (run.out_capacity > 0) run.out[run.out_len] = 0;
  *out = run.out;
  *out_len = run.out_len;
  *capacity = run.out_capacity;
  return run.status;
}

#if !LIPI_UTF16
/* ---- Typing ---- */

/** The checkpoint for `text`, which goes on after `end`. The last token is only read again if the next
 * character continues it, or is a combining mark (which can split it, see `split_before_mark`). */
static lipi_checkpoint lipi_resume(const lipi_checkpoints *checkpoints,
                                   const lipi_config_u8 *config, const uint8_t *text, size_t len) {
  uint32_t key = char_at_u8(text, len, checkpoints->end.in_pos);
  bool is_changed =
      key == LIPI_END || lipi_is_latin_mark(key) ||
      (checkpoints->last_entry != LIPI_NO_ENTRY &&
       lipi_entry_next(&config->map->entries[checkpoints->last_entry], key) != LIPI_NO_ENTRY);
  return is_changed ? checkpoints->before_last : checkpoints->end;
}

/**
 * Sets the checkpoint at `pos`. A token is read only from the text from its start, so the next key
 * changes only the last one. There is none where that is not so (it is then not set):
 * - ॐ inside a word is split after the longest match, which can change when the next key extends it:
 *   after one at the end of the text.
 * - Tamil-Extended: a mAtrA goes before a superscript that is already written: after one.
 */
static bool lipi_set_checkpoint(const lipi_run_u8 *run, size_t settled_len,
                                lipi_checkpoint *checkpoint) {
  if (run->is_om_split_at_end || is_after_superscript_u8(run)) return false;
  checkpoint->in_pos = run->pos;
  checkpoint->out_len = settled_len + run->out_len;
  checkpoint->prev = run->prev;
  return true;
}

/**
 * Typing (`Normal`) into a script: all of the text of `run`, which goes on after the text of
 * `checkpoints`. They are set to where the next key can resume. Only what is new is written (in the
 * memory that `run` has).
 *
 * Returns the length of the output before that, which did not change. The context that is kept is
 * `run->prev`, it can be cleared if it has no items.
 */
static size_t lipi_type_text(lipi_run_u8 *run, lipi_checkpoints *checkpoints) {
  lipi_checkpoint start = lipi_resume(checkpoints, run->config, run->text, run->len);
  run->pos = start.in_pos;
  run->prev = start.prev;
  checkpoints->before_last = start;
  while (run->pos < run->len && run->status == LIPI_OK) {
    lipi_set_checkpoint(run, start.out_len, &checkpoints->before_last);
    step_of_u8(run, true);
  }
  if (!lipi_set_checkpoint(run, start.out_len, &checkpoints->end)) {
    checkpoints->end = checkpoints->before_last;
  }
  checkpoints->last_entry = run->last_entry;
  run->prev = lipi_prev_clear_syllable(run->prev);
  finish_u8(run, true);
  return start.out_len;
}
#endif

#undef UNIT
#undef FN
