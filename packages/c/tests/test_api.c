/* Public C API tests (links against the compiled library using only `lipilekhika.h`). */
#include <stdlib.h>

#include "check.h"
#include "lipilekhika.h"

static void test_api_scripts(void) {
  const struct {
    const char *name;
    lipi_script script;
  } NAMES[] = {{"Devanagari", LIPI_SCRIPT_DEVANAGARI},
               {"devanagari", LIPI_SCRIPT_DEVANAGARI},
               {"DEV", LIPI_SCRIPT_DEVANAGARI},
               {"Hindi", LIPI_SCRIPT_DEVANAGARI},
               {"english", LIPI_SCRIPT_NORMAL},
               {"ta-ext", LIPI_SCRIPT_TAMIL_EXTENDED},
               {"Punjabi", LIPI_SCRIPT_GURUMUKHI},
               {"hk", LIPI_SCRIPT_HARVARD_KYOTO},
               {"SLP1", LIPI_SCRIPT_SLP1},
               {"Assamese", LIPI_SCRIPT_ASSAMESE},
               {"", LIPI_SCRIPT_NONE},
               {"dev ", LIPI_SCRIPT_NONE},
               {"Klingon", LIPI_SCRIPT_NONE},
               {NULL, LIPI_SCRIPT_NONE}};
  for (size_t i = 0; i < sizeof(NAMES) / sizeof(NAMES[0]); i++)
    CHECK(lipi_script_from_name(NAMES[i].name) == NAMES[i].script, "script_from_name(%s)",
          NAMES[i].name != NULL ? NAMES[i].name : "NULL");

  size_t count, scripts = 0;
  const lipi_name *names = lipi_names(&count);
  for (size_t i = 0; i < count; i++) {
    CHECK(lipi_script_from_name(names[i].name) == names[i].script, "%s", names[i].name);
    if (names[i].kind != LIPI_NAME_SCRIPT) continue;
    scripts++;
    CHECK_TEXT(lipi_script_name(names[i].script), names[i].name, "script_name");
    CHECK(lipi_preload(names[i].script) == LIPI_OK, "preload");
  }
  CHECK(scripts == 24, "%zu scripts", scripts);

  const int INVALID[] = {0, 19, 26, 1000, -1};
  for (size_t i = 0; i < 5; i++) {
    lipi_script s = (lipi_script)INVALID[i];
    CHECK(lipi_script_name(s) == NULL && lipi_preload(s) == LIPI_ERR_INVALID_SCRIPT &&
              !lipi_script_is_brahmic(s),
          "invalid script %d", INVALID[i]);
  }
  CHECK(lipi_script_is_brahmic(LIPI_SCRIPT_TAMIL) && !lipi_script_is_brahmic(LIPI_SCRIPT_IAST),
        "is_brahmic");
  CHECK(lipi_script_deletes_schwa(LIPI_SCRIPT_GUJARATI) &&
            !lipi_script_deletes_schwa(LIPI_SCRIPT_TELUGU) &&
            !lipi_script_deletes_schwa(LIPI_SCRIPT_NORMAL),
        "deletes_schwa");
}

static void test_api_buffers(void) {
  lipi_buffer out = {0};
  lipi_status st = lipi_transliterate("namaste", LIPI_NUL_TERMINATED, LIPI_SCRIPT_NORMAL,
                                      LIPI_SCRIPT_DEVANAGARI, 0, &out);
  CHECK(st == LIPI_OK, "%s", lipi_status_message(st));
  CHECK_TEXT(out.data, "\u0928\u092E\u0938\u094D\u0924\u0947", "namaste");
  CHECK(out.len == strlen(out.data) && out.capacity > out.len, "buffer metadata");

  const char *prev_ptr = out.data;
  lipi_transliterate("abc", 2, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_NORMAL, 0, &out);
  CHECK_TEXT(out.data, "ab", "same-script copy");
  CHECK(out.data == prev_ptr, "buffer reused");

  lipi_transliterate("", 0, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  CHECK(out.len == 0 && out.data[0] == '\0', "empty input");
  lipi_transliterate(NULL, 0, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  CHECK(out.len == 0 && out.data[0] == '\0', "NULL with zero length");

  lipi_transliterate("ka", 2, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  st = lipi_transliterate("ka", 2, LIPI_SCRIPT_NORMAL, (lipi_script)99, 0, &out);
  CHECK(st == LIPI_ERR_INVALID_SCRIPT && out.len == 0 && out.data[0] == '\0', "bad script");
  st = lipi_transliterate("ka\xFF", 3, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  CHECK(st == LIPI_ERR_INVALID_UTF8 && out.len == 0 && out.data[0] == '\0', "bad UTF-8");
  st = lipi_transliterate("ka\xFF", 3, LIPI_SCRIPT_TAMIL, LIPI_SCRIPT_TAMIL, 0, &out);
  CHECK(st == LIPI_ERR_INVALID_UTF8 && out.len == 0, "bad UTF-8 same script");
  lipi_buffer_free(&out);
  CHECK(out.data == NULL && out.capacity == 0, "freed");
  lipi_buffer_free(&out); /* idempotent */

  const uint16_t text[] = {'k', 'a', 0xD800, 0};
  lipi_buffer16 out16 = {0};
  st = lipi_transliterate_utf16(text, LIPI_NUL_TERMINATED, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_BRAHMI,
                                0, &out16);
  CHECK(st == LIPI_OK && out16.len == 3 && out16.data[0] == 0xD804 && out16.data[1] == 0xDC13 &&
            out16.data[2] == 0xFFFD && out16.data[3] == 0,
        "UTF-16 with unpaired surrogate");
  lipi_buffer16_free(&out16);
}

static void test_api_options(void) {
  uint32_t opt = lipi_option_from_key("all_to_normal:replace_pancham_varga_varna_with_n");
  CHECK(opt == LIPI_OPT_ALL_TO_NORMAL_REPLACE_PANCHAM_VARGA_VARNA_WITH_N, "option_from_key");
  CHECK(lipi_option_from_key("no:such_option") == 0 && lipi_option_from_key(NULL) == 0, "unknown");
  CHECK_TEXT(lipi_option_key(opt), "all_to_normal:replace_pancham_varga_varna_with_n",
             "option_key");
  CHECK(lipi_option_key(0) == NULL && lipi_option_key(3) == NULL, "invalid option bit");

  lipi_buffer out = {0};
  lipi_transliterate("\u0930\u091E\u094D\u091C\u093F\u0924", LIPI_NUL_TERMINATED,
                     LIPI_SCRIPT_DEVANAGARI, LIPI_SCRIPT_NORMAL, opt, &out);
  CHECK_TEXT(out.data, "ranjita", "option applied");
  lipi_buffer_free(&out);

  uint32_t opts = lipi_options_for(LIPI_SCRIPT_DEVANAGARI, LIPI_SCRIPT_NORMAL);
  CHECK((opts & opt) != 0, "applicable option present");
  CHECK((opts & LIPI_OPT_ALL_TO_SINHALA_USE_CONJUNCT_ENABLING_HALANT) == 0, "unrelated absent");
  CHECK(lipi_options_for(LIPI_SCRIPT_TAMIL, LIPI_SCRIPT_TAMIL) == 0, "same script has no options");
}

static bool is_diff(const lipi_typing_diff *d, size_t del, const char *add, size_t ctx) {
  return d->delete_count == del && d->add_len == strlen(add) &&
         memcmp(d->add_text, add, d->add_len) == 0 && d->context_length == ctx;
}

static void test_api_typing(void) {
  lipi_typing *t;
  lipi_typing_diff diff;
  CHECK(lipi_typing_new((lipi_script)19, NULL, &t) == LIPI_ERR_INVALID_SCRIPT && t == NULL,
        "bad script");
  if (lipi_typing_new(LIPI_SCRIPT_DEVANAGARI, NULL, &t) != LIPI_OK) exit(2);

  lipi_typing_key(t, 'k', &diff);
  CHECK(is_diff(&diff, 0, "\u0915\u094D", 1), "k");
  lipi_typing_key(t, 'a', &diff);
  CHECK(is_diff(&diff, 1, "", 2), "ka: -%zu +%zu, %zu", diff.delete_count, diff.add_len,
        diff.context_length);

  lipi_typing_clear(t);
  lipi_typing_key(t, 'a', &diff);
  CHECK(is_diff(&diff, 0, "\u0905", 1), "a after clear");
  CHECK(lipi_typing_key(t, 0xD800, &diff) == LIPI_ERR_INVALID_UTF8 && is_diff(&diff, 0, "", 0),
        "surrogate rejected");
  CHECK(lipi_typing_key(t, 0x110000, &diff) == LIPI_ERR_INVALID_UTF8, "out-of-range rejected");
  lipi_typing_key(t, 'k', &diff);
  CHECK(is_diff(&diff, 0, "\u0915\u094D", 1), "usable after error");

  lipi_typing_set_inherent_vowel(t, true);
  lipi_typing_set_native_numerals(t, false);
  lipi_typing_options opts = lipi_typing_get_options(t);
  CHECK(opts.include_inherent_vowel && !opts.use_native_numerals && opts.auto_clear_ms == 4500,
        "get_options");
  lipi_typing_clear(t);
  lipi_typing_key(t, 'k', &diff);
  CHECK(is_diff(&diff, 0, "\u0915", 1), "k with inherent vowel");
  lipi_typing_key(t, '1', &diff);
  CHECK(is_diff(&diff, 0, "1", 0) || diff.add_text[diff.add_len - 1] == '1', "ASCII digit");
  lipi_typing_free(t);
  lipi_typing_free(NULL);

  /* Supplementary plane (Brahmi): 1 code point == 2 UTF-16 units. */
  if (lipi_typing_new(LIPI_SCRIPT_BRAHMI, NULL, &t) != LIPI_OK) exit(2);
  lipi_typing_key(t, 'k', &diff);
  lipi_typing_key(t, 'a', &diff);
  CHECK(diff.delete_count == 1 && diff.delete_count_utf16 == 2, "UTF-16 delete count");
  lipi_typing_free(t);

  /* auto_clear_ms == 0 clears context on any elapsed millisecond. */
  opts = lipi_typing_default_options();
  opts.auto_clear_ms = 0;
  if (lipi_typing_new(LIPI_SCRIPT_DEVANAGARI, &opts, &t) != LIPI_OK) exit(2);
  size_t tries = 0;
  do {
    lipi_typing_clear(t);
    lipi_typing_key(t, 'k', &diff);
    for (volatile int i = 0; i < 10000000; i++) {
    }
    lipi_typing_key(t, 'a', &diff);
  } while (!is_diff(&diff, 0, "\u0905", 1) && ++tries < 20);
  CHECK(tries < 20, "auto-clear triggered");
  lipi_typing_free(t);
}

static const lipi_char *find_char(const lipi_chars *chars, const char *text) {
  for (size_t i = 0; i < chars->count; i++)
    if (strcmp(chars->items[i].text, text) == 0) return &chars->items[i];
  return NULL;
}

static bool has_key(const lipi_char *item, const char *key) {
  for (size_t i = 0; item != NULL && i < item->key_count; i++)
    if (strcmp(item->keys[i], key) == 0) return true;
  return false;
}

static void test_api_chars(void) {
  lipi_chars chars;
  CHECK(lipi_script_chars(LIPI_SCRIPT_NONE, &chars) == LIPI_ERR_INVALID_SCRIPT && chars.count == 0,
        "bad script");
  if (lipi_script_chars(LIPI_SCRIPT_TELUGU, &chars) != LIPI_OK) exit(2);
  const lipi_char *ka = find_char(&chars, "\u0C15");
  CHECK(chars.count == chars.common_count && ka != NULL && ka->kind == LIPI_CHAR_VYANJANA,
        "Telugu chars");
  lipi_chars_free(&chars);
  lipi_chars_free(&chars);

  if (lipi_script_typing_chars(LIPI_SCRIPT_DEVANAGARI, &chars) != LIPI_OK) exit(2);
  CHECK(has_key(find_char(&chars, "\u092E"), "m"), "m -> \u092E");
  CHECK(has_key(find_char(&chars, "\u0915\u094D\u0937"), "x"), "x -> \u0915\u094D\u0937");
  CHECK(chars.common_count < chars.count, "Devanagari-specific chars");
  lipi_chars_free(&chars);

  if (lipi_script_input_texts(LIPI_SCRIPT_ITRANS, &chars) != LIPI_OK) exit(2);
  CHECK(find_char(&chars, "RRi") && find_char(&chars, "R^i") && find_char(&chars, "x"),
        "ITRANS input texts");
  lipi_chars_free(&chars);
}

static void test_api_cleanup(void) {
  lipi_buffer out = {0};
  for (int i = 0; i < 3; i++) {
    lipi_cleanup();
    lipi_transliterate("ka", 2, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
    CHECK_TEXT(out.data, "\u0B95", "usable after cleanup");
  }
  lipi_buffer_free(&out);
  lipi_cleanup();
}

int main(int argc, char **argv) {
  static const test TESTS[] = {
      {"api_scripts", test_api_scripts}, {"api_buffers", test_api_buffers},
      {"api_options", test_api_options}, {"api_typing", test_api_typing},
      {"api_chars", test_api_chars},     {"api_cleanup", test_api_cleanup}};
  return run_tests(TESTS, sizeof(TESTS) / sizeof(TESTS[0]), argc > 1 ? argv[1] : NULL);
}
