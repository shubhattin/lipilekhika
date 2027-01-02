/*
 * Lipi Lekhika: transliteration for Indian Brahmic scripts and their romanizations.
 * https://lipilekhika.in
 *
 *   lipi_buffer out = {0};
 *   if (lipi_transliterate("namaste", LIPI_NUL_TERMINATED, LIPI_SCRIPT_NORMAL,
 *                          LIPI_SCRIPT_DEVANAGARI, 0, &out) == LIPI_OK)
 *     puts(out.data);
 *   lipi_buffer_free(&out);
 *
 * Thread-safe across concurrent calls as long as each thread uses its own `lipi_buffer` and
 * `lipi_typing` instances (except `lipi_cleanup`, which requires exclusive access).
 */
#ifndef LIPILEKHIKA_H
#define LIPILEKHIKA_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "lipilekhika_ids.h"

#define LIPI_VERSION "0.1.0"

/* Define LIPI_SHARED when building or linking against a shared library. */
#if !defined(LIPI_SHARED)
#define LIPI_API
#elif defined(_WIN32)
#if defined(LIPI_BUILDING)
#define LIPI_API __declspec(dllexport)
#else
#define LIPI_API __declspec(dllimport)
#endif
#else
#define LIPI_API __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef enum lipi_status {
  LIPI_OK = 0,
  LIPI_ERR_NO_MEMORY = 1,
  LIPI_ERR_INVALID_UTF8 = 2,
  LIPI_ERR_INVALID_SCRIPT = 3
} lipi_status;

/** Human-readable English description of a status code. */
LIPI_API const char *lipi_status_message(lipi_status status);

/* ---- Scripts ---- */

/** Resolves a script name, language, or alias (case-insensitive); returns `LIPI_SCRIPT_NONE`. */
LIPI_API lipi_script lipi_script_from_name(const char *name);

/** Canonical script name, or `NULL` for an invalid script ID. */
LIPI_API const char *lipi_script_name(lipi_script script);

/** True if the script deletes final inherent schwas (false for romanizations). */
LIPI_API bool lipi_script_deletes_schwa(lipi_script script);

/** True for Brahmic scripts; false for romanizations or invalid IDs. */
LIPI_API bool lipi_script_is_brahmic(lipi_script script);

typedef enum lipi_name_kind {
  LIPI_NAME_SCRIPT = 0,
  LIPI_NAME_LANGUAGE = 1,
  LIPI_NAME_ALIAS = 2
} lipi_name_kind;

typedef struct lipi_name {
  const char *name;
  lipi_script script;
  lipi_name_kind kind;
} lipi_name;

/** All recognized names (scripts first, then languages, then aliases). */
LIPI_API const lipi_name *lipi_names(size_t *count);

/** Eagerly decodes and caches a script's data (otherwise loaded lazily on first use). */
LIPI_API lipi_status lipi_preload(lipi_script script);

/** Frees all cached script data. No other call may be active and all `lipi_typing` must be freed. */
LIPI_API void lipi_cleanup(void);

/* ---- Transliteration ---- */

/** Pass as `len` when `text` is NUL-terminated. */
#define LIPI_NUL_TERMINATED ((size_t)-1)

/** Reusable caller-owned UTF-8 buffer (zero-initialize, free with `lipi_buffer_free`). */
typedef struct lipi_buffer {
  char *data; /* NUL-terminated when non-NULL; terminator is not counted in `len` */
  size_t len;
  size_t capacity;
} lipi_buffer;

/** Reusable caller-owned UTF-16 buffer (zero-initialize, free with `lipi_buffer16_free`). */
typedef struct lipi_buffer16 {
  uint16_t *data;
  size_t len;
  size_t capacity;
} lipi_buffer16;

LIPI_API void lipi_buffer_free(lipi_buffer *buffer);
LIPI_API void lipi_buffer16_free(lipi_buffer16 *buffer);

/**
 * Transliterates UTF-8 text from `from` to `to`.
 * `options` is a bitmask of `LIPI_OPT_*` flags (`0` for defaults). `out` must not alias `text`,
 * and is cleared on error.
 */
LIPI_API lipi_status lipi_transliterate(const char *text, size_t len, lipi_script from,
                                        lipi_script to, uint32_t options, lipi_buffer *out);

/**
 * Native UTF-16 transliteration (avoids UTF-8 conversion). Unpaired surrogates become U+FFFD.
 */
LIPI_API lipi_status lipi_transliterate_utf16(const uint16_t *text, size_t len, lipi_script from,
                                              lipi_script to, uint32_t options, lipi_buffer16 *out);

/** Returns the `LIPI_OPT_*` bit for an option key, or `0` if unknown. */
LIPI_API uint32_t lipi_option_from_key(const char *key);

/** Returns the key string for a single `LIPI_OPT_*` bit, or `NULL` if invalid. */
LIPI_API const char *lipi_option_key(uint32_t option);

/** Bitmask of options applicable to the `(from, to)` script pair. */
LIPI_API uint32_t lipi_options_for(lipi_script from, lipi_script to);

/* ---- Typing ---- */

/** Pass as `auto_clear_ms` to disable timeout-based context clearing. */
#define LIPI_NEVER_CLEAR UINT64_MAX

typedef struct lipi_typing_options {
  uint64_t auto_clear_ms;      /* clear context after a pause longer than this (ms) */
  bool use_native_numerals;    /* e.g. `1` -> `१` */
  bool include_inherent_vowel; /* e.g. `k` -> `क` instead of `क्` */
} lipi_typing_options;

/** Default typing options: 4500 ms auto-clear, native numerals on, inherent vowel off. */
LIPI_API lipi_typing_options lipi_typing_default_options(void);

typedef struct lipi_typing lipi_typing;

/** Incremental edit to apply before the caret after one keystroke. */
typedef struct lipi_typing_diff {
  size_t delete_count;       /* Unicode code points to delete before the caret */
  size_t delete_count_utf16; /* UTF-16 code units to delete before the caret */
  const char *add_text;      /* UTF-8 bytes to insert (not NUL-terminated; valid until next call) */
  size_t add_len;
  size_t context_length; /* 0 when committed and unaffected by subsequent keys */
} lipi_typing_diff;

/** Creates a typing context for `script` (`options == NULL` uses defaults). */
LIPI_API lipi_status lipi_typing_new(lipi_script script, const lipi_typing_options *options,
                                     lipi_typing **typing);
LIPI_API void lipi_typing_free(lipi_typing *typing);

/** Clears accumulated typing state (e.g. after caret movement). */
LIPI_API void lipi_typing_clear(lipi_typing *typing);

/** Processes one Unicode code point. On error, resets the context and sets `diff` to empty. */
LIPI_API lipi_status lipi_typing_key(lipi_typing *typing, uint32_t key, lipi_typing_diff *diff);

LIPI_API void lipi_typing_set_native_numerals(lipi_typing *typing, bool use_native_numerals);
LIPI_API void lipi_typing_set_inherent_vowel(lipi_typing *typing, bool include_inherent_vowel);
LIPI_API lipi_typing_options lipi_typing_get_options(const lipi_typing *typing);

/* ---- Script character lists ---- */

typedef enum lipi_char_kind {
  LIPI_CHAR_ANYA = 1,
  LIPI_CHAR_VYANJANA = 2,
  LIPI_CHAR_MATRA = 3,
  LIPI_CHAR_SVARA = 4
} lipi_char_kind;

typedef struct lipi_char {
  const char *text;
  lipi_char_kind kind;
  const char *const *keys; /* typing sequences, or NULL if not provided */
  size_t key_count;
} lipi_char;

/** Caller-owned character list (all strings NUL-terminated; free with `lipi_chars_free`). */
typedef struct lipi_chars {
  lipi_char *items;
  size_t count;
  size_t
      common_count; /* leading entries shared across all scripts; remainder are script-specific */
  void *memory;
} lipi_chars;

LIPI_API void lipi_chars_free(lipi_chars *chars);

/** All krama characters of `script`, aligned by index across scripts (empty string if absent). */
LIPI_API lipi_status lipi_script_chars(lipi_script script, lipi_chars *chars);

/** Characters of `script` paired with their Normal typing key sequences. */
LIPI_API lipi_status lipi_script_typing_chars(lipi_script script, lipi_chars *chars);

/** All input sequences recognized when transliterating from `script` (`kind` is `LIPI_CHAR_ANYA`). */
LIPI_API lipi_status lipi_script_input_texts(lipi_script script, lipi_chars *chars);

#ifdef __cplusplus
}
#endif

#endif
