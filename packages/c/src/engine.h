/*
 * Transliteration engine template, included twice by `lipilekhika.c` with `LIPI_UTF16` = 0 and 1.
 * `FN(name)` expands to `name_u8` or `name_u16`, avoiding UTF-8<->UTF-16 round-trips for UTF-16.
 *
 * Two execution tiers share a single forward pass:
 *   - `read_usual`: fast register-resident loop for common single-krama tokens (`lipi_usual_chars`).
 *   - `step`: general fallback handling multi-krama matches, custom options, Tamil-Extended
 *     superscript reordering, NFD marks, word-medial ॐ, and unknown/invalid code points.
 */

#if LIPI_UTF16
#define UNIT uint16_t
#define FN(name) name##_u16
#else
#define UNIT uint8_t
#define FN(name) name##_u8
#endif

/* ---- Encoding primitives & pre-encoded krama table ---- */

typedef struct FN(lipi_krama) {
  union {
    UNIT units[LIPI_TEXT_UNITS];
    uint64_t align;
  } text;
  uint8_t len;       /* > LIPI_TEXT_UNITS means stored out-of-line in `krama_texts` (UTF-8 only) */
  uint8_t usual_len; /* `len`, or `LIPI_NOT_USUAL` if too long or ends with a superscript */
  bool ends_with_superscript;
  uint8_t written; /* actual krama index written (e.g. mAtrA for a svara after a vyanjana) */
  bool has_joiner;
} FN(lipi_krama);

LIPI_INLINE uint32_t FN(char_at)(const UNIT *text, size_t len, size_t pos) {
#if LIPI_UTF16
  if (pos >= len) return LIPI_END;
  uint32_t u = text[pos];
  if (LIPI_LIKELY((u & 0xF800) != 0xD800)) return u;
  uint32_t next = pos + 1 < len ? text[pos + 1] : 0;
  if (u >= 0xDC00 || (next & 0xFC00) != 0xDC00) return LIPI_REPLACEMENT;
  return 0x10000 + ((u & 0x3FF) << 10 | (next & 0x3FF));
#else
  return lipi_utf8_at((const char *)text, len, pos);
#endif
}

LIPI_INLINE uint32_t FN(last_char)(const UNIT *text, size_t len) {
#if LIPI_UTF16
  if (len == 0) return LIPI_END;
  uint32_t u = text[len - 1];
  if (LIPI_LIKELY((u & 0xF800) != 0xD800)) return u;
  uint32_t prev = len > 1 ? text[len - 2] : 0;
  if (u < 0xDC00 || (prev & 0xFC00) != 0xD800) return LIPI_REPLACEMENT;
  return 0x10000 + ((prev & 0x3FF) << 10 | (u & 0x3FF));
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

static size_t FN(encoded_len)(lipi_str text) {
#if LIPI_UTF16
  size_t len = 0;
  for (size_t i = 0; i < text.len; i++) {
    uint8_t b = (uint8_t)text.data[i];
    len += ((b & 0xC0) != 0x80) + (size_t)(b >= 0xF0);
  }
  return len;
#else
  return text.len;
#endif
}

static void FN(encode)(UNIT *dst, lipi_str text) {
#if LIPI_UTF16
  for (size_t pos = 0; pos < text.len;) {
    uint32_t c = lipi_str_at(text, pos);
    pos += lipi_utf8_len(c);
    if (c < 0x10000) {
      *dst++ = (UNIT)c;
    } else {
      *dst++ = (UNIT)(0xD7C0 + (c >> 10));
      *dst++ = (UNIT)(0xDC00 | (c & 0x3FF));
    }
  }
#else
  if (text.len > 0) memcpy(dst, text.data, text.len);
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

static FN(lipi_krama) FN(make_krama)(lipi_str joiner, lipi_str text) {
  FN(lipi_krama) k;
  memset(&k, 0, sizeof(k));
  size_t jlen = FN(encoded_len)(joiner), len = jlen + FN(encoded_len)(text);
  k.len = (uint8_t)len;
  if (len <= LIPI_TEXT_UNITS) {
    FN(encode)(k.text.units, joiner);
    FN(encode)(k.text.units + jlen, text);
  }
  k.ends_with_superscript = lipi_is_superscript(lipi_utf8_last(text.data, text.len));
  k.usual_len = (len <= LIPI_TEXT_UNITS && !k.ends_with_superscript) ? k.len : LIPI_NOT_USUAL;
  return k;
}

static void FN(set_krama)(FN(lipi_krama) * kramas, size_t at, lipi_str text, lipi_str joiner,
                          size_t written, lipi_str written_text) {
  FN(lipi_krama) *alone = &kramas[at], *after = &kramas[LIPI_AFTER_VYANJANA + at];
  *alone = FN(make_krama)(LIPI_STR_EMPTY, text);
  alone->written = (uint8_t)at;
  *after = FN(make_krama)(joiner, written_text);
  after->written = (uint8_t)written;
  after->has_joiner = joiner.len > 0;
}

LIPI_INLINE void *volatile *FN(kramas_slot)(const lipi_script_data *data) {
#if LIPI_UTF16
  return &((lipi_script_data *)data)->utf16_kramas;
#else
  return &((lipi_script_data *)data)->utf8_kramas;
#endif
}

/*
 * Builds the 2x256 pre-encoded krama table:
 *   [0 .. 255]   : standalone kramas (0..116) and passthrough ASCII (128..255)
 *   [256 .. 511] : same entries as written after a pending vyanjana (prepended joiner, or mAtrA
 *                  for Brahmic svaras), so `read_usual` avoids branching on prior-consonant state.
 */
LIPI_COLD const FN(lipi_krama) * FN(load_kramas)(const lipi_script_data *data) {
  const size_t size = 2 * LIPI_AFTER_VYANJANA * sizeof(FN(lipi_krama));
  FN(lipi_krama) *kramas = (FN(lipi_krama) *)lipi_zalloc(size);
  if (kramas == NULL) return NULL;
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    lipi_str text = data->krama_texts[i], joiner = data->joiner;
    lipi_kind kind = lipi_kind_of_krama(i);
    int written = i;
    if (kind == LIPI_SVARA && data->is_brahmic) {
      /* Short/long vowels sharing identical text map to the short vowel's mAtrA. */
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

LIPI_INLINE const FN(lipi_krama) * FN(get_kramas)(const lipi_script_data *data) {
  void *kramas = lipi_load_once(FN(kramas_slot)(data));
  return LIPI_LIKELY(kramas != NULL) ? (const FN(lipi_krama) *)kramas : FN(load_kramas)(data);
}

/* ---- Run configuration and state ---- */

typedef struct FN(lipi_config) {
  const lipi_script_data *from;
  const lipi_script_data *to;
  const lipi_script_data *brahmic;
  lipi_mode mode;
  bool is_to_tamil_ext;
  bool is_from_tamil_ext;
  bool use_native_numerals;
  bool include_inherent_vowel;
  bool has_no_usual_loop; /* test hook to force general `step` */
  const lipi_map *map;
  const lipi_custom_char *customs;
  const FN(lipi_krama) * kramas;
  FN(lipi_krama) joiner;
  bool has_custom_joiner;
  uint32_t rule_mask;
  const lipi_option *options;
  const lipi_typing_map *preserved_chars;
} FN(lipi_config);

static bool FN(read_typing_chars)(FN(lipi_config) * cfg) {
  const lipi_typing_map *tmap = lipi_get_typing_map(cfg->to);
  if (tmap == NULL) return false;
  cfg->map = &tmap->map;
  cfg->customs = tmap->customs;
  return true;
}

static bool FN(config_init)(FN(lipi_config) * cfg, const lipi_script_data *from,
                            const lipi_script_data *to, bool is_typing) {
  memset(cfg, 0, sizeof(*cfg));
  const FN(lipi_krama) *kramas = FN(get_kramas)(to);
  if (kramas == NULL) return false;
  cfg->from = from;
  cfg->to = to;
  cfg->mode = from->is_brahmic && !to->is_brahmic   ? LIPI_BRAHMIC_TO_OTHER
              : !from->is_brahmic && to->is_brahmic ? LIPI_OTHER_TO_BRAHMIC
              : is_typing                           ? LIPI_TYPING_TO_OTHER
                                                    : LIPI_MODE_NONE;
  cfg->brahmic = cfg->mode == LIPI_BRAHMIC_TO_OTHER ? from : to;
  cfg->is_to_tamil_ext = to->script == LIPI_SCRIPT_TAMIL_EXTENDED;
  cfg->is_from_tamil_ext = from->script == LIPI_SCRIPT_TAMIL_EXTENDED;
  cfg->use_native_numerals = true;
  cfg->map = &from->map;
  cfg->kramas = kramas;
  cfg->joiner = kramas[to->is_brahmic ? LIPI_KRAMA_HALANT : LIPI_KRAMA_SCHWA];
  return !is_typing || FN(read_typing_chars)(cfg);
}

static void FN(join_with_zwj)(FN(lipi_config) * cfg) {
  cfg->joiner = FN(make_krama)(cfg->to->halant, lipi_str_of("\342\200\215", 3));
  cfg->has_custom_joiner = true;
}

static bool FN(config_options)(FN(lipi_config) * cfg, uint32_t enabled) {
  const lipi_options *options = lipi_get_options();
  if (options == NULL) return false;
  uint32_t active = 0;
  for (size_t i = 0; i < LIPI_OPTIONS; i++) {
    const lipi_option *opt = &options->items[i];
    if ((enabled >> i & 1) == 0 || !lipi_option_is_for(opt, cfg->from, cfg->to)) continue;
    active |= 1u << i;
    if (opt->rule_count > 0) cfg->rule_mask |= 1u << i;
  }
  cfg->options = options->items;
  cfg->use_native_numerals = (active & LIPI_OPT_NORMAL_TO_BRAHMIC_KEEP_ASCII_NUMERALS) == 0;
  cfg->include_inherent_vowel = (active & LIPI_OPT_NORMAL_TO_BRAHMIC_INCLUDE_INHERENT_VOWEL) != 0;
  if ((active & LIPI_OPT_NORMAL_TO_ALL_USE_TYPING_CHARS) != 0 && !FN(read_typing_chars)(cfg))
    return false;
  if ((active & LIPI_OPT_ALL_TO_NORMAL_PRESERVE_SPECIFIC_CHARS) != 0) {
    cfg->preserved_chars = lipi_get_typing_map(cfg->from);
    if (cfg->preserved_chars == NULL) return false;
  }
  if ((active & LIPI_OPT_ALL_TO_SINHALA_USE_CONJUNCT_ENABLING_HALANT) != 0) FN(join_with_zwj)(cfg);
  return true;
}

typedef struct FN(lipi_run) {
  const FN(lipi_config) * config;
  const UNIT *text;
  size_t len;
  size_t pos;
  UNIT *out;
  size_t out_len;
  size_t out_capacity;
  size_t *pieces; /* piece start offsets in `out` (allocated only when `rule_mask != 0`) */
  size_t piece_count;
  size_t piece_capacity;
  lipi_prev prev;
  lipi_status status;
  size_t last_entry;
  bool starts_in_word;
  bool is_om_split_at_end;
  size_t skipped_superscript; /* Tamil-Extended: position of a superscript already consumed */
} FN(lipi_run);

static void FN(run_init)(FN(lipi_run) * run, const FN(lipi_config) * cfg, const UNIT *text,
                         size_t len) {
  memset(run, 0, sizeof(*run));
  run->config = cfg;
  run->text = text;
  run->len = len;
  run->status = LIPI_OK;
  run->last_entry = LIPI_NO_ENTRY;
  run->skipped_superscript = LIPI_NO_POS;
}

/* ---- Output writing & syllable joining ---- */

LIPI_COLD bool FN(grow)(FN(lipi_run) * run, size_t units) {
  if (units > SIZE_MAX / 4 - run->out_len) {
    run->status = LIPI_ERR_NO_MEMORY;
    return false;
  }
  UNIT *out = (UNIT *)lipi_grow(run->out, &run->out_capacity, run->out_len + units, sizeof(UNIT));
  if (out == NULL) {
    run->status = LIPI_ERR_NO_MEMORY;
    return false;
  }
  run->out = out;
  return true;
}

LIPI_INLINE bool FN(reserve)(FN(lipi_run) * run, size_t units) {
  return LIPI_LIKELY(run->out_capacity - run->out_len >= units) || FN(grow)(run, units);
}

static void FN(add_piece)(FN(lipi_run) * run) {
  if (run->piece_count + 1 > run->piece_capacity) {
    size_t *grown = (size_t *)lipi_grow(run->pieces, &run->piece_capacity, run->piece_count + 1,
                                        sizeof(size_t));
    if (grown == NULL) {
      run->status = LIPI_ERR_NO_MEMORY;
      return;
    }
    run->pieces = grown;
  }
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

LIPI_INLINE void FN(put)(FN(lipi_run) * run, const FN(lipi_krama) * krama, const bool is_typing) {
  if (!FN(reserve)(run, LIPI_TEXT_UNITS)) return;
  if (!is_typing && krama->len > 0) FN(start_piece)(run);
  memcpy(run->out + run->out_len, krama->text.units, sizeof(krama->text.units));
  run->out_len += krama->len;
}

LIPI_INLINE void FN(put_krama)(FN(lipi_run) * run, int index, const bool is_typing) {
  if ((unsigned)index >= LIPI_KRAMAS) return;
  const FN(lipi_krama) *krama = &run->config->kramas[index];
  if (LIPI_LIKELY(krama->len <= LIPI_TEXT_UNITS)) {
    FN(put)(run, krama, is_typing);
  } else {
    FN(put_text)(run, run->config->to->krama_texts[index]);
  }
}

LIPI_INLINE bool FN(is_after_superscript)(const FN(lipi_run) * run) {
  return run->config->is_to_tamil_ext && lipi_is_superscript(FN(last_char)(run->out, run->out_len));
}

/** Moves a newly written mAtrA, halant, or Vedic svara before a preceding Tamil-Extended superscript. */
LIPI_NOINLINE void FN(move_before_superscript)(FN(lipi_run) * run, size_t start, lipi_kind kind) {
  size_t item_len = run->out_len - start;
  if (item_len == 0) return;
  uint32_t sup = FN(last_char)(run->out, start);
  if (!lipi_is_superscript(sup)) return;
  size_t sup_len = FN(char_len)(sup), hlen = run->config->joiner.len;
  UNIT *at = run->out + start - sup_len;
  const UNIT *item = run->out + start;
  bool is_matra = kind == LIPI_MATRA;
  bool starts_halant =
      item_len >= hlen && memcmp(item, run->config->joiner.text.units, hlen * sizeof(UNIT)) == 0;
  size_t moved = 0;
  if (starts_halant && (is_matra || item_len == hlen)) {
    moved = hlen;
  } else if (is_matra || lipi_is_vedic_svara(FN(last_char)(item, item_len))) {
    moved = item_len;
  }
  if (moved == 0) return;
  UNIT saved[4];
  memcpy(saved, at, sup_len * sizeof(UNIT));
  memmove(at, item, moved * sizeof(UNIT));
  memcpy(at + moved, saved, sup_len * sizeof(UNIT));
}

LIPI_INLINE bool FN(needs_joiner)(const FN(lipi_run) * run) {
  if (run->config->mode == LIPI_BRAHMIC_TO_OTHER) return lipi_prev_ends_with_vyanjana(run->prev);
  return run->config->mode == LIPI_OTHER_TO_BRAHMIC && lipi_prev_last_is_vyanjana(run->prev);
}

/**
 * Emits any joiner (schwa or halant) or mAtrA needed before `item`, and updates `run->prev`.
 * Returns true if `item` itself was already emitted here (vowel after vyanjana as mAtrA).
 */
LIPI_INLINE bool FN(join)(FN(lipi_run) * run, const lipi_item *item, const bool is_typing) {
  const FN(lipi_config) *cfg = run->config;
  if (cfg->mode == LIPI_MODE_NONE) return false;
  if (is_typing && cfg->mode == LIPI_TYPING_TO_OTHER) {
    run->prev = item->has_next ? lipi_prev_push(run->prev, LIPI_KIND_NONE, false) : 0;
    return false;
  }
  lipi_kind kind = item->kind;
  if (kind == LIPI_ANYA) run->prev = lipi_prev_clear_syllable(run->prev);
  bool is_nuqta = lipi_str_eq(item->text, cfg->brahmic->nuqta);
  bool is_written = false;
  if (cfg->mode == LIPI_BRAHMIC_TO_OTHER) {
    if (kind != LIPI_MATRA && !item->is_halant && !is_nuqta &&
        lipi_prev_ends_with_vyanjana(run->prev)) {
      FN(put)(run, &cfg->joiner, is_typing);
    }
  } else {
    size_t start = run->out_len;
    bool after_vy = lipi_prev_last_is_vyanjana(run->prev);
    bool needs_halant = cfg->include_inherent_vowel
                            ? kind == LIPI_VYANJANA && lipi_prev_ends_with_vyanjana(run->prev)
                            : after_vy && !item->is_halant;
    if (after_vy && kind == LIPI_SVARA) {
      is_written = true;
      int svara = item->kramas.len > 0 ? item->kramas.items[0] : -1;
      if ((unsigned)svara < LIPI_KRAMAS)
        FN(put_krama)(run, cfg->kramas[LIPI_AFTER_VYANJANA + svara].written, is_typing);
    } else if (after_vy && kind == LIPI_MATRA) {
      is_written = true;
      FN(put_text)(run, item->text);
    } else if (needs_halant) {
      FN(put)(run, &cfg->joiner, is_typing);
    }
    if (cfg->is_to_tamil_ext) FN(move_before_superscript)(run, start, LIPI_MATRA);
  }
  /* In typing mode, keep context after a superscript so a following Vedic svara moves before it. */
  bool ends_ctx = is_typing && !item->has_next && kind != LIPI_VYANJANA;
  if (ends_ctx && cfg->is_to_tamil_ext) {
    int last = item->kramas.len > 0 ? item->kramas.items[item->kramas.len - 1] : -1;
    ends_ctx = !((unsigned)last < LIPI_KRAMAS && cfg->kramas[last].ends_with_superscript) &&
               !FN(is_after_superscript)(run);
  }
  run->prev = ends_ctx ? 0 : lipi_prev_push(run->prev, kind, is_nuqta);
  return is_written;
}

/* ---- Custom option rewrite rules ---- */

LIPI_INLINE uint32_t FN(char_before)(const FN(lipi_run) * run, size_t *end) {
  uint32_t c = FN(last_char)(run->text, *end);
  if (c != LIPI_END) *end -= FN(char_len)(c);
  return c;
}

/** True if the last emitted piece equals `krama` (and `krama` is the first index with that text). */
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

static void FN(replace_last_pieces)(FN(lipi_run) * run, size_t count, lipi_kramas kramas) {
  size_t kept = run->piece_count > count ? run->piece_count - count : 0;
  if (kept < run->piece_count) {
    run->out_len = run->pieces[kept];
    run->piece_count = kept;
  }
  for (size_t i = 0; i < kramas.len; i++) FN(put_krama)(run, kramas.items[i], false);
}

/** True if the kramas ending at the current match match `prev` (walking backwards into input). */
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
  lipi_str text = rule->replace_text;
  if ((next_char == LIPI_ZWJ || next_char == LIPI_ZWNJ) &&
      lipi_utf8_last(text.data, text.len) == LIPI_ZWJ) {
    return;
  }
  for (size_t i = 0; i < rule->to_replace.len; i++) {
    if (!FN(last_piece_is)(run, rule->to_replace.items[i])) continue;
    FN(replace_last_pieces)(run, 1, rule->replace_with);
    FN(put_text)(run, text);
    return;
  }
}

static void FN(apply_rules)(FN(lipi_run) * run, size_t match_start, lipi_kramas match,
                            int next_in_match) {
  const FN(lipi_config) *cfg = run->config;
  uint32_t next_char = LIPI_END;
  int next_krama = next_in_match;
  if (next_in_match == LIPI_NEXT_FROM_INPUT) {
    next_char = FN(char_at)(run->text, run->len, run->pos);
    if (next_char != LIPI_END) next_krama = lipi_krama_of_char(cfg->from, next_char);
  }
  for (size_t i = 0; i < LIPI_OPTIONS; i++) {
    if ((cfg->rule_mask >> i & 1) == 0) continue;
    const lipi_option *opt = &cfg->options[i];
    for (size_t r = 0; r < opt->rule_count; r++)
      FN(apply_rule)(run, &opt->rules[r], match_start, match, next_char, next_krama);
  }
}

/* ---- Tamil-Extended input matching ---- */

static uint32_t FN(superscript_after_svaras)(const FN(lipi_run) * run, size_t *pos) {
  uint32_t c = FN(char_at)(run->text, run->len, *pos);
  while (lipi_is_vedic_svara(c)) {
    *pos += FN(char_len)(c);
    c = FN(char_at)(run->text, run->len, *pos);
  }
  return lipi_is_superscript(c) ? c : LIPI_END;
}

/** Looks past `[halant | mAtrA{1,2}]? svara*` for a trailing superscript belonging to `index`. */
static size_t FN(match_with_later_superscript)(FN(lipi_run) * run, size_t index) {
  const lipi_script_data *from = run->config->from;
  size_t pos = run->pos;
  uint32_t c = FN(char_at)(run->text, run->len, pos);
  if (lipi_is_halant(from, c)) {
    pos += FN(char_len)(c);
  } else {
    for (int i = 0; i < 2 && lipi_krama_kind(from, lipi_krama_of_char(from, c)) == LIPI_MATRA;
         i++) {
      pos += FN(char_len)(c);
      c = FN(char_at)(run->text, run->len, pos);
    }
  }
  bool has_sign = pos > run->pos;
  uint32_t sup = FN(superscript_after_svaras)(run, &pos);
  if (sup == LIPI_END || pos == run->pos) return LIPI_NO_ENTRY;
  bool can_skip =
      run->skipped_superscript == LIPI_NO_POS || (!has_sign && run->skipped_superscript < run->pos);
  if (!can_skip) return LIPI_NO_ENTRY;
  size_t found = lipi_entry_next(&from->map.entries[index], sup);
  if (found != LIPI_NO_ENTRY) run->skipped_superscript = pos;
  return found;
}

/** Stops before a trailing halant (+ letter) if that halant begins a superscript mAtrA (e.g. ்ரு²). */
static size_t FN(split_before_halant_matra)(FN(lipi_run) * run, size_t index) {
  const lipi_script_data *from = run->config->from;
  lipi_str text = from->map.entries[index].text;
  lipi_str head = lipi_without_last(text);
  if (!lipi_is_halant(from, lipi_str_at(text, head.len))) {
    head = lipi_without_last(head);
    if (!lipi_is_halant(from, lipi_str_at(text, head.len))) return LIPI_NO_ENTRY;
  }
  if (head.len == 0) return LIPI_NO_ENTRY;
  lipi_str tail = lipi_str_of(text.data + head.len, text.len - head.len);

  size_t tail_start = run->pos;
  for (lipi_str rest = tail; rest.len > 0; rest = lipi_without_last(rest))
    if (FN(char_before)(run, &tail_start) != lipi_utf8_last(rest.data, rest.len))
      return LIPI_NO_ENTRY;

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
  uint32_t sup = FN(superscript_after_svaras)(run, &pos);
  if (matra == LIPI_NO_ENTRY || sup == LIPI_END) return LIPI_NO_ENTRY;
  matra = lipi_entry_next(&from->map.entries[matra], sup);
  if (matra == LIPI_NO_ENTRY) return LIPI_NO_ENTRY;
  lipi_kramas k = from->map.entries[matra].krama;
  if (k.len != 1 || lipi_krama_kind(from, k.items[0]) != LIPI_MATRA) return LIPI_NO_ENTRY;
  size_t found = lipi_map_find(&from->map, head);
  if (found != LIPI_NO_ENTRY) run->pos = tail_start;
  return found;
}

static size_t FN(match_tamil_ext)(FN(lipi_run) * run, size_t index) {
  const lipi_entry *entries = run->config->map->entries;
  for (;;) {
    uint32_t next = FN(char_at)(run->text, run->len, run->pos);
    if (run->skipped_superscript != LIPI_NO_POS && lipi_is_superscript(next)) {
      if (run->skipped_superscript != run->pos) {
        index = lipi_entry_next(&entries[index], next);
        if (index == LIPI_NO_ENTRY) return index;
      }
      run->pos += FN(char_len)(next);
      next = FN(char_at)(run->text, run->len, run->pos);
    }
    if (entries[index].next_count == 0) return index;
    size_t with_sup = FN(match_with_later_superscript)(run, index);
    if (with_sup != LIPI_NO_ENTRY) return with_sup;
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

/* ---- Longest-prefix map matcher ---- */

/** NFD split: stops before the last char if `mark` combines with it rather than the full match. */
static size_t FN(split_before_mark)(const lipi_map *map, lipi_str text, uint32_t mark) {
  lipi_str head = lipi_without_last(text);
  size_t idx = lipi_map_find(map, head);
  if (idx == LIPI_NO_ENTRY || !map->entries[idx].is_fully_read) return LIPI_NO_ENTRY;
  return lipi_map_find_two(map, lipi_str_at(text, head.len), mark) != LIPI_NO_ENTRY ? idx
                                                                                    : LIPI_NO_ENTRY;
}

/** Word-medial ॐ: falls back to the longest fully-read prefix (e.g. IAST `logoṃ` -> लोगों). */
static size_t FN(split_om)(const lipi_map *map, lipi_str om) {
  while (om.len > 0) {
    om = lipi_without_last(om);
    size_t part = lipi_map_find(map, om);
    if (part != LIPI_NO_ENTRY && map->entries[part].is_fully_read) return part;
  }
  return LIPI_NO_ENTRY;
}

/** After a vyanjana, retracts a match that started with a vowel and then became non-vowel (`kAUM`). */
static size_t FN(retract_to_vowel)(const FN(lipi_run) * run, lipi_str text) {
  const lipi_map *map = run->config->map;
  size_t vowel = LIPI_NO_ENTRY;
  uint32_t c = lipi_str_at(text, 0);
  size_t pos = lipi_utf8_len(c);
  size_t idx = lipi_char_get(&map->chars, c);
  for (;;) {
    const lipi_entry *e = &map->entries[idx];
    lipi_kind kind = lipi_krama_kind(run->config->to, lipi_entry_krama(e));
    if (kind == LIPI_SVARA || kind == LIPI_MATRA) {
      vowel = idx;
    } else if (vowel != LIPI_NO_ENTRY && e->has_krama) {
      return vowel;
    }
    c = lipi_str_at(text, pos);
    if (c == LIPI_END) return LIPI_NO_ENTRY;
    pos += lipi_utf8_len(c);
    idx = lipi_entry_next(e, c);
    if (idx == LIPI_NO_ENTRY) return idx;
  }
}

static size_t FN(shorten_match)(FN(lipi_run) * run, size_t index, size_t start) {
  const FN(lipi_config) *cfg = run->config;
  const lipi_map *map = cfg->map;
  const lipi_entry *e = &map->entries[index];
  int krama = lipi_entry_krama(e);
  if (krama <= 0 && cfg->mode == LIPI_OTHER_TO_BRAHMIC && lipi_prev_ends_with_vyanjana(run->prev)) {
    size_t vowel = FN(retract_to_vowel)(run, e->text);
    if (vowel != LIPI_NO_ENTRY) return vowel;
  }
  uint32_t next = FN(char_at)(run->text, run->len, run->pos);
  if (lipi_is_latin_mark(next)) {
    size_t head = FN(split_before_mark)(map, e->text, next);
    if (head != LIPI_NO_ENTRY) return head;
  }
  if (krama == LIPI_KRAMA_OM && lipi_is_om_only_at_word_start(cfg->from, cfg->to)) {
    uint32_t before = FN(char_before)(run, &start);
    if (before == LIPI_END ? run->starts_in_word : lipi_is_in_word(before)) {
      run->is_om_split_at_end = next == LIPI_END;
      return FN(split_om)(map, e->text);
    }
  }
  return LIPI_NO_ENTRY;
}

/** True if a dead-consonant sign (Tamil anusvAra ம்) is preceded by a valid base syllable. */
static bool FN(sign_has_base)(const FN(lipi_run) * run, size_t start) {
  const lipi_script_data *from = run->config->from;
  uint32_t last;
  do {
    last = FN(char_before)(run, &start);
  } while (lipi_is_vedic_svara(last));
  if (last == LIPI_END) return false;
  int krama = lipi_krama_of_char(from, last);
  if (krama == -1) {
    uint32_t first = FN(char_before)(run, &start);
    if (first == LIPI_END) return false;
    size_t idx = lipi_map_find_two(&from->map, first, last);
    if (idx == LIPI_NO_ENTRY) return false;
    lipi_kramas k = from->map.entries[idx].krama;
    krama = k.len > 0 ? k.items[k.len - 1] : -1;
  }
  return lipi_krama_kind(from, krama) != LIPI_KIND_NONE;
}

LIPI_INLINE size_t FN(match)(FN(lipi_run) * run, size_t index, size_t start, const bool is_typing) {
  const FN(lipi_config) *cfg = run->config;
  const lipi_script_data *from = cfg->from;
  const lipi_entry *entries = cfg->map->entries;
  size_t first_end = run->pos;
  if (!is_typing && cfg->is_from_tamil_ext) {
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
    if (index == LIPI_NO_ENTRY ||
        (index == from->dead_consonant_sign && !FN(sign_has_base)(run, start))) {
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

/* ---- General transliteration step ---- */

static bool FN(is_only_read_in_longer_text)(const FN(lipi_run) * run, lipi_str text) {
  const lipi_script_data *from = run->config->from;
  if (lipi_krama_of_char(from, lipi_str_at(text, 0)) != -1) return false;
  size_t idx = lipi_map_find(&from->map, text);
  size_t pos = run->pos;
  bool is_first = true;
  while (idx != LIPI_NO_ENTRY) {
    const lipi_entry *e = &from->map.entries[idx];
    if (e->has_krama && e->has_output) return !is_first;
    is_first = false;
    uint32_t c = FN(char_at)(run->text, run->len, pos);
    if (c >= LIPI_INVALID) return false;
    idx = lipi_entry_next(e, c);
    pos += FN(char_len)(c);
  }
  return false;
}

static bool FN(preserved_char)(const FN(lipi_run) * run, uint32_t c, char *utf8, lipi_item *item) {
  lipi_str text = lipi_str_of(utf8, lipi_utf8_put(utf8, c));
  const lipi_typing_map *tmap = run->config->preserved_chars;
  for (size_t i = tmap->custom_count; i > 0; i--) {
    const lipi_custom_char *custom = &tmap->customs[i - 1];
    if (!lipi_str_eq(custom->text, text)) continue;
    if (FN(is_only_read_in_longer_text)(run, text)) return false;
    item->text = custom->text;
    item->kind = custom->kind;
    if (custom->key >= 0) item->output = tmap->map.entries[custom->key].text;
    return true;
  }
  return false;
}

LIPI_INLINE bool FN(read)(FN(lipi_run) * run, char *utf8, lipi_item *item, const bool is_typing) {
  const FN(lipi_config) *cfg = run->config;
  const lipi_script_data *from = cfg->from;
  const lipi_map *map = cfg->map;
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
    bool is_skipped = start == run->skipped_superscript;
    run->skipped_superscript = LIPI_NO_POS;
    if (is_skipped) return false;
  }
  if (!is_typing && LIPI_UNLIKELY(cfg->preserved_chars != NULL) &&
      FN(preserved_char)(run, c, utf8, item)) {
    return true;
  }

  unsigned first_idx = lipi_char_get(&map->chars, c);
  bool is_kept_digit = !cfg->use_native_numerals && c >= '0' && c <= '9';
  size_t idx = first_idx < LIPI_DIRECT_KRAMA && !is_kept_digit
                   ? FN(match)(run, first_idx, start, is_typing)
                   : LIPI_NO_ENTRY;
  run->last_entry = idx;
  if (idx != LIPI_NO_ENTRY) {
    const lipi_entry *e = &map->entries[idx];
    item->text = e->text;
    item->has_next = e->next_count > 0;
    if (cfg->customs != NULL && e->custom >= 0) {
      const lipi_custom_char *custom = &cfg->customs[e->custom];
      item->kind = custom->kind;
      item->output = custom->text;
      return true;
    }
    item->kind = (lipi_kind)e->kind;
    item->kramas = e->krama;
    item->is_halant =
        (e->krama.len == 1 && e->krama.items[0] == LIPI_KRAMA_HALANT) ||
        (!is_typing && cfg->is_from_tamil_ext && lipi_str_starts_with(e->text, from->halant));
    if (!e->has_krama && cfg->mode == LIPI_OTHER_TO_BRAHMIC) item->has_next = false;
    if (e->has_output) return true;
  } else {
    int krama = is_kept_digit                   ? -1
                : first_idx < LIPI_DIRECT_KRAMA ? lipi_krama_of_char(from, c)
                : first_idx >= LIPI_SKIP_CHAR   ? -1
                                                : (int)(first_idx - LIPI_DIRECT_KRAMA);
    item->text = lipi_str_of(utf8, lipi_utf8_put(utf8, c));
    item->kind = lipi_kind_of_krama(krama);
    item->is_halant = krama == LIPI_KRAMA_HALANT;
    item->kramas = lipi_one_krama(krama);
    if (krama != -1) return true;
  }

  /* Drop ZWJ/ZWNJ when transliterating Brahmic -> romanization without breaking syllable state. */
  if (cfg->mode == LIPI_BRAHMIC_TO_OTHER && (c == LIPI_ZWJ || c == LIPI_ZWNJ)) return false;
  bool is_prefix = item->kramas.len > 0;
  item->kind = LIPI_KIND_NONE;
  item->kramas.len = 0;
  item->is_halant = lipi_str_eq(item->text, cfg->brahmic->halant);
  item->has_next = item->has_next && is_prefix;
  item->ends_context = !(is_kept_digit || (is_prefix && is_typing));
  item->output = item->text;
  return true;
}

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
  if (has_rules && kramas.len > 0) FN(apply_rules)(run, start, kramas, LIPI_NEXT_FROM_INPUT);
}

LIPI_NOINLINE void FN(step)(FN(lipi_run) * run) { FN(step_of)(run, false); }

LIPI_INLINE void FN(finish)(FN(lipi_run) * run, const bool is_typing) {
  const FN(lipi_config) *cfg = run->config;
  bool omit = cfg->mode == LIPI_OTHER_TO_BRAHMIC && cfg->include_inherent_vowel;
  if (!FN(needs_joiner)(run) || omit) return;
  size_t start = run->out_len;
  FN(put)(run, &cfg->joiner, is_typing);
  if (cfg->is_to_tamil_ext) FN(move_before_superscript)(run, start, LIPI_MATRA);
}

/* ---- Fast loop for common characters ---- */

LIPI_INLINE lipi_usual_char FN(usual_char)(const UNIT *text, size_t len, size_t pos, uint32_t block,
                                           const bool has_block) {
  lipi_usual_char u = {LIPI_NO_INDEX, 1};
#if LIPI_UTF16
  if (LIPI_UNLIKELY(pos >= len)) return u;
  uint32_t unit = text[pos];
  if (has_block && unit >> 7 == block) {
    u.index = 0x80 | (unit & 0x7F);
  } else if (unit < 0x80) {
    u.index = unit;
  }
#else
  if (!has_block) {
    if (LIPI_LIKELY(pos < len) && text[pos] < 0x80) u.index = text[pos];
    return u;
  }
  uint32_t bytes;
  if (LIPI_LIKELY(pos + 4 <= len)) {
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_BIG_ENDIAN__
    bytes = text[pos] | (uint32_t)text[pos + 1] << 8 | (uint32_t)text[pos + 2] << 16;
#else
    memcpy(&bytes, text + pos, 4);
#endif
  } else {
    if (pos >= len) return u;
    bytes = text[pos];
    if (pos + 1 < len) bytes |= (uint32_t)text[pos + 1] << 8;
    if (pos + 2 < len) bytes |= (uint32_t)text[pos + 2] << 16;
  }
  uint32_t first = bytes & 0xFF;
  if (first < 0x80) {
    u.index = first;
  } else if ((bytes & LIPI_BLOCK_KEY_MASK) == block) {
    u.index = 0x80 | (bytes >> 2 & 0x40) | (bytes >> 16 & 0x3F);
    u.len = 3;
  }
#endif
  return u;
}

LIPI_NOINLINE bool FN(follow_usual)(const lipi_usual_chars *table, const UNIT *text, size_t len,
                                    size_t pos, lipi_action *item, size_t *end) {
#if LIPI_UTF16
  const uint32_t block = table->block_id;
#else
  const uint32_t block = table->block_key;
#endif
  lipi_usual_char first = FN(usual_char)(text, len, pos, block, true);
  *item = table->items[first.index];
  *end = pos + first.len;
  const lipi_usual_entry *e = &table->entry_items[table->entries[first.index]];
  for (;;) {
    lipi_usual_char next = FN(usual_char)(text, len, *end, block, true);
    if (next.index == 0) return false;
    if (next.index == LIPI_NO_INDEX) return *end == len;
    int n = next.index == e->next[0] ? 0 : next.index == e->next[1] ? 1 : -1;
    if (n < 0) return true;
    e = &table->entry_items[e->longer[n]];
    *item = e->item;
    *end += next.len;
  }
}

LIPI_INLINE size_t FN(half_after)(lipi_action item, const bool has_context) {
  return has_context ? (size_t)(item >> LIPI_ACTION_KRAMA_SHIFT) & LIPI_AFTER_VYANJANA : 0;
}

LIPI_INLINE void FN(read_usual)(FN(lipi_run) * run, const lipi_usual_chars *table,
                                const bool has_context, const bool has_block) {
  const FN(lipi_config) *cfg = run->config;
  const FN(lipi_krama) *const kramas = cfg->kramas;
  const lipi_action *const items = table->items;
#if LIPI_UTF16
  const uint32_t block = table->block_id;
#else
  const uint32_t block = table->block_key;
#endif
  const lipi_action slow_bits = LIPI_SLOW | (cfg->use_native_numerals ? 0 : LIPI_IS_ASCII_DIGIT);
  size_t half = has_context && FN(needs_joiner)(run) ? LIPI_AFTER_VYANJANA : 0;
  const UNIT *const text = run->text;
  const size_t len = run->len;
  if (!FN(reserve)(run, LIPI_ROOM)) return;
  UNIT *at = run->out + run->out_len;
  const UNIT *limit = run->out + run->out_capacity - LIPI_ROOM;
  size_t pos = run->pos;
  lipi_usual_char first = FN(usual_char)(text, len, pos, block, has_block);
  size_t end = pos + first.len;
  lipi_action item = items[first.index];
  for (;;) {
    lipi_usual_char next = FN(usual_char)(text, len, end, block, has_block);
    lipi_action next_item = items[next.index];
    if (LIPI_UNLIKELY((item & (next_item >> LIPI_CLASS_SHIFT | slow_bits)) != 0)) {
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
      const FN(lipi_krama) *written = &kramas[krama->written];
      if (written->len > LIPI_TEXT_UNITS) break;
      if (krama->has_joiner) {
        memcpy(at, cfg->joiner.text.units, sizeof(cfg->joiner.text.units));
        at += cfg->joiner.len;
      }
      memcpy(at, written->text.units, sizeof(written->text.units));
      at += written->len;
      if (written->ends_with_superscript) {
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

static bool FN(has_usual_loop)(const FN(lipi_config) * cfg) {
  return !cfg->has_no_usual_loop && cfg->rule_mask == 0 && cfg->preserved_chars == NULL &&
         cfg->customs == NULL && !cfg->has_custom_joiner && !cfg->is_from_tamil_ext &&
         !(cfg->mode == LIPI_OTHER_TO_BRAHMIC && cfg->include_inherent_vowel);
}

/* ---- Top-level pass ---- */

static void FN(run_all)(FN(lipi_run) * run) {
  const FN(lipi_config) *cfg = run->config;
  const lipi_usual_chars *table = NULL;
  if (FN(has_usual_loop)(cfg)) {
    table = lipi_get_usual_chars(cfg->from);
    if (table == NULL) run->status = LIPI_ERR_NO_MEMORY;
  }
  while (run->pos < run->len && run->status == LIPI_OK) {
    if (table != NULL && !FN(is_after_superscript)(run)) {
      if (cfg->mode == LIPI_BRAHMIC_TO_OTHER) {
        FN(read_brahmic_to_other)(run, table);
      } else if (cfg->mode == LIPI_OTHER_TO_BRAHMIC) {
        FN(read_other_to_brahmic)(run, table);
      } else if (cfg->from->is_brahmic) {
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

static size_t FN(capacity_for)(size_t len, const FN(lipi_config) * cfg) {
#if LIPI_UTF16
  if (FN(encoded_len)(cfg->to->joiner) > 1) return len < SIZE_MAX / 2 ? len * 2 : len;
  return len + (len / 4 < 1 << 20 ? len / 4 : 1 << 20);
#else
  if (cfg->mode == LIPI_OTHER_TO_BRAHMIC) return len < SIZE_MAX / 4 ? len * 3 : len;
  return len + len / 2;
#endif
}

static lipi_status FN(transliterate)(const FN(lipi_config) * cfg, const UNIT *text, size_t len,
                                     UNIT **out, size_t *out_len, size_t *capacity) {
  FN(lipi_run) run;
  FN(run_init)(&run, cfg, text, len);
  run.out = *out;
  run.out_capacity = *capacity;
  size_t needed = FN(capacity_for)(len, cfg) + LIPI_ROOM + 1;
  if (run.out_capacity < needed) {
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
/* ---- Incremental typing pass (UTF-8 only) ---- */

static lipi_checkpoint lipi_resume(const lipi_checkpoints *cp, const lipi_config_u8 *cfg,
                                   const uint8_t *text, size_t len) {
  uint32_t key = char_at_u8(text, len, cp->end.in_pos);
  bool reparse_last = key == LIPI_END || lipi_is_latin_mark(key) ||
                      (cp->last_entry != LIPI_NO_ENTRY &&
                       lipi_entry_next(&cfg->map->entries[cp->last_entry], key) != LIPI_NO_ENTRY);
  return reparse_last ? cp->before_last : cp->end;
}

static bool lipi_set_checkpoint(const lipi_run_u8 *run, size_t settled_len, lipi_checkpoint *cp) {
  if (run->is_om_split_at_end || is_after_superscript_u8(run)) return false;
  cp->in_pos = run->pos;
  cp->out_len = settled_len + run->out_len;
  cp->prev = run->prev;
  return true;
}

static size_t lipi_type_text(lipi_run_u8 *run, lipi_checkpoints *cp) {
  lipi_checkpoint start = lipi_resume(cp, run->config, run->text, run->len);
  run->pos = start.in_pos;
  run->prev = start.prev;
  cp->before_last = start;
  while (run->pos < run->len && run->status == LIPI_OK) {
    lipi_set_checkpoint(run, start.out_len, &cp->before_last);
    step_of_u8(run, true);
  }
  if (!lipi_set_checkpoint(run, start.out_len, &cp->end)) cp->end = cp->before_last;
  cp->last_entry = run->last_entry;
  run->prev = lipi_prev_clear_syllable(run->prev);
  finish_u8(run, true);
  return start.out_len;
}
#endif

#undef UNIT
#undef FN
