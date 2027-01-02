/*
 * Lipi Lekhika: transliteration for the Indian Brahmic scripts and their romanizations.
 * https://lipilekhika.in
 *
 *   lipi_buffer out = {0};
 *   if (lipi_transliterate("namaste", LIPI_NUL_TERMINATED, LIPI_SCRIPT_NORMAL,
 *                          LIPI_SCRIPT_DEVANAGARI, 0, &out) == LIPI_OK)
 *     puts(out.data);
 *   lipi_buffer_free(&out);
 *
 * Every function can be called from several threads at once, as long as they do not share a
 * `lipi_buffer` or `lipi_typing` (and with the exception of `lipi_cleanup`).
 */
#ifndef LIPILEKHIKA_H
#define LIPILEKHIKA_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "lipilekhika_ids.h"

#define LIPI_VERSION "0.1.0"

/* Define LIPI_SHARED when the library is built or used as a shared library */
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
  /** An allocation failed */
  LIPI_ERR_NO_MEMORY = 1,
  /** The text is not valid UTF-8 */
  LIPI_ERR_INVALID_UTF8 = 2,
  /** Not one of the scripts */
  LIPI_ERR_INVALID_SCRIPT = 3
} lipi_status;

/** What a status means, in English */
LIPI_API const char *lipi_status_message(lipi_status status);

/* ---- Scripts ---- */

/**
 * The script of a name, in any case: a script (`"Devanagari"`), a language (`"Hindi"`) or an alias
 * (`"dev"`). `LIPI_SCRIPT_NONE` if there is none.
 */
LIPI_API lipi_script lipi_script_from_name(const char *name);

/** The name of a script, `NULL` for an id that is not one */
LIPI_API const char *lipi_script_name(lipi_script script);

/**
 * Whether the inherent vowel at the end of a word is silent in the script. `false` too if it has no
 * inherent vowel (the romanizations).
 */
LIPI_API bool lipi_script_deletes_schwa(lipi_script script);

/** Whether the script is a Brahmic one, not a romanization */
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

/** Every name that `lipi_script_from_name` knows, the scripts first */
LIPI_API const lipi_name *lipi_names(size_t *count);

/**
 * Reads the data of a script now and not on its first use (which takes well under a millisecond).
 */
LIPI_API lipi_status lipi_preload(lipi_script script);

/**
 * Frees the data of every script, which is otherwise kept for the life of the program (a later call
 * reads it again). No other call may be running, and every `lipi_typing` has to be freed before.
 */
LIPI_API void lipi_cleanup(void);

/* ---- Transliteration ---- */

/** As a length: the text ends with a NUL */
#define LIPI_NUL_TERMINATED ((size_t)-1)

/**
 * A text owned by the caller. Start with `{0}`, give it to any number of calls (each one replaces
 * the text, the memory is used again) and free it with `lipi_buffer_free`.
 */
typedef struct lipi_buffer {
  /** Ends with a NUL that is not counted in `len`. `NULL` before the first call. */
  char *data;
  size_t len;
  size_t capacity;
} lipi_buffer;

/** A `lipi_buffer` of UTF-16 */
typedef struct lipi_buffer16 {
  uint16_t *data;
  size_t len;
  size_t capacity;
} lipi_buffer16;

LIPI_API void lipi_buffer_free(lipi_buffer *buffer);
LIPI_API void lipi_buffer16_free(lipi_buffer16 *buffer);

/**
 * Transliterates a UTF-8 text.
 *
 * - `len`: its bytes, or `LIPI_NUL_TERMINATED`
 * - `options`: `LIPI_OPT_...` flags, `0` for none
 * - `out`: gets the text. It must not be where `text` is. Empty after an error.
 */
LIPI_API lipi_status lipi_transliterate(const char *text, size_t len, lipi_script from,
                                        lipi_script to, uint32_t options, lipi_buffer *out);

/**
 * `lipi_transliterate` for languages and systems whose strings are UTF-16: nothing is converted to
 * UTF-8 and back. A surrogate without its other half is read as U+FFFD.
 */
LIPI_API lipi_status lipi_transliterate_utf16(const uint16_t *text, size_t len, lipi_script from,
                                              lipi_script to, uint32_t options, lipi_buffer16 *out);

/** The flag of an option from its key (`"all_to_normal:replace_avagraha_with_a"`), `0` if unknown */
LIPI_API uint32_t lipi_option_from_key(const char *key);

/** The key of one option flag, `NULL` if it is not one */
LIPI_API const char *lipi_option_key(uint32_t option);

/** The options that have a meaning for a pair of scripts */
LIPI_API uint32_t lipi_options_for(lipi_script from, lipi_script to);

/* ---- Typing ---- */

/** As `auto_clear_ms`: the context is only cleared by the keys and `lipi_typing_clear` */
#define LIPI_NEVER_CLEAR UINT64_MAX

typedef struct lipi_typing_options {
  /** A pause between two keys longer than this (in milliseconds) clears the context */
  uint64_t auto_clear_ms;
  /** Write `1` as `१` */
  bool use_native_numerals;
  /** Write `k` as `क` and not as `क्` */
  bool include_inherent_vowel;
} lipi_typing_options;

/** 4500 ms, native numerals, no inherent vowel */
LIPI_API lipi_typing_options lipi_typing_default_options(void);

/** The state of typing into a script, key by key */
typedef struct lipi_typing lipi_typing;

/** What a key changes in the text before the caret */
typedef struct lipi_typing_diff {
  /** How many characters (code points) to delete before the caret */
  size_t delete_count;
  /** The same in UTF-16 units */
  size_t delete_count_utf16;
  /** The UTF-8 text to insert then, not NUL-terminated. Valid until the next call. */
  const char *add_text;
  size_t add_len;
  /** `0`: nothing typed next changes what is written so far */
  size_t context_length;
} lipi_typing_diff;

/**
 * Starts typing into `script`.
 *
 * - `options`: `NULL` for the default ones
 * - `typing`: gets the context, free it with `lipi_typing_free`
 */
LIPI_API lipi_status lipi_typing_new(lipi_script script, const lipi_typing_options *options,
                                     lipi_typing **typing);
LIPI_API void lipi_typing_free(lipi_typing *typing);

/** Forgets what was typed, eg. when the caret was moved */
LIPI_API void lipi_typing_clear(lipi_typing *typing);

/**
 * Types one character (a code point). After an error the context is cleared and `diff` is empty.
 */
LIPI_API lipi_status lipi_typing_key(lipi_typing *typing, uint32_t key, lipi_typing_diff *diff);

/** Changes the option from the next key on */
LIPI_API void lipi_typing_set_native_numerals(lipi_typing *typing, bool use_native_numerals);
/** Changes the option from the next key on */
LIPI_API void lipi_typing_set_inherent_vowel(lipi_typing *typing, bool include_inherent_vowel);
/** The options as they are now */
LIPI_API lipi_typing_options lipi_typing_get_options(const lipi_typing *typing);

/* ---- The characters of a script, for typing helps and comparisons ---- */

typedef enum lipi_char_kind {
  LIPI_CHAR_ANYA = 1,
  LIPI_CHAR_VYANJANA = 2,
  LIPI_CHAR_MATRA = 3,
  LIPI_CHAR_SVARA = 4
} lipi_char_kind;

/** A character of a script */
typedef struct lipi_char {
  const char *text;
  lipi_char_kind kind;
  /** The keys it is typed with, `NULL` where a function does not give them */
  const char *const *keys;
  size_t key_count;
} lipi_char;

/** A list owned by the caller, every text in it is NUL-terminated. Free it with `lipi_chars_free`. */
typedef struct lipi_chars {
  lipi_char *items;
  size_t count;
  /** How many of them (the first ones) are in every script, the rest only in this one */
  size_t common_count;
  void *memory;
} lipi_chars;

LIPI_API void lipi_chars_free(lipi_chars *chars);

/**
 * Every character of a script. The same index is the same letter in every script, with an empty text
 * where a script does not have it.
 */
LIPI_API lipi_status lipi_script_chars(lipi_script script, lipi_chars *chars);

/** The characters of a script with the keys that type them */
LIPI_API lipi_status lipi_script_typing_chars(lipi_script script, lipi_chars *chars);

/**
 * Every text that is read when converting from a script, with the other spellings of a character
 * (`R^i` beside `RRi` in ITRANS). Their kind is always `LIPI_CHAR_ANYA`.
 */
LIPI_API lipi_status lipi_script_input_texts(lipi_script script, lipi_chars *chars);

#ifdef __cplusplus
}
#endif

#endif
