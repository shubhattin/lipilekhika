/* Typing key by key: the context keeps what was typed since the last word boundary, and each key gives
 * what it changes in the text. */
#ifndef LIPI_TYPING_H
#define LIPI_TYPING_H

#include "script_data.h"

/* The time between two keys. Without a clock (`LIPI_NO_CLOCK`) the context is never cleared by it. */
#if defined(LIPI_NO_CLOCK)
static uint64_t lipi_now_ms(void) { return 0; }
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
static uint64_t lipi_now_ms(void) {
  LARGE_INTEGER count, frequency;
  QueryPerformanceCounter(&count);
  QueryPerformanceFrequency(&frequency);
  return (uint64_t)(count.QuadPart / frequency.QuadPart) * 1000 +
         (uint64_t)(count.QuadPart % frequency.QuadPart) * 1000 / (uint64_t)frequency.QuadPart;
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

/*
 * A key transliterates the input from the last token on (see `lipi_checkpoints`), an option change all
 * of it. The context is cleared at a space or punctuation, but a long run of letters would keep growing.
 * Once the input is `LIPI_TRIM_LENGTH` keys long, its start is committed, keeping about the last
 * `LIPI_KEEP_LENGTH` (`lipi_commit_start`). Every language's package commits at the same keys.
 */
#define LIPI_TRIM_LENGTH 64
#define LIPI_KEEP_LENGTH 32
/** Number of split points tried for one commit */
#define LIPI_TRIM_TRIES 4

/** A growing UTF-8 text */
typedef struct lipi_text {
  char *data;
  size_t len;
  size_t capacity;
} lipi_text;

static bool lipi_text_append(lipi_text *text, const char *data, size_t len) {
  void *items = text->data;
  if (!lipi_grow(&items, &text->capacity, text->len + len, 1)) return false;
  text->data = (char *)items;
  if (len > 0) memcpy(text->data + text->len, data, len);
  text->len += len;
  return true;
}

struct lipi_typing {
  lipi_config_u8 config;
  uint64_t auto_clear_ms;
  uint64_t last_time;
  bool has_last_time;
  /** What was typed in this context, and what is written for it */
  lipi_text input;
  lipi_text output;
  /** The key before `input` is a letter of the same word: its context was cleared as no key changes it
   * any more, or committed. (Between two romanizations ॐ is read only at the start of a word.) */
  bool starts_in_word;
  /** What was returned for the last key */
  size_t context_length;
  /** The length of `input` in keys */
  size_t key_count;
  /** The `key_count` at which the start of the context is committed next */
  size_t next_trim;
  lipi_checkpoints checkpoints;
  /** The output of the last key from its checkpoint on */
  lipi_text last_output;
};

static void lipi_checkpoints_init(lipi_checkpoints *checkpoints) {
  memset(checkpoints, 0, sizeof(*checkpoints));
  checkpoints->last_entry = LIPI_NO_ENTRY;
}

static void lipi_typing_reset(lipi_typing *typing) {
  typing->has_last_time = false;
  typing->input.len = 0;
  typing->output.len = 0;
  typing->starts_in_word = false;
  typing->context_length = 0;
  typing->key_count = 0;
  typing->next_trim = LIPI_TRIM_LENGTH;
  lipi_checkpoints_init(&typing->checkpoints);
}

/** Whether what is typed after `input` goes on in a word (false if ॐ is read anywhere) */
static bool lipi_ends_in_word(const lipi_typing *typing, lipi_str input) {
  return input.len > 0 && lipi_is_om_only_at_word_start(typing->config.from, typing->config.to) &&
         lipi_is_in_word(lipi_utf8_last(input.data, input.len));
}

/** Transliterates all of `input` on its own. Free `out` of the run. */
static void lipi_type_alone(lipi_run_u8 *run, const lipi_config_u8 *config, lipi_str input,
                            bool starts_in_word) {
  lipi_checkpoints checkpoints;
  lipi_checkpoints_init(&checkpoints);
  run_init_u8(run, config, (const uint8_t *)input.data, input.len);
  run->starts_in_word = starts_in_word;
  lipi_type_text(run, &checkpoints);
}

/** Commits the start of the context up to `split` if that does not change anything, see
 * `lipi_commit_start` */
static bool lipi_try_commit(lipi_typing *typing, size_t split, size_t kept_keys) {
  lipi_str head = lipi_str_of(typing->input.data, split);
  lipi_str tail = lipi_str_of(typing->input.data + split, typing->input.len - split);
  bool tail_in_word = lipi_ends_in_word(typing, head);
  lipi_run_u8 tail_run, head_run;
  lipi_type_alone(&tail_run, &typing->config, tail, tail_in_word);
  lipi_str output = lipi_str_of(typing->output.data, typing->output.len);
  size_t tail_len = tail_run.out_len;
  bool is_same = tail_run.status == LIPI_OK && tail_len > 0 && tail_len <= output.len &&
                 lipi_prev_count(tail_run.prev) == typing->context_length &&
                 memcmp(output.data + output.len - tail_len, tail_run.out, tail_len) == 0;
  if (is_same) {
    /* The inherent vowel option is only for the last vyanjana of the text, not for the one of the head
     * (`kkk` is क्क्क, its head `kk` on its own would be क्क) */
    lipi_config_u8 head_config = typing->config;
    head_config.include_inherent_vowel = false;
    lipi_type_alone(&head_run, &head_config, head, typing->starts_in_word);
    is_same = head_run.status == LIPI_OK &&
              lipi_str_eq(lipi_str_of((const char *)head_run.out, head_run.out_len),
                          lipi_str_of(output.data, output.len - tail_len));
    LIPI_FREE(head_run.out);
  }
  if (is_same) {
    memmove(typing->input.data, tail.data, tail.len);
    typing->input.len = tail.len;
    memcpy(typing->output.data, tail_run.out, tail_len);
    typing->output.len = tail_len;
    typing->key_count = kept_keys;
    typing->starts_in_word = tail_in_word;
    typing->next_trim = LIPI_TRIM_LENGTH;
    /* the input and output were cut: start over (once) from the tail */
    lipi_checkpoints_init(&typing->checkpoints);
  }
  LIPI_FREE(tail_run.out);
  return is_same;
}

/**
 * Commits the start of a long context, so that a long run of letters does not make each key slower.
 * The input is split into a head and about the last `LIPI_KEEP_LENGTH` keys of it, the split is only
 * used when it does not change anything: the head and the tail transliterated on their own give the
 * current output, and the tail keeps the whole context. The head's output is then final, the context
 * continues with the tail.
 */
LIPI_COLD void lipi_commit_start(lipi_typing *typing) {
  lipi_str head = lipi_str_of(typing->input.data, typing->input.len);
  for (int i = 1; i < LIPI_KEEP_LENGTH && head.len > 0; i++) head = lipi_without_last(head);
  for (size_t tries = 0; tries < LIPI_TRIM_TRIES && head.len > 0; tries++) {
    head = lipi_without_last(head);
    if (head.len == 0) break;
    if (lipi_try_commit(typing, head.len, LIPI_KEEP_LENGTH + tries)) return;
  }
  /* no split point found, try again after some more keys */
  typing->next_trim = typing->key_count + LIPI_KEEP_LENGTH;
}

/**
 * What a key is typed as: the keys of the Vedic svaras in Tamil-Extended.
 *
 * `x` -> `kSh` (क्ष) is a key in the typing data of each script, so that its `k` does not join the key
 * before it. Normal has no typing data.
 */
static lipi_str lipi_key_text(const lipi_script_data *to, uint32_t key, char *utf8) {
  if (key == 'x' && to->script == LIPI_SCRIPT_NORMAL) return lipi_str_of("kSh", 3);
  if (to->script == LIPI_SCRIPT_TAMIL_EXTENDED) {
    if (key == '_') return lipi_str_of("\342\206\223", 3);  /* ↓ */
    if (key == '\'') return lipi_str_of("\342\206\221", 3); /* ↑ */
  }
  return lipi_str_of(utf8, lipi_utf8_put(utf8, key));
}

/** Length of the common start of two texts, compared 8 bytes at a time */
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

static lipi_status lipi_type_key(lipi_typing *typing, uint32_t key, lipi_typing_diff *diff) {
  if (typing->auto_clear_ms != LIPI_NEVER_CLEAR) {
    uint64_t now = lipi_now_ms();
    if (typing->has_last_time && now - typing->last_time > typing->auto_clear_ms) {
      lipi_typing_reset(typing);
    }
    typing->last_time = now;
  }
  if (key > 0x10FFFF || (key >= 0xD800 && key < 0xE000)) return LIPI_ERR_INVALID_UTF8;
  char utf8[4];
  lipi_str text = lipi_key_text(typing->config.to, key, utf8);
  if (!lipi_text_append(&typing->input, text.data, text.len)) return LIPI_ERR_NO_MEMORY;
  typing->key_count++;

  lipi_run_u8 run;
  run_init_u8(&run, &typing->config, (const uint8_t *)typing->input.data, typing->input.len);
  run.starts_in_word = typing->starts_in_word;
  run.out = (uint8_t *)typing->last_output.data;
  run.out_capacity = typing->last_output.capacity;
  size_t settled = lipi_type_text(&run, &typing->checkpoints);
  typing->last_output.data = (char *)run.out;
  typing->last_output.len = run.out_len;
  typing->last_output.capacity = run.out_capacity;
  if (run.status != LIPI_OK) return run.status;

  /* The output before `settled` is the same. Of the rest what changed is from a character on, two of
   * them can start with the same bytes. */
  const char *before = typing->output.data + settled, *output = typing->last_output.data;
  size_t before_len = typing->output.len - settled, output_len = typing->last_output.len;
  size_t common =
      before_len == 0 || output_len == 0
          ? 0
          : lipi_common_len(before, output, before_len < output_len ? before_len : output_len);
  while (common > 0 && common < before_len && ((uint8_t)before[common] & 0xC0) == 0x80) common--;
  for (size_t i = common; i < before_len; i++) {
    uint8_t byte = (uint8_t)before[i];
    diff->delete_count += (byte & 0xC0) != 0x80;
    diff->delete_count_utf16 += ((byte & 0xC0) != 0x80) + (size_t)(byte >= 0xF0);
  }
  if (output_len > common) diff->add_text = output + common;
  diff->add_len = output_len - common;

  size_t context_length = lipi_prev_count(run.prev);
  diff->context_length = context_length;
  if (context_length > 0) {
    typing->output.len = settled + common;
    if (!lipi_text_append(&typing->output, diff->add_text, diff->add_len))
      return LIPI_ERR_NO_MEMORY;
    typing->context_length = context_length;
    if (typing->key_count >= typing->next_trim) lipi_commit_start(typing);
  } else {
    bool starts_in_word =
        lipi_ends_in_word(typing, lipi_str_of(typing->input.data, typing->input.len));
    lipi_typing_reset(typing);
    typing->starts_in_word = starts_in_word;
  }
  typing->has_last_time = true;
  return LIPI_OK;
}

#endif
