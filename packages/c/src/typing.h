/* Incremental key-by-key typing engine (`lipi_typing`). */
#ifndef LIPI_TYPING_H
#define LIPI_TYPING_H

#include "script_data.h"

#if defined(LIPI_NO_CLOCK)
static uint64_t lipi_now_ms(void) { return 0; }
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
static uint64_t lipi_now_ms(void) {
  LARGE_INTEGER count, freq;
  QueryPerformanceCounter(&count);
  QueryPerformanceFrequency(&freq);
  return (uint64_t)(count.QuadPart / freq.QuadPart) * 1000 +
         (uint64_t)(count.QuadPart % freq.QuadPart) * 1000 / (uint64_t)freq.QuadPart;
}
#else
#include <time.h>
static uint64_t lipi_now_ms(void) {
  struct timespec now;
#if defined(CLOCK_MONOTONIC)
  clock_gettime(CLOCK_MONOTONIC, &now);
#else
  timespec_get(&now, TIME_UTC);
#endif
  return (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000;
}
#endif

/* Context trimming thresholds (shared across all language packages). */
#define LIPI_TRIM_LENGTH 64
#define LIPI_KEEP_LENGTH 32
#define LIPI_TRIM_TRIES 4

static bool lipi_buffer_append(lipi_buffer *buf, const char *data, size_t len) {
  if (buf->len + len > buf->capacity) {
    char *grown = (char *)lipi_grow(buf->data, &buf->capacity, buf->len + len, 1);
    if (grown == NULL) return false;
    buf->data = grown;
  }
  if (len > 0) memcpy(buf->data + buf->len, data, len);
  buf->len += len;
  return true;
}

struct lipi_typing {
  lipi_config_u8 config;
  uint64_t auto_clear_ms;
  uint64_t last_time;
  bool has_last_time;
  lipi_buffer input;
  lipi_buffer output;
  bool starts_in_word; /* preceding committed/cleared key was a word char (for word-medial ॐ) */
  size_t context_length;
  size_t key_count;
  size_t next_trim;
  lipi_checkpoints checkpoints;
  lipi_buffer last_output; /* scratch output for the latest key from its checkpoint */
};

static void lipi_checkpoints_init(lipi_checkpoints *cp) {
  memset(cp, 0, sizeof(*cp));
  cp->last_entry = LIPI_NO_ENTRY;
}

static void lipi_typing_reset(lipi_typing *t) {
  t->has_last_time = false;
  t->input.len = 0;
  t->output.len = 0;
  t->starts_in_word = false;
  t->context_length = 0;
  t->key_count = 0;
  t->next_trim = LIPI_TRIM_LENGTH;
  lipi_checkpoints_init(&t->checkpoints);
}

static bool lipi_ends_in_word(const lipi_typing *t, lipi_str input) {
  return input.len > 0 && lipi_is_om_only_at_word_start(t->config.from, t->config.to) &&
         lipi_is_in_word(lipi_utf8_last(input.data, input.len));
}

static void lipi_type_alone(lipi_run_u8 *run, const lipi_config_u8 *cfg, lipi_str input,
                            bool starts_in_word) {
  lipi_checkpoints cp;
  lipi_checkpoints_init(&cp);
  run_init_u8(run, cfg, (const uint8_t *)input.data, input.len);
  run->starts_in_word = starts_in_word;
  lipi_type_text(run, &cp);
}

static bool lipi_try_commit(lipi_typing *t, size_t split, size_t kept_keys) {
  lipi_str head = lipi_str_of(t->input.data, split);
  lipi_str tail = lipi_str_of(t->input.data + split, t->input.len - split);
  bool tail_in_word = lipi_ends_in_word(t, head);
  lipi_run_u8 tail_run, head_run;
  lipi_type_alone(&tail_run, &t->config, tail, tail_in_word);
  lipi_str out = lipi_str_of(t->output.data, t->output.len);
  size_t tail_len = tail_run.out_len;
  bool ok = tail_run.status == LIPI_OK && tail_len > 0 && tail_len <= out.len &&
            lipi_prev_count(tail_run.prev) == t->context_length &&
            memcmp(out.data + out.len - tail_len, tail_run.out, tail_len) == 0;
  if (ok) {
    /* Inherent-vowel applies only to the final vyanjana of the full input, never the head. */
    lipi_config_u8 head_cfg = t->config;
    head_cfg.include_inherent_vowel = false;
    lipi_type_alone(&head_run, &head_cfg, head, t->starts_in_word);
    ok = head_run.status == LIPI_OK &&
         lipi_str_eq(lipi_str_of((const char *)head_run.out, head_run.out_len),
                     lipi_str_of(out.data, out.len - tail_len));
    LIPI_FREE(head_run.out);
  }
  if (ok) {
    memmove(t->input.data, tail.data, tail.len);
    t->input.len = tail.len;
    memcpy(t->output.data, tail_run.out, tail_len);
    t->output.len = tail_len;
    t->key_count = kept_keys;
    t->starts_in_word = tail_in_word;
    t->next_trim = LIPI_TRIM_LENGTH;
    lipi_checkpoints_init(&t->checkpoints);
  }
  LIPI_FREE(tail_run.out);
  return ok;
}

/** Commits the settled prefix of a long context so per-key latency stays bounded. */
LIPI_COLD void lipi_commit_start(lipi_typing *t) {
  lipi_str head = lipi_str_of(t->input.data, t->input.len);
  for (int i = 1; i < LIPI_KEEP_LENGTH && head.len > 0; i++) head = lipi_without_last(head);
  for (size_t tries = 0; tries < LIPI_TRIM_TRIES && head.len > 0; tries++) {
    head = lipi_without_last(head);
    if (head.len == 0) break;
    if (lipi_try_commit(t, head.len, LIPI_KEEP_LENGTH + tries)) return;
  }
  t->next_trim = t->key_count + LIPI_KEEP_LENGTH;
}

static lipi_str lipi_key_text(const lipi_script_data *to, uint32_t key, char *utf8) {
  if (key == 'x' && to->script == LIPI_SCRIPT_NORMAL) return lipi_str_of("kSh", 3);
  if (to->script == LIPI_SCRIPT_TAMIL_EXTENDED) {
    if (key == '_') return lipi_str_of("\342\206\223", 3);  /* ↓ */
    if (key == '\'') return lipi_str_of("\342\206\221", 3); /* ↑ */
  }
  return lipi_str_of(utf8, lipi_utf8_put(utf8, key));
}

static size_t lipi_common_len(const char *a, const char *b, size_t len) {
  size_t i = 0;
  for (; i + 8 <= len; i += 8) {
    uint64_t x, y;
    memcpy(&x, a + i, 8);
    memcpy(&y, b + i, 8);
    if (x != y) break;
  }
  while (i < len && a[i] == b[i]) i++;
  return i;
}

static lipi_status lipi_type_key(lipi_typing *t, uint32_t key, lipi_typing_diff *diff) {
  if (t->auto_clear_ms != LIPI_NEVER_CLEAR) {
    uint64_t now = lipi_now_ms();
    if (t->has_last_time && now - t->last_time > t->auto_clear_ms) lipi_typing_reset(t);
    t->last_time = now;
  }
  if (key > 0x10FFFF || (key >= 0xD800 && key < 0xE000)) return LIPI_ERR_INVALID_UTF8;
  char utf8[4];
  lipi_str text = lipi_key_text(t->config.to, key, utf8);
  if (!lipi_buffer_append(&t->input, text.data, text.len)) return LIPI_ERR_NO_MEMORY;
  t->key_count++;

  lipi_run_u8 run;
  run_init_u8(&run, &t->config, (const uint8_t *)t->input.data, t->input.len);
  run.starts_in_word = t->starts_in_word;
  run.out = (uint8_t *)t->last_output.data;
  run.out_capacity = t->last_output.capacity;
  size_t settled = lipi_type_text(&run, &t->checkpoints);
  t->last_output.data = (char *)run.out;
  t->last_output.len = run.out_len;
  t->last_output.capacity = run.out_capacity;
  if (run.status != LIPI_OK) return run.status;

  const char *before = t->output.data != NULL ? t->output.data + settled : NULL;
  const char *output = t->last_output.data;
  size_t before_len = t->output.len - settled, output_len = t->last_output.len;
  size_t min_len = before_len < output_len ? before_len : output_len;
  size_t common = min_len == 0 ? 0 : lipi_common_len(before, output, min_len);
  /* Step back to a UTF-8 code point boundary. */
  while (common > 0 && common < before_len && ((uint8_t)before[common] & 0xC0) == 0x80) common--;
  for (size_t i = common; i < before_len; i++) {
    uint8_t b = (uint8_t)before[i];
    diff->delete_count += (b & 0xC0) != 0x80;
    diff->delete_count_utf16 += ((b & 0xC0) != 0x80) + (size_t)(b >= 0xF0);
  }
  if (output_len > common) diff->add_text = output + common;
  diff->add_len = output_len - common;

  size_t ctx_len = lipi_prev_count(run.prev);
  diff->context_length = ctx_len;
  if (ctx_len > 0) {
    t->output.len = settled + common;
    if (!lipi_buffer_append(&t->output, diff->add_text, diff->add_len)) return LIPI_ERR_NO_MEMORY;
    t->context_length = ctx_len;
    if (t->key_count >= t->next_trim) lipi_commit_start(t);
  } else {
    bool in_word = lipi_ends_in_word(t, lipi_str_of(t->input.data, t->input.len));
    lipi_typing_reset(t);
    t->starts_in_word = in_word;
  }
  t->has_last_time = true;
  return LIPI_OK;
}

#endif
