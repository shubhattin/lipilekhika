/*
 * Single translation unit for the Lipi Lekhika C library (compile with `-Iinclude`).
 * All included internal headers define `static` symbols, so only the public API is exported.
 */
#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L /* clock_gettime under -std=c11 */
#endif

#include "lipilekhika.h"

#include "base.h"
#include "script_data.h"
#include "helpers.h"

#define LIPI_UTF16 0
#include "engine.h"
#undef LIPI_UTF16
#define LIPI_UTF16 1
#include "engine.h"
#undef LIPI_UTF16

#include "typing.h"
#include "chars.h"

const char *lipi_status_message(lipi_status status) {
  switch (status) {
    case LIPI_OK: return "no error";
    case LIPI_ERR_NO_MEMORY: return "out of memory";
    case LIPI_ERR_INVALID_UTF8: return "the text is not valid UTF-8";
    case LIPI_ERR_INVALID_SCRIPT: return "unknown script";
  }
  return "unknown error";
}

/* ---- Scripts ---- */

static bool lipi_ascii_ieq(const char *a, const char *b) {
  for (;; a++, b++) {
    char x = *a >= 'A' && *a <= 'Z' ? (char)(*a + 32) : *a;
    char y = *b >= 'A' && *b <= 'Z' ? (char)(*b + 32) : *b;
    if (x != y) return false;
    if (x == '\0') return true;
  }
}

#define LIPI_NAME_COUNT (sizeof(LIPI_NAMES) / sizeof(LIPI_NAMES[0]))

lipi_script lipi_script_from_name(const char *name) {
  if (name == NULL) return LIPI_SCRIPT_NONE;
  for (size_t i = 0; i < LIPI_NAME_COUNT; i++)
    if (lipi_ascii_ieq(LIPI_NAMES[i].name, name)) return LIPI_NAMES[i].script;
  return LIPI_SCRIPT_NONE;
}

const char *lipi_script_name(lipi_script script) {
  size_t idx = lipi_script_index(script);
  return idx < LIPI_SCRIPTS ? LIPI_NAMES[idx].name : NULL;
}

static char lipi_script_flags(lipi_script script) {
  size_t idx = lipi_script_index(script);
  return idx < LIPI_SCRIPTS ? LIPI_DATA[LIPI_FIRST_SCRIPT + idx].data[0] : '0';
}

bool lipi_script_deletes_schwa(lipi_script script) {
  char f = lipi_script_flags(script);
  return f == '2' || f == '4';
}

bool lipi_script_is_brahmic(lipi_script script) { return lipi_script_flags(script) != '0'; }

const lipi_name *lipi_names(size_t *count) {
  *count = LIPI_NAME_COUNT;
  return LIPI_NAMES;
}

static lipi_status lipi_find_script(lipi_script script, const lipi_script_data **data) {
  size_t idx = lipi_script_index(script);
  if (idx == LIPI_SCRIPTS) return LIPI_ERR_INVALID_SCRIPT;
  *data = lipi_get_script_data(idx);
  return *data != NULL ? LIPI_OK : LIPI_ERR_NO_MEMORY;
}

lipi_status lipi_preload(lipi_script script) {
  const lipi_script_data *data;
  return lipi_find_script(script, &data);
}

void lipi_cleanup(void) {
  for (size_t i = 0; i < LIPI_SCRIPTS; i++) {
    lipi_free_script_data((lipi_script_data *)lipi_all_script_data[i]);
    lipi_all_script_data[i] = NULL;
  }
  for (size_t i = 0; i <= LIPI_TYPING_MAPS; i++) {
    lipi_free_typing_map((lipi_typing_map *)lipi_all_typing_maps[i]);
    lipi_all_typing_maps[i] = NULL;
  }
  lipi_free_options((lipi_options *)lipi_all_options);
  lipi_all_options = NULL;
}

/* ---- Transliteration ---- */

void lipi_buffer_free(lipi_buffer *buffer) {
  LIPI_FREE(buffer->data);
  memset(buffer, 0, sizeof(*buffer));
}

void lipi_buffer16_free(lipi_buffer16 *buffer) {
  LIPI_FREE(buffer->data);
  memset(buffer, 0, sizeof(*buffer));
}

static lipi_status lipi_copy_units(const void *text, size_t len, size_t unit, void **data,
                                   size_t *out_len, size_t *capacity) {
  if (len == SIZE_MAX) return LIPI_ERR_NO_MEMORY;
  if (len + 1 > *capacity) {
    void *grown = lipi_grow(*data, capacity, len + 1, unit);
    if (grown == NULL) return LIPI_ERR_NO_MEMORY;
    *data = grown;
  }
  if (len > 0) memcpy(*data, text, len * unit);
  memset((char *)*data + len * unit, 0, unit);
  *out_len = len;
  return LIPI_OK;
}

lipi_status lipi_transliterate(const char *text, size_t len, lipi_script from, lipi_script to,
                               uint32_t options, lipi_buffer *out) {
  const lipi_script_data *from_data, *to_data;
  out->len = 0;
  if (out->data == NULL) out->capacity = 0;
  if (out->capacity > 0) out->data[0] = '\0';
  lipi_status status = lipi_find_script(from, &from_data);
  if (status == LIPI_OK) status = lipi_find_script(to, &to_data);
  if (status != LIPI_OK) return status;
  if (len == LIPI_NUL_TERMINATED) len = strlen(text);
  if (from == to) {
    if (!lipi_is_valid_utf8(text, len)) return LIPI_ERR_INVALID_UTF8;
    void *data = out->data;
    status = lipi_copy_units(text, len, 1, &data, &out->len, &out->capacity);
    out->data = (char *)data;
    return status;
  }
  lipi_config_u8 cfg;
  if (!config_init_u8(&cfg, from_data, to_data, false) ||
      (options != 0 && !config_options_u8(&cfg, options))) {
    return LIPI_ERR_NO_MEMORY;
  }
  uint8_t *data = (uint8_t *)out->data;
  status = transliterate_u8(&cfg, (const uint8_t *)text, len, &data, &out->len, &out->capacity);
  out->data = (char *)data;
  return status;
}

lipi_status lipi_transliterate_utf16(const uint16_t *text, size_t len, lipi_script from,
                                     lipi_script to, uint32_t options, lipi_buffer16 *out) {
  const lipi_script_data *from_data, *to_data;
  out->len = 0;
  if (out->data == NULL) out->capacity = 0;
  if (out->capacity > 0) out->data[0] = 0;
  lipi_status status = lipi_find_script(from, &from_data);
  if (status == LIPI_OK) status = lipi_find_script(to, &to_data);
  if (status != LIPI_OK) return status;
  if (len == LIPI_NUL_TERMINATED) {
    len = 0;
    while (text[len] != 0) len++;
  }
  if (from == to) {
    void *data = out->data;
    status = lipi_copy_units(text, len, sizeof(uint16_t), &data, &out->len, &out->capacity);
    out->data = (uint16_t *)data;
    return status;
  }
  lipi_config_u16 cfg;
  if (!config_init_u16(&cfg, from_data, to_data, false) ||
      (options != 0 && !config_options_u16(&cfg, options))) {
    return LIPI_ERR_NO_MEMORY;
  }
  return transliterate_u16(&cfg, text, len, &out->data, &out->len, &out->capacity);
}

uint32_t lipi_option_from_key(const char *key) {
  for (size_t i = 0; key != NULL && i < LIPI_OPTIONS; i++)
    if (strcmp(LIPI_OPTION_KEYS[i], key) == 0) return 1u << i;
  return 0;
}

const char *lipi_option_key(uint32_t option) {
  for (size_t i = 0; i < LIPI_OPTIONS; i++)
    if (option == 1u << i) return LIPI_OPTION_KEYS[i];
  return NULL;
}

uint32_t lipi_options_for(lipi_script from, lipi_script to) {
  const lipi_script_data *from_data, *to_data;
  if (from == to || lipi_find_script(from, &from_data) != LIPI_OK ||
      lipi_find_script(to, &to_data) != LIPI_OK) {
    return 0;
  }
  const lipi_options *options = lipi_get_options();
  uint32_t mask = 0;
  for (size_t i = 0; options != NULL && i < LIPI_OPTIONS; i++)
    if (lipi_option_is_for(&options->items[i], from_data, to_data)) mask |= 1u << i;
  return mask;
}

/* ---- Typing ---- */

lipi_typing_options lipi_typing_default_options(void) {
  lipi_typing_options opts = {4500, true, false};
  return opts;
}

lipi_status lipi_typing_new(lipi_script script, const lipi_typing_options *options,
                            lipi_typing **typing) {
  *typing = NULL;
  const lipi_script_data *from, *to;
  lipi_status status = lipi_find_script(script, &to);
  if (status == LIPI_OK) status = lipi_find_script(LIPI_SCRIPT_NORMAL, &from);
  if (status != LIPI_OK) return status;
  lipi_typing *t = (lipi_typing *)lipi_zalloc(sizeof(*t));
  if (t == NULL) return LIPI_ERR_NO_MEMORY;
  if (!config_init_u8(&t->config, from, to, true)) {
    LIPI_FREE(t);
    return LIPI_ERR_NO_MEMORY;
  }
  lipi_typing_options used = options != NULL ? *options : lipi_typing_default_options();
  t->auto_clear_ms = used.auto_clear_ms;
  t->config.use_native_numerals = used.use_native_numerals;
  t->config.include_inherent_vowel = used.include_inherent_vowel;
  lipi_typing_reset(t);
  *typing = t;
  return LIPI_OK;
}

void lipi_typing_free(lipi_typing *t) {
  if (t == NULL) return;
  lipi_buffer_free(&t->input);
  lipi_buffer_free(&t->output);
  lipi_buffer_free(&t->last_output);
  LIPI_FREE(t);
}

void lipi_typing_clear(lipi_typing *t) { lipi_typing_reset(t); }

lipi_status lipi_typing_key(lipi_typing *t, uint32_t key, lipi_typing_diff *diff) {
  memset(diff, 0, sizeof(*diff));
  diff->add_text = "";
  lipi_status status = lipi_type_key(t, key, diff);
  if (status != LIPI_OK) {
    lipi_typing_reset(t);
    memset(diff, 0, sizeof(*diff));
    diff->add_text = "";
  }
  return status;
}

void lipi_typing_set_native_numerals(lipi_typing *t, bool use_native_numerals) {
  if (t->config.use_native_numerals == use_native_numerals) return;
  t->config.use_native_numerals = use_native_numerals;
  lipi_checkpoints_init(&t->checkpoints);
}

void lipi_typing_set_inherent_vowel(lipi_typing *t, bool include_inherent_vowel) {
  if (t->config.include_inherent_vowel == include_inherent_vowel) return;
  t->config.include_inherent_vowel = include_inherent_vowel;
  lipi_checkpoints_init(&t->checkpoints);
}

lipi_typing_options lipi_typing_get_options(const lipi_typing *t) {
  lipi_typing_options opts = {t->auto_clear_ms, t->config.use_native_numerals,
                              t->config.include_inherent_vowel};
  return opts;
}

/* ---- Script character lists ---- */

static lipi_status lipi_finish_chars(lipi_arena *arena, lipi_chars *chars) {
  if (arena->failed) {
    lipi_arena_free(arena);
    memset(chars, 0, sizeof(*chars));
    return LIPI_ERR_NO_MEMORY;
  }
  chars->memory = arena->last;
  return LIPI_OK;
}

void lipi_chars_free(lipi_chars *chars) {
  lipi_arena arena = {(lipi_arena_chunk *)chars->memory, false};
  lipi_arena_free(&arena);
  memset(chars, 0, sizeof(*chars));
}

lipi_status lipi_script_chars(lipi_script script, lipi_chars *chars) {
  lipi_arena arena = {NULL, false};
  const lipi_script_data *data;
  memset(chars, 0, sizeof(*chars));
  lipi_status status = lipi_find_script(script, &data);
  if (status != LIPI_OK) return status;
  lipi_collect_chars(data, &arena, chars);
  return lipi_finish_chars(&arena, chars);
}

lipi_status lipi_script_typing_chars(lipi_script script, lipi_chars *chars) {
  lipi_arena arena = {NULL, false};
  const lipi_script_data *data, *normal;
  memset(chars, 0, sizeof(*chars));
  lipi_status status = lipi_find_script(script, &data);
  if (status == LIPI_OK) status = lipi_find_script(LIPI_SCRIPT_NORMAL, &normal);
  if (status != LIPI_OK) return status;
  const lipi_typing_map *tmap = lipi_get_typing_map(data);
  if (tmap == NULL) return LIPI_ERR_NO_MEMORY;
  lipi_collect_typing_chars(data, normal, tmap, &arena, chars);
  return lipi_finish_chars(&arena, chars);
}

lipi_status lipi_script_input_texts(lipi_script script, lipi_chars *chars) {
  lipi_arena arena = {NULL, false};
  const lipi_script_data *data;
  memset(chars, 0, sizeof(*chars));
  lipi_status status = lipi_find_script(script, &data);
  if (status != LIPI_OK) return status;
  lipi_collect_input_texts(data, &arena, chars);
  return lipi_finish_chars(&arena, chars);
}
