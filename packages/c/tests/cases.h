/* Shared TSV fixture loader and typing harness for tests and benchmarks. */
#ifndef LIPI_TEST_CASES_H
#define LIPI_TEST_CASES_H

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "lipilekhika.h"

typedef struct trans_case {
  const char *at;
  lipi_script from, to;
  uint32_t options;
  bool is_reversible;
  const char *input, *output;
  size_t input_len;
} trans_case;

typedef struct typing_case {
  const char *at;
  lipi_script script;
  lipi_typing_options options;
  bool is_preserved;
  const char *text, *output;
} typing_case;

/* Kept alive for process lifetime so case pointers remain valid without LeakSanitizer noise. */
static char *kept_files[32];
static size_t kept_count;

static inline char **read_fields(const char *folder, const char *name, size_t fields,
                                 size_t *lines) {
  char path[1024];
  snprintf(path, sizeof(path), "%s/%s", folder, name);
  FILE *file = fopen(path, "rb");
  if (file == NULL) {
    fprintf(stderr, "cannot read %s (run `bun scripts/gen_test_cases.ts`)\n", path);
    exit(2);
  }
  fseek(file, 0, SEEK_END);
  size_t size = (size_t)ftell(file);
  rewind(file);
  char *text = (char *)malloc(size + 1);
  if (text == NULL || fread(text, 1, size, file) != size) exit(2);
  text[size] = '\0';
  fclose(file);
  if (kept_count < 32) kept_files[kept_count++] = text;

  *lines = 0;
  for (size_t i = 0; i < size; i++) *lines += text[i] == '\n';
  char **all = (char **)calloc(*lines * fields, sizeof(char *));
  if (all == NULL) exit(2);
  char *from = text;
  for (size_t i = 0; i < *lines * fields; i++) {
    char *to = from;
    all[i] = from;
    while (*from != '\t' && *from != '\n') {
      char c = *from++;
      if (c == '\\') {
        c = *from++;
        c = c == 't' ? '\t' : c == 'n' ? '\n' : c == 'r' ? '\r' : c;
      }
      *to++ = c;
    }
    from++;
    *to = '\0';
  }
  return all;
}

static inline lipi_script script_of(const char *name) {
  lipi_script script = lipi_script_from_name(name);
  if (script == LIPI_SCRIPT_NONE) {
    fprintf(stderr, "unknown script %s\n", name);
    exit(2);
  }
  return script;
}

static inline trans_case *read_trans_cases(const char *folder, size_t *count) {
  char **fields = read_fields(folder, "transliteration.tsv", 7, count);
  trans_case *cases = (trans_case *)calloc(*count, sizeof(trans_case));
  for (size_t i = 0; cases != NULL && i < *count; i++) {
    char **f = fields + i * 7;
    cases[i].at = f[0];
    cases[i].from = script_of(f[1]);
    cases[i].to = script_of(f[2]);
    for (char *key = strtok(f[3], ","); key != NULL; key = strtok(NULL, ",")) {
      uint32_t opt = lipi_option_from_key(key);
      if (opt == 0) {
        fprintf(stderr, "unknown option %s\n", key);
        exit(2);
      }
      cases[i].options |= opt;
    }
    cases[i].is_reversible = f[4][0] == '1';
    cases[i].input = f[5];
    cases[i].input_len = strlen(f[5]);
    cases[i].output = f[6];
  }
  free(fields);
  return cases;
}

static inline typing_case *read_typing_cases(const char *folder, size_t *count) {
  char **fields = read_fields(folder, "typing.tsv", 7, count);
  typing_case *cases = (typing_case *)calloc(*count, sizeof(typing_case));
  for (size_t i = 0; cases != NULL && i < *count; i++) {
    char **f = fields + i * 7;
    cases[i].at = f[0];
    cases[i].script = script_of(f[1]);
    cases[i].options = lipi_typing_default_options();
    cases[i].options.auto_clear_ms = LIPI_NEVER_CLEAR;
    cases[i].options.use_native_numerals = f[2][0] == '1';
    cases[i].options.include_inherent_vowel = f[3][0] == '1';
    cases[i].is_preserved = f[4][0] == '1';
    cases[i].text = f[5];
    cases[i].output = f[6];
  }
  free(fields);
  return cases;
}

static inline uint32_t next_char(const char **text) {
  const unsigned char *s = (const unsigned char *)*text;
  if (s[0] < 0x80) {
    *text += s[0] != 0;
    return s[0];
  }
  int len = s[0] < 0xE0 ? 2 : s[0] < 0xF0 ? 3 : 4;
  uint32_t c = s[0] & (0x7Fu >> len);
  for (int i = 1; i < len; i++) c = c << 6 | (s[i] & 0x3F);
  *text += len;
  return c;
}

static inline size_t utf8_to_utf16(const char *src, uint16_t *dst) {
  size_t len = 0;
  for (const char *p = src; *p != '\0';) {
    uint32_t c = next_char(&p);
    if (c >= 0x10000) {
      dst[len++] = (uint16_t)(0xD7C0 + (c >> 10));
      c = 0xDC00 | (c & 0x3FF);
    }
    dst[len++] = (uint16_t)c;
  }
  return len;
}

typedef struct typed_text {
  char *data;
  size_t len, capacity;
} typed_text;

static inline void apply_diff(typed_text *text, const lipi_typing_diff *diff) {
  for (size_t i = 0; i < diff->delete_count; i++) {
    while (text->len > 0 && ((unsigned char)text->data[--text->len] & 0xC0) == 0x80) {
    }
  }
  if (text->len + diff->add_len + 1 > text->capacity) {
    text->capacity = (text->len + diff->add_len + 1) * 2;
    text->data = (char *)realloc(text->data, text->capacity);
    if (text->data == NULL) exit(2);
  }
  memcpy(text->data + text->len, diff->add_text, diff->add_len);
  text->len += diff->add_len;
  text->data[text->len] = '\0';
}

static inline void type_all(typed_text *text, const char *keys, lipi_script script,
                            const lipi_typing_options *options) {
  lipi_typing *typing;
  text->len = 0;
  if (lipi_typing_new(script, options, &typing) != LIPI_OK) exit(2);
  lipi_typing_diff diff = {0, 0, "", 0, 0};
  apply_diff(text, &diff);
  for (const char *key = keys; *key != '\0';) {
    if (lipi_typing_key(typing, next_char(&key), &diff) != LIPI_OK) exit(2);
    apply_diff(text, &diff);
  }
  lipi_typing_free(typing);
}

#endif
