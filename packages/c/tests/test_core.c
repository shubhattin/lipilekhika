/*
 * Core tests covering script data invariants, transliteration, UTF-16, typing, and OOM recovery.
 * Includes `lipilekhika.c` directly to inspect internal tables and inject allocation failures.
 *
 *   test_core <cases folder> [test name prefix]
 */
#include <stdlib.h>

static long allocations_left = -1;
static long allocation_count;
static void *test_realloc(void *block, size_t size) {
  allocation_count++;
  if (allocations_left == 0) return NULL;
  if (allocations_left > 0) allocations_left--;
  return realloc(block, size);
}
#define LIPI_MALLOC(size) test_realloc(NULL, size)
#define LIPI_REALLOC(block, size) test_realloc(block, size)
#define LIPI_FREE(block) free(block)

#include "../src/lipilekhika.c"

#include "cases.h"
#include "check.h"

static const char *case_folder;

/* ---- Helpers ---- */

static const lipi_script_data *script_at(size_t index) {
  const lipi_script_data *data = lipi_get_script_data(index);
  if (data == NULL) exit(2);
  return data;
}

static uint64_t rng_state = 0xD1B54A32D192ED03u;
static size_t random_below(size_t limit) {
  rng_state ^= rng_state << 13;
  rng_state ^= rng_state >> 7;
  rng_state ^= rng_state << 17;
  return (size_t)(rng_state % limit);
}

static const char *const OTHER_PARTS[] = {
    " ",          "\n",       "~",      ".",      "-",      "1",      "0",      "q",
    "\xCC\x84",   "\xCC\xA3", "\u200D", "\u200C", "\u0951", "\u0952", "\u00E9", "\u5B57",
    "\U0001F600", "\u094D",   "k",      "A",      "AUM",    "x",      "_",      "'"};
#define OTHER_COUNT (sizeof(OTHER_PARTS) / sizeof(OTHER_PARTS[0]))

typedef struct parts {
  lipi_str items[2048];
  size_t count;
} parts;

static void add_part(parts *to, lipi_str part) {
  if (part.len > 0 && to->count < 2048) to->items[to->count++] = part;
}

static void add_other_parts(parts *to) {
  for (int rep = 0; rep < 4; rep++)
    for (size_t i = 0; i < OTHER_COUNT; i++)
      add_part(to, lipi_str_of(OTHER_PARTS[i], strlen(OTHER_PARTS[i])));
}

static void parts_of_script(parts *to, const lipi_script_data *data) {
  to->count = 0;
  for (size_t i = 0; i < data->map.count; i++) add_part(to, data->map.entries[i].text);
  for (int i = 0; i < LIPI_KRAMAS; i++) add_part(to, data->krama_texts[i]);
  const lipi_typing_map *tmap = lipi_get_typing_map(data);
  for (size_t i = 0; i < tmap->custom_count; i++) add_part(to, tmap->customs[i].text);
  for (int i = 0; i < 30; i++) {
    add_part(to, data->halant);
    add_part(to, data->nuqta);
  }
  for (int i = 0; i < 10; i++) add_part(to, lipi_str_of("\0", 1));
  add_other_parts(to);
}

static size_t random_text(char *dst, const parts *from) {
  size_t len = 0;
  for (size_t n = 1 + random_below(12); n > 0; n--) {
    lipi_str part = from->items[random_below(from->count)];
    memcpy(dst + len, part.data, part.len);
    len += part.len;
  }
  dst[len] = '\0';
  return len;
}

static size_t utf16_to_utf8(const uint16_t *units, size_t len, char *dst) {
  size_t out_len = 0;
  for (size_t pos = 0; pos < len;) {
    uint32_t c = char_at_u16(units, len, pos);
    pos += char_len_u16(c);
    out_len += lipi_utf8_put(dst + out_len, c);
  }
  return out_len;
}

static bool has_vedic_svara(const char *text) {
  return strstr(text, "\u0951") || strstr(text, "\u0952") || strstr(text, "\u1CDA") ||
         strstr(text, "\u1CDB");
}

/* ---- Script data invariants ---- */

static void test_data_limits(void) {
  CHECK(LIPI_TYPING_MAPS == 7, "%d typing maps", (int)LIPI_TYPING_MAPS);
  for (size_t s = 0; s < LIPI_SCRIPTS; s++) {
    const lipi_script_data *data = script_at(s);
    const char *name = lipi_script_name(data->script);
    lipi_str line[5];
    lipi_fields(LIPI_DATA[LIPI_FIRST_SCRIPT + s], ' ', line, 5);
    size_t commas = 0;
    for (size_t i = 0; i < line[3].len; i++) commas += line[3].data[i] == ',';
    CHECK(commas == LIPI_KRAMAS - 1, "%s: %zu kramas", name, commas + 1);

    const lipi_krama_u8 *u8 = get_kramas_u8(data);
    const lipi_krama_u16 *u16 = get_kramas_u16(data);
    for (int i = 0; i < LIPI_KRAMAS; i++) {
      CHECK(u16[i].len <= LIPI_TEXT_UNITS, "%s: krama %d too long", name, i);
      CHECK(u8[LIPI_AFTER_VYANJANA + i].written < LIPI_KRAMAS, "%s: krama %d", name, i);
    }
    CHECK(data->joiner.len + 3 <= LIPI_TEXT_UNITS, "%s: joiner too long", name);

    const lipi_map *maps[2] = {&data->map, &lipi_get_typing_map(data)->map};
    for (int m = 0; m < 2; m++) {
      CHECK(maps[m]->count < LIPI_DIRECT_KRAMA, "%s: too many entries", name);
      for (size_t i = 0; i < maps[m]->count; i++) {
        const lipi_entry *e = &maps[m]->entries[i];
        CHECK(e->text.len <= 32, "%s: entry %zu too long", name, i);
        CHECK(lipi_map_find(maps[m], e->text) == i, "%s: entry %zu not found", name, i);
        lipi_str head = lipi_without_last(e->text);
        uint32_t first = lipi_single_char(head);
        if (first != LIPI_END) {
          CHECK(lipi_map_find_two(maps[m], first, lipi_str_at(e->text, head.len)) == i,
                "%s: find_two %zu", name, i);
        }
        for (size_t k = 0; k < e->krama.len; k++)
          CHECK(e->krama.items[k] >= -1 && e->krama.items[k] < LIPI_KRAMAS, "%s: entry %zu krama",
                name, i);
        for (size_t n = 0; n < e->next_count; n++) {
          lipi_str longer = maps[m]->entries[e->next[n].value].text;
          CHECK(lipi_str_eq(lipi_without_last(longer), e->text) &&
                    lipi_utf8_last(longer.data, longer.len) == e->next[n].c,
                "%s: entry %zu next", name, i);
        }
      }
    }
  }
}

static void test_data_lookups(void) {
  for (size_t s = 0; s < LIPI_SCRIPTS; s++) {
    const lipi_script_data *data = script_at(s);
    for (int i = 0; i < LIPI_KRAMAS; i++) {
      uint32_t c = lipi_single_char(data->krama_texts[i]);
      if (c == LIPI_END) continue;
      int first = 0;
      while (!lipi_str_eq(data->krama_texts[first], data->krama_texts[i])) first++;
      CHECK(lipi_krama_of_char(data, c) == first, "%s: krama %d", data->name.data, i);
    }
  }
}

static void test_data_retracted_matches(void) {
  for (size_t s = 0; s < LIPI_SCRIPTS; s++) {
    const lipi_script_data *data = script_at(s);
    if (data->is_brahmic) continue;
    const lipi_map *maps[2] = {&data->map, &lipi_get_typing_map(data)->map};
    for (int m = 0; m < 2; m++) {
      for (size_t i = 0; i < maps[m]->count; i++) {
        const lipi_entry *e = &maps[m]->entries[i];
        bool has_vowel = false;
        for (size_t end = 0; end < e->text.len;) {
          end += lipi_utf8_len(lipi_str_at(e->text, end));
          size_t part = lipi_map_find(maps[m], lipi_str_of(e->text.data, end));
          CHECK(part != LIPI_NO_ENTRY, "%s: missing prefix for entry %zu", data->name.data, i);
          if (part == LIPI_NO_ENTRY) break;
          lipi_kramas k = maps[m]->entries[part].krama;
          lipi_kind kind = k.len == 1 ? lipi_kind_of_krama(k.items[0]) : LIPI_KIND_NONE;
          bool is_vowel = kind == LIPI_SVARA || kind == LIPI_MATRA;
          if (has_vowel && !is_vowel && k.len > 0 && k.items[0] >= 0) {
            CHECK(!(e->krama.len == 1 && e->krama.items[0] > 0), "%s: entry %zu", data->name.data,
                  i);
          }
          has_vowel |= is_vowel;
        }
      }
    }
  }
}

static void test_data_alphabetic(void) {
  const uint32_t letters[] = {'a',    'Z',    0xE9,   0x0101,  0x1E43,  0x0915, 0x093E,
                              0x0C95, 0x5B57, 0xAC00, 0x1100F, 0x11013, 0x20000};
  const uint32_t others[] = {'1',    '-',    ' ',    '@',    '[',     0xD7,
                             0x094D, 0x0966, 0x0964, 0x200D, 0x1F600, 0x10FFFF};
  for (size_t i = 0; i < sizeof(letters) / sizeof(letters[0]); i++)
    CHECK(lipi_is_alphabetic(letters[i]), "U+%04X should be alphabetic", (unsigned)letters[i]);
  for (size_t i = 0; i < sizeof(others) / sizeof(others[0]); i++)
    CHECK(!lipi_is_alphabetic(others[i]), "U+%04X should not be alphabetic", (unsigned)others[i]);
}

static void test_data_kramas_after_vyanjana(void) {
  for (size_t s = 0; s < LIPI_SCRIPTS; s++) {
    const lipi_script_data *data = script_at(s);
    const lipi_krama_u8 *kramas = get_kramas_u8(data);
    for (size_t i = 0; i < LIPI_AFTER_VYANJANA; i++) {
      if (i >= LIPI_KRAMAS && i < LIPI_FIRST_COPY) continue;
      const lipi_krama_u8 *after = &kramas[LIPI_AFTER_VYANJANA + i];
      const lipi_krama_u8 *written = &kramas[after->written];
      size_t jlen = after->has_joiner ? data->joiner.len : 0;
      CHECK(kramas[i].written == i && !kramas[i].has_joiner, "%s: krama %zu", data->name.data, i);
      CHECK(after->len == jlen + written->len, "%s: length %zu", data->name.data, i);
      bool is_usual = after->len <= LIPI_TEXT_UNITS && !written->ends_with_superscript;
      CHECK(after->usual_len == (is_usual ? after->len : LIPI_NOT_USUAL), "%s: usual %zu",
            data->name.data, i);
      if (after->len > LIPI_TEXT_UNITS) continue;
      CHECK(memcmp(after->text.units, data->joiner.data, jlen) == 0 &&
                memcmp(after->text.units + jlen, written->text.units, written->len) == 0,
            "%s: text %zu", data->name.data, i);
    }
  }
}

/* ---- Transliteration ---- */

static bool is_skipped(const trans_case *c, const char *output) {
  return strncmp(c->at, "auto", 4) == 0 && c->to == LIPI_SCRIPT_TAMIL_EXTENDED &&
         has_vedic_svara(output);
}

static void test_cases_transliteration(void) {
  size_t count;
  trans_case *cases = read_trans_cases(case_folder, &count);
  lipi_buffer out = {0}, back = {0};
  for (size_t i = 0; i < count; i++) {
    const trans_case *c = &cases[i];
    lipi_status status =
        lipi_transliterate(c->input, c->input_len, c->from, c->to, c->options, &out);
    CHECK(status == LIPI_OK, "%s: %s", c->at, lipi_status_message(status));
    if (status != LIPI_OK || is_skipped(c, out.data)) continue;
    CHECK_TEXT(out.data, c->output, "%s: %s -> %s: %s", c->at, lipi_script_name(c->from),
               lipi_script_name(c->to), c->input);
    if (!c->is_reversible) continue;
    lipi_transliterate(out.data, out.len, c->to, c->from, c->options, &back);
    CHECK_TEXT(back.data, c->input, "%s: back from %s: %s", c->at, lipi_script_name(c->to),
               out.data);
  }
  lipi_buffer_free(&out);
  lipi_buffer_free(&back);
  free(cases);
}

static void check_usual_loop(const char *text, size_t len, const lipi_script_data *from,
                             const lipi_script_data *to, uint8_t *out[2], size_t cap[2]) {
  size_t out_len[2];
  for (int opts = 0; opts < 3; opts++) {
    lipi_config_u8 cfg;
    if (!config_init_u8(&cfg, from, to, false)) exit(2);
    cfg.use_native_numerals = opts != 1;
    cfg.include_inherent_vowel = opts == 2;
    for (int i = 0; i < 2; i++) {
      cfg.has_no_usual_loop = i == 1;
      transliterate_u8(&cfg, (const uint8_t *)text, len, &out[i], &out_len[i], &cap[i]);
    }
    CHECK(out_len[0] == out_len[1] && memcmp(out[0], out[1], out_len[0]) == 0,
          "%s -> %s (%d) %s\n  loop %s\n  step %s", from->name.data, to->name.data, opts, text,
          (char *)out[0], (char *)out[1]);
  }
}

static void test_cases_usual_loop(void) {
  size_t count;
  trans_case *cases = read_trans_cases(case_folder, &count);
  uint8_t *out[2] = {NULL, NULL};
  size_t cap[2] = {0, 0};
  for (size_t i = 0; i < count; i++) {
    check_usual_loop(cases[i].input, cases[i].input_len,
                     script_at(lipi_script_index(cases[i].from)),
                     script_at(lipi_script_index(cases[i].to)), out, cap);
  }
  LIPI_FREE(out[0]);
  LIPI_FREE(out[1]);
  free(cases);
}

static void test_random_usual_loop(void) {
  static parts from_parts;
  char text[2048];
  uint8_t *out[2] = {NULL, NULL};
  size_t cap[2] = {0, 0};
  for (size_t f = 0; f < LIPI_SCRIPTS; f++) {
    parts_of_script(&from_parts, script_at(f));
    for (size_t t = 0; t < LIPI_SCRIPTS; t++) {
      for (int i = 0; t != f && i < 60; i++) {
        size_t len = random_text(text, &from_parts);
        check_usual_loop(text, len, script_at(f), script_at(t), out, cap);
      }
    }
  }
  LIPI_FREE(out[0]);
  LIPI_FREE(out[1]);
}

static void test_usual_loop_custom_joiner(void) {
  const lipi_script_data *from = script_at(lipi_script_index(LIPI_SCRIPT_NORMAL));
  const lipi_script_data *to = script_at(lipi_script_index(LIPI_SCRIPT_SINHALA));
  lipi_config_u8 cfg;
  if (!config_init_u8(&cfg, from, to, false)) exit(2);
  join_with_zwj_u8(&cfg);
  uint8_t *out = NULL;
  size_t len, cap = 0;
  transliterate_u8(&cfg, (const uint8_t *)"kt", 2, &out, &len, &cap);
  CHECK_TEXT((const char *)out, "ක්\u200Dත්\u200D", "joined with ZWJ");
  LIPI_FREE(out);
}

static void test_random_utf16(void) {
  static parts from_parts;
  char text[2048], utf8[4096], converted[16384];
  uint16_t units[2048];
  lipi_buffer expected = {0};
  lipi_buffer16 out = {0};
  for (size_t f = 0; f < LIPI_SCRIPTS; f++) {
    parts_of_script(&from_parts, script_at(f));
    for (size_t t = 0; t < LIPI_SCRIPTS; t++) {
      for (int i = 0; i < 60; i++) {
        lipi_str src = lipi_str_of(text, random_text(text, &from_parts));
        size_t len = encoded_len_u16(src);
        encode_u16(units, src);
        size_t at = random_below(len + 1), change = random_below(12);
        if (change == 0) {
          len = at;
        } else if (change <= 2) {
          memmove(&units[at + 1], &units[at], (len - at) * sizeof(units[0]));
          units[at] = change == 1 ? 0xD801 : 0xDC01;
          len++;
        }
        size_t utf8_len = utf16_to_utf8(units, len, utf8);
        uint32_t opts = random_below(2) == 0 ? 0 : (uint32_t)random_below(1 << LIPI_OPTIONS);
        lipi_script from = LIPI_NAMES[f].script, to = LIPI_NAMES[t].script;
        if (from == to) continue;
        CHECK(lipi_transliterate(utf8, utf8_len, from, to, opts, &expected) == LIPI_OK, "utf8");
        CHECK(lipi_transliterate_utf16(units, len, from, to, opts, &out) == LIPI_OK, "utf16");
        size_t conv_len = utf16_to_utf8(out.data, out.len, converted);
        CHECK(conv_len == expected.len && memcmp(converted, expected.data, expected.len) == 0,
              "%s -> %s (options %u) %s", LIPI_NAMES[f].name, LIPI_NAMES[t].name, (unsigned)opts,
              text);
      }
    }
  }
  lipi_buffer_free(&expected);
  lipi_buffer16_free(&out);
}

static void test_random_invalid_utf8(void) {
  static const char *const INVALID[] = {"\x80",
                                        "\xC0\x80",
                                        "\xC1\xBF",
                                        "\xE0\x80\x80",
                                        "\xE0\x9F\xBF",
                                        "\xED\xA0\x80",
                                        "\xED\xBF\xBF",
                                        "\xF0\x80\x80\x80",
                                        "\xF4\x90\x80\x80",
                                        "\xF5\x80\x80",
                                        "\xFF",
                                        "\xE0\xA4",
                                        "\xE0",
                                        "\xF0\x9F\x98",
                                        "\xE0\xA4\x24",
                                        "\xE0\x24\xA4",
                                        "\xE0\xE4\x95",
                                        "\xC3"};
  static parts from_parts;
  char text[2048];
  lipi_buffer out = {0};
  for (size_t f = 0; f < LIPI_SCRIPTS; f++) {
    parts_of_script(&from_parts, script_at(f));
    for (size_t t = 0; t < LIPI_SCRIPTS; t++) {
      for (size_t i = 0; i < 2 * sizeof(INVALID) / sizeof(INVALID[0]); i++) {
        size_t len = random_text(text, &from_parts);
        const char *bad = INVALID[i / 2];
        size_t added = strlen(bad), at = i % 2 == 0 ? len : random_below(len + 1);
        while (at < len && ((uint8_t)text[at] & 0xC0) == 0x80) at++;
        char *block = (char *)malloc(len + added);
        if (block == NULL) exit(2);
        memcpy(block, text, at);
        memcpy(block + at, bad, added);
        memcpy(block + at + added, text + at, len - at);
        uint32_t opts = i % 4 < 2 ? 0 : (uint32_t)random_below(1 << LIPI_OPTIONS);
        lipi_status status = lipi_transliterate(block, len + added, LIPI_NAMES[f].script,
                                                LIPI_NAMES[t].script, opts, &out);
        CHECK(status == LIPI_ERR_INVALID_UTF8 && out.len == 0, "%s -> %s: bad %zu at %zu of %s",
              LIPI_NAMES[f].name, LIPI_NAMES[t].name, i / 2, at, text);
        free(block);
      }
    }
  }
  lipi_buffer_free(&out);
}

/* ---- Typing ---- */

static void test_cases_typing(void) {
  size_t count;
  typing_case *cases = read_typing_cases(case_folder, &count);
  typed_text text = {NULL, 0, 0};
  lipi_buffer out = {0};
  for (size_t i = 0; i < count; i++) {
    const typing_case *c = &cases[i];
    type_all(&text, c->text, c->script, &c->options);
    CHECK_TEXT(text.data, c->output, "%s: %s in %s", c->at, c->text, lipi_script_name(c->script));
    if (!c->is_preserved) continue;
    lipi_transliterate(text.data, text.len, c->script, LIPI_SCRIPT_NORMAL,
                       LIPI_OPT_ALL_TO_NORMAL_PRESERVE_SPECIFIC_CHARS, &out);
    CHECK_TEXT(out.data, c->text, "%s: round-trip", c->at);
  }
  free(cases);

  trans_case *trans_cases = read_trans_cases(case_folder, &count);
  size_t emulated = 0;
  for (size_t i = 0; i < count; i++) {
    const trans_case *c = &trans_cases[i];
    if (c->from != LIPI_SCRIPT_NORMAL || strncmp(c->at, "auto", 4) != 0) continue;
    emulated++;
    type_all(&text, c->input, c->to, NULL);
    if (is_skipped(c, text.data)) continue;
    CHECK_TEXT(text.data, c->output, "%s: typing %s", c->at, c->input);
  }
  CHECK(emulated > 1000, "only %zu cases emulated", emulated);
  lipi_buffer_free(&out);
  free(text.data);
  free(trans_cases);
}

static void check_checkpoints(lipi_script script, const char *text, int options, size_t numerals_at,
                              size_t vowel_at, bool is_once) {
  lipi_typing *ctx[2];
  lipi_typing_options used = {LIPI_NEVER_CLEAR, (options & 1) == 0, (options & 2) != 0};
  for (int i = 0; i < 2; i++)
    if (lipi_typing_new(script, &used, &ctx[i]) != LIPI_OK) exit(2);
  size_t key = 0;
  for (const char *rest = text; *rest != '\0'; key++) {
    size_t n = key + 1;
    used.use_native_numerals ^=
        numerals_at > 0 && (is_once ? n == numerals_at : n % numerals_at == 0);
    used.include_inherent_vowel ^= vowel_at > 0 && (is_once ? n == vowel_at : n % vowel_at == 0);
    uint32_t c = next_char(&rest);
    lipi_typing_diff d[2];
    for (int i = 0; i < 2; i++) {
      lipi_typing_set_native_numerals(ctx[i], used.use_native_numerals);
      lipi_typing_set_inherent_vowel(ctx[i], used.include_inherent_vowel);
      if (i == 1) lipi_checkpoints_init(&ctx[i]->checkpoints);
      if (lipi_typing_key(ctx[i], c, &d[i]) != LIPI_OK) exit(2);
    }
    bool same = d[0].delete_count == d[1].delete_count &&
                d[0].delete_count_utf16 == d[1].delete_count_utf16 &&
                d[0].context_length == d[1].context_length && d[0].add_len == d[1].add_len &&
                memcmp(d[0].add_text, d[1].add_text, d[0].add_len) == 0 &&
                lipi_str_eq(lipi_str_of(ctx[0]->output.data, ctx[0]->output.len),
                            lipi_str_of(ctx[1]->output.data, ctx[1]->output.len));
    CHECK(same, "%s: key %zu of %s (%d)", lipi_script_name(script), key, text, options);
  }
  for (int i = 0; i < 2; i++) lipi_typing_free(ctx[i]);
}

static void test_typing_checkpoints(void) {
  static const char *const TEXTS[] = {
      "namaskAraH kAUM k.h kqq kc k0 x #x kai\xCC\x84 kh\xCC\xA3 shhaShTha",
      "kakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakaka",
      "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk",
      "namaskAraM shrIkRShNa 12345 rAmaH sItA rRRi rR lRi",
      "namaskAraH shaGkhaH k.A1 123 AUM jAUM logoM",
      "namaskAraH AUM logoM kRShNa shh chh aiI .L 123 sh^ ~N ~a",
      "saMskRRitamsaMskRRitamsaMskRRitamsaMskRRitamsaMskRRitamsaMskRRitamsaMskRRitam",
      "kSh ksh kS ks k s h kaa kAA ka.a k.a a.a .. ... aa ii uu RR LL",
      "ab abc kAUMx AUMa AU AUM kau kai k_ k' k'' k_' gu~ chchh chhh",
      "jJN GY dny j~n ~n ~N Ng nG .n .m .h .N M H 0123456789"};
  static const char *const CHANGED[] = {"kcakcak kca1k", "k.k.ak.N k1k2 kkk",
                                        "namaskAraH kAUM k.h kqq", "rAmaHsItA12kRShNa",
                                        "shh sh^ chh aiI .L 123"};
  for (size_t s = 0; s < LIPI_SCRIPTS; s++) {
    lipi_script script = LIPI_NAMES[s].script;
    for (size_t i = 0; i < sizeof(TEXTS) / sizeof(TEXTS[0]); i++) {
      for (int opts = 0; opts < 4; opts++) check_checkpoints(script, TEXTS[i], opts, 0, 0, false);
      check_checkpoints(script, TEXTS[i], 0, 7, 5, false);
    }
    for (size_t i = 0; i < sizeof(CHANGED) / sizeof(CHANGED[0]); i++) {
      for (size_t at = 1; at <= strlen(CHANGED[i]); at++) {
        for (int opts = 0; opts < 4; opts++) {
          check_checkpoints(script, CHANGED[i], opts, at, 0, true);
          check_checkpoints(script, CHANGED[i], opts, 0, at, true);
        }
      }
    }
  }
}

static void test_random_typing(void) {
  static parts keys;
  char text[2048];
  for (size_t s = 0; s < LIPI_SCRIPTS; s++) {
    const lipi_map *map = &lipi_get_typing_map(script_at(s))->map;
    keys.count = 0;
    for (size_t i = 0; i < map->count; i++) add_part(&keys, map->entries[i].text);
    add_other_parts(&keys);
    for (int opts = 0; opts < 4; opts++) {
      for (int i = 0; i < 200; i++) {
        random_text(text, &keys);
        check_checkpoints(LIPI_NAMES[s].script, text, opts, i % 4 == 0 ? 7 : 0, i % 4 == 0 ? 5 : 0,
                          false);
      }
    }
  }
}

static void test_cases_typing_checkpoints(void) {
  size_t count;
  typing_case *cases = read_typing_cases(case_folder, &count);
  for (size_t i = 0; i < count; i++)
    for (size_t s = 0; s < LIPI_SCRIPTS; s++)
      for (int opts = 0; opts < 4; opts++)
        check_checkpoints(LIPI_NAMES[s].script, cases[i].text, opts, 0, 0, false);
  free(cases);

  trans_case *trans_cases = read_trans_cases(case_folder, &count);
  for (size_t i = 0; i < count; i++) {
    if (trans_cases[i].from != LIPI_SCRIPT_NORMAL) continue;
    for (int opts = 0; opts < 4; opts++)
      check_checkpoints(trans_cases[i].to, trans_cases[i].input, opts, 0, 0, false);
    check_checkpoints(trans_cases[i].to, trans_cases[i].input, 0, 7, 5, false);
  }
  free(trans_cases);
}

static void test_random_typed_words(void) {
  static const char *const STARTS[] = {"", "a", "AUM", "E"};
  static const char *const VOWELS[] = {"",   "",  "a",  "A", "i",  "I",  "u",  "U",  "R",   "RR",
                                       "LR", "E", "ai", "O", "au", "aM", "aH", "AU", "AUM", "AUMM"};
  const lipi_script_data *normal = script_at(lipi_script_index(LIPI_SCRIPT_NORMAL));
  typed_text typed = {NULL, 0, 0};
  lipi_buffer expected = {0};
  for (size_t s = 0; s < LIPI_SCRIPTS; s++) {
    lipi_script script = LIPI_NAMES[s].script;
    for (int i = 0; i < 700; i++) {
      char text[256];
      size_t len = 0;
      for (int word = 0; word < 2; word++) {
        if (word > 0) text[len++] = ' ';
        const char *start = STARTS[random_below(4)];
        memcpy(text + len, start, strlen(start));
        len += strlen(start);
        for (size_t left = 1 + random_below(4); left > 0; left--) {
          lipi_str cons = normal->krama_texts[52 + random_below(49)];
          memcpy(text + len, cons.data, cons.len);
          len += cons.len;
          const char *vowel = VOWELS[random_below(20)];
          memcpy(text + len, vowel, strlen(vowel));
          len += strlen(vowel);
        }
      }
      text[len] = '\0';
      type_all(&typed, text, script, NULL);
      lipi_transliterate(text, len, LIPI_SCRIPT_NORMAL, script, 0, &expected);
      CHECK_TEXT(typed.data, expected.data, "typing %s in %s", text, lipi_script_name(script));
    }
  }
  free(typed.data);
  lipi_buffer_free(&expected);
}

static void test_typing_long_text(void) {
  enum { TIMES = 10000 };
  typed_text typed = {NULL, 0, 0};
  char *keys = (char *)malloc(2 * TIMES + 1), *expected = (char *)malloc(6 * TIMES + 1);
  if (keys == NULL || expected == NULL) exit(2);
  for (int i = 0; i < TIMES; i++) {
    memcpy(keys + 2 * i, "ka", 2);
    memcpy(expected + 3 * i, "\u0915", 3);
  }
  keys[2 * TIMES] = expected[3 * TIMES] = '\0';
  type_all(&typed, keys, LIPI_SCRIPT_DEVANAGARI, NULL);
  CHECK(strcmp(typed.data, expected) == 0, "ka ...");

  lipi_typing_options opts = lipi_typing_default_options();
  opts.include_inherent_vowel = true;
  memset(keys, 'k', TIMES);
  keys[TIMES] = '\0';
  for (int i = 0; i < TIMES; i++) memcpy(expected + 6 * i, "\u0915\u094D", 6);
  expected[6 * TIMES - 3] = '\0';
  type_all(&typed, keys, LIPI_SCRIPT_DEVANAGARI, &opts);
  CHECK(strcmp(typed.data, expected) == 0, "kkk ...");

  lipi_typing *typing;
  lipi_typing_diff diff;
  if (lipi_typing_new(LIPI_SCRIPT_DEVANAGARI, NULL, &typing) != LIPI_OK) exit(2);
  for (int i = 0; i < 1000; i++) {
    lipi_typing_key(typing, 'k', &diff);
    CHECK(typing->key_count <= 2 * LIPI_TRIM_LENGTH, "%zu keys kept", typing->key_count);
  }
  lipi_typing_free(typing);
  free(typed.data);
  free(keys);
  free(expected);
}

/* ---- Allocation failure recovery ---- */

static lipi_status use_everything(void) {
  static const char TEXT[] = "namaste saMskRRitam AUM kAUM 123 gaGgA jJNAna";
  const uint16_t text16[] = {'n', 'a', 'm', 'a', 's', 't', 'e', 0};
  lipi_buffer out = {0}, back = {0};
  lipi_buffer16 out16 = {0};
  lipi_chars chars = {NULL, 0, 0, NULL};
  lipi_typing *typing = NULL;
  lipi_typing_diff diff;
  const uint32_t all = (1u << LIPI_OPTIONS) - 1;
  lipi_status st = lipi_transliterate(TEXT, sizeof(TEXT) - 1, LIPI_SCRIPT_NORMAL,
                                      LIPI_SCRIPT_TAMIL_EXTENDED, 0, &out);
  if (st == LIPI_OK)
    st = lipi_transliterate(out.data, out.len, LIPI_SCRIPT_TAMIL_EXTENDED, LIPI_SCRIPT_NORMAL, all,
                            &back);
  if (st == LIPI_OK)
    st = lipi_transliterate(TEXT, sizeof(TEXT) - 1, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_SINHALA, all,
                            &back);
  if (st == LIPI_OK) st = lipi_transliterate(TEXT, 5, LIPI_SCRIPT_IAST, LIPI_SCRIPT_IAST, 0, &out);
  if (st == LIPI_OK)
    st = lipi_transliterate_utf16(text16, LIPI_NUL_TERMINATED, LIPI_SCRIPT_NORMAL,
                                  LIPI_SCRIPT_BRAHMI, 0, &out16);
  if (st == LIPI_OK) st = lipi_script_typing_chars(LIPI_SCRIPT_TAMIL, &chars);
  lipi_chars_free(&chars);
  if (st == LIPI_OK) st = lipi_script_chars(LIPI_SCRIPT_TAMIL, &chars);
  lipi_chars_free(&chars);
  if (st == LIPI_OK) st = lipi_script_input_texts(LIPI_SCRIPT_ITRANS, &chars);
  lipi_chars_free(&chars);
  if (st == LIPI_OK) st = lipi_typing_new(LIPI_SCRIPT_TELUGU, NULL, &typing);
  for (int i = 0; st == LIPI_OK && i < 70; i++)
    st = lipi_typing_key(typing, (uint32_t)"kai"[i % 3], &diff);
  lipi_typing_free(typing);
  lipi_buffer_free(&out);
  lipi_buffer_free(&back);
  lipi_buffer16_free(&out16);
  return st;
}

static void test_failures_of_each_allocation(void) {
  lipi_cleanup();
  allocation_count = 0;
  CHECK(use_everything() == LIPI_OK, "baseline succeeds");
  long count = allocation_count;
  CHECK(count > 50, "only %ld allocations", count);
  for (long i = 0; i < count; i++) {
    lipi_cleanup();
    allocations_left = i;
    lipi_status st = use_everything();
    CHECK(st == LIPI_ERR_NO_MEMORY || st == LIPI_OK, "alloc %ld: %d", i, (int)st);
    allocations_left = -1;
    CHECK(use_everything() == LIPI_OK, "recovery after alloc %ld", i);
  }
  lipi_cleanup();
}

int main(int argc, char **argv) {
  static const test TESTS[] = {{"data_limits", test_data_limits},
                               {"data_lookups", test_data_lookups},
                               {"data_retracted_matches", test_data_retracted_matches},
                               {"data_alphabetic", test_data_alphabetic},
                               {"data_kramas_after_vyanjana", test_data_kramas_after_vyanjana},
                               {"cases_transliteration", test_cases_transliteration},
                               {"cases_usual_loop", test_cases_usual_loop},
                               {"cases_typing", test_cases_typing},
                               {"cases_checkpoints", test_cases_typing_checkpoints},
                               {"random_usual_loop", test_random_usual_loop},
                               {"usual_loop_custom_joiner", test_usual_loop_custom_joiner},
                               {"random_utf16", test_random_utf16},
                               {"random_invalid_utf8", test_random_invalid_utf8},
                               {"random_typing", test_random_typing},
                               {"random_typed_words", test_random_typed_words},
                               {"typing_checkpoints", test_typing_checkpoints},
                               {"typing_long_text", test_typing_long_text},
                               {"failures", test_failures_of_each_allocation}};
  if (argc < 2) {
    fprintf(stderr, "usage: test_core <cases folder> [test name prefix]\n");
    return 2;
  }
  case_folder = argv[1];
  int result = run_tests(TESTS, sizeof(TESTS) / sizeof(TESTS[0]), argc > 2 ? argv[2] : NULL);
  lipi_cleanup();
  return result;
}
