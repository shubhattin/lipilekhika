/* The tests of the C API as a program uses it: only the header, and the library to link. */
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
    CHECK(lipi_script_from_name(NAMES[i].name) == NAMES[i].script, "the script of %s",
          NAMES[i].name != NULL ? NAMES[i].name : "NULL");

  size_t count, scripts = 0;
  const lipi_name *names = lipi_names(&count);
  for (size_t i = 0; i < count; i++) {
    CHECK(lipi_script_from_name(names[i].name) == names[i].script, "%s", names[i].name);
    if (names[i].kind != LIPI_NAME_SCRIPT) continue;
    scripts++;
    CHECK_TEXT(lipi_script_name(names[i].script), names[i].name, "the name of a script");
    CHECK(lipi_preload(names[i].script) == LIPI_OK, "preload");
  }
  CHECK(scripts == 24, "%zu scripts", scripts);
  const int NOT_SCRIPTS[] = {0, 19, 26, 1000, -1};
  for (size_t i = 0; i < 5; i++) {
    lipi_script script = (lipi_script)NOT_SCRIPTS[i];
    CHECK(lipi_script_name(script) == NULL, "%d is not a script", NOT_SCRIPTS[i]);
    CHECK(lipi_preload(script) == LIPI_ERR_INVALID_SCRIPT, "%d is not a script", NOT_SCRIPTS[i]);
    CHECK(!lipi_script_is_brahmic(script), "%d is not a script", NOT_SCRIPTS[i]);
  }
  CHECK(lipi_script_is_brahmic(LIPI_SCRIPT_TAMIL) && !lipi_script_is_brahmic(LIPI_SCRIPT_IAST),
        "brahmic scripts");
  CHECK(lipi_script_deletes_schwa(LIPI_SCRIPT_GUJARATI) &&
            !lipi_script_deletes_schwa(LIPI_SCRIPT_TELUGU) &&
            !lipi_script_deletes_schwa(LIPI_SCRIPT_NORMAL),
        "schwa deletion");
}

static void test_api_buffers(void) {
  lipi_buffer out = {0};
  lipi_status status = lipi_transliterate("namaste", LIPI_NUL_TERMINATED, LIPI_SCRIPT_NORMAL,
                                          LIPI_SCRIPT_DEVANAGARI, 0, &out);
  CHECK(status == LIPI_OK, "%s", lipi_status_message(status));
  CHECK_TEXT(out.data, "\u0928\u092E\u0938\u094D\u0924\u0947", "namaste");
  CHECK(out.len == strlen(out.data) && out.capacity > out.len, "the length");
  /* the same script: the text as it is */
  const char *data = out.data;
  lipi_transliterate("abc", 2, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_NORMAL, 0, &out);
  CHECK_TEXT(out.data, "ab", "the same script");
  CHECK(out.data == data, "the memory is used again");
  lipi_transliterate("", 0, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  CHECK(out.len == 0 && out.data[0] == '\0', "an empty text");
  lipi_transliterate(NULL, 0, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  CHECK(out.len == 0 && out.data[0] == '\0', "NULL and no length");
  /* after an error it is empty, and can be used again */
  lipi_transliterate("ka", 2, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  status = lipi_transliterate("ka", 2, LIPI_SCRIPT_NORMAL, (lipi_script)99, 0, &out);
  CHECK(status == LIPI_ERR_INVALID_SCRIPT && out.len == 0 && out.data[0] == '\0', "bad script");
  status = lipi_transliterate("ka\xFF", 3, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  CHECK(status == LIPI_ERR_INVALID_UTF8 && out.len == 0 && out.data[0] == '\0', "bad UTF-8");
  status = lipi_transliterate("ka\xFF", 3, LIPI_SCRIPT_TAMIL, LIPI_SCRIPT_TAMIL, 0, &out);
  CHECK(status == LIPI_ERR_INVALID_UTF8 && out.len == 0, "bad UTF-8, the same script");
  lipi_buffer_free(&out);
  CHECK(out.data == NULL && out.capacity == 0, "freed");
  lipi_buffer_free(&out);

  const uint16_t text[] = {'k', 'a', 0xD800, 0};
  lipi_buffer16 out16 = {0};
  status = lipi_transliterate_utf16(text, LIPI_NUL_TERMINATED, LIPI_SCRIPT_NORMAL,
                                    LIPI_SCRIPT_BRAHMI, 0, &out16);
  CHECK(status == LIPI_OK && out16.len == 3 && out16.data[0] == 0xD804 && out16.data[1] == 0xDC13 &&
            out16.data[2] == 0xFFFD && out16.data[3] == 0,
        "UTF-16");
  lipi_buffer16_free(&out16);
}

static void test_api_options(void) {
  uint32_t option = lipi_option_from_key("all_to_normal:replace_pancham_varga_varna_with_n");
  CHECK(option == LIPI_OPT_ALL_TO_NORMAL_REPLACE_PANCHAM_VARGA_VARNA_WITH_N, "the flag of a key");
  CHECK(lipi_option_from_key("no:such_option") == 0 && lipi_option_from_key(NULL) == 0, "no key");
  CHECK_TEXT(lipi_option_key(option), "all_to_normal:replace_pancham_varga_varna_with_n", "a key");
  CHECK(lipi_option_key(0) == NULL && lipi_option_key(3) == NULL, "not one flag");
  lipi_buffer out = {0};
  const char *text = "\u0930\u091E\u094D\u091C\u093F\u0924"; /* रञ्जित */
  lipi_transliterate(text, LIPI_NUL_TERMINATED, LIPI_SCRIPT_DEVANAGARI, LIPI_SCRIPT_NORMAL, option,
                     &out);
  CHECK_TEXT(out.data, "ranjita", "an option");
  lipi_buffer_free(&out);
  uint32_t options = lipi_options_for(LIPI_SCRIPT_DEVANAGARI, LIPI_SCRIPT_NORMAL);
  CHECK((options & option) != 0, "the options of a pair");
  CHECK((options & LIPI_OPT_ALL_TO_SINHALA_USE_CONJUNCT_ENABLING_HALANT) == 0, "of another pair");
  CHECK(lipi_options_for(LIPI_SCRIPT_TAMIL, LIPI_SCRIPT_TAMIL) == 0, "the same script");
}

static bool is_diff(const lipi_typing_diff *diff, size_t deleted, const char *added,
                    size_t context) {
  return diff->delete_count == deleted && diff->add_len == strlen(added) &&
         memcmp(diff->add_text, added, diff->add_len) == 0 && diff->context_length == context;
}

static void test_api_typing(void) {
  lipi_typing *typing;
  lipi_typing_diff diff;
  CHECK(
      lipi_typing_new((lipi_script)19, NULL, &typing) == LIPI_ERR_INVALID_SCRIPT && typing == NULL,
      "bad script");
  if (lipi_typing_new(LIPI_SCRIPT_DEVANAGARI, NULL, &typing) != LIPI_OK) exit(2);
  lipi_typing_key(typing, 'k', &diff);
  CHECK(is_diff(&diff, 0, "\u0915\u094D", 1), "k");
  lipi_typing_key(typing, 'a', &diff);
  CHECK(is_diff(&diff, 1, "", 2), "ka: -%zu +%zu, %zu", diff.delete_count, diff.add_len,
        diff.context_length);
  lipi_typing_clear(typing);
  lipi_typing_key(typing, 'a', &diff);
  CHECK(is_diff(&diff, 0, "\u0905", 1), "a after a clear");
  CHECK(lipi_typing_key(typing, 0xD800, &diff) == LIPI_ERR_INVALID_UTF8 && is_diff(&diff, 0, "", 0),
        "a surrogate");
  CHECK(lipi_typing_key(typing, 0x110000, &diff) == LIPI_ERR_INVALID_UTF8, "no code point");
  lipi_typing_key(typing, 'k', &diff);
  CHECK(is_diff(&diff, 0, "\u0915\u094D", 1), "after an error");
  lipi_typing_set_inherent_vowel(typing, true);
  lipi_typing_set_native_numerals(typing, false);
  lipi_typing_options options = lipi_typing_get_options(typing);
  CHECK(options.include_inherent_vowel && !options.use_native_numerals &&
            options.auto_clear_ms == 4500,
        "the options");
  lipi_typing_clear(typing);
  lipi_typing_key(typing, 'k', &diff);
  CHECK(is_diff(&diff, 0, "\u0915", 1), "k with the inherent vowel");
  lipi_typing_key(typing, '1', &diff);
  CHECK(is_diff(&diff, 0, "1", 0) || diff.add_text[diff.add_len - 1] == '1', "an ASCII digit");
  lipi_typing_free(typing);
  lipi_typing_free(NULL);

  /* outside the BMP: 2 UTF-16 units */
  if (lipi_typing_new(LIPI_SCRIPT_BRAHMI, NULL, &typing) != LIPI_OK) exit(2);
  lipi_typing_key(typing, 'k', &diff);
  lipi_typing_key(typing, 'a', &diff);
  CHECK(diff.delete_count == 1 && diff.delete_count_utf16 == 2, "the counts of both encodings");
  lipi_typing_free(typing);

  /* `0`: any pause clears the context */
  options = lipi_typing_default_options();
  options.auto_clear_ms = 0;
  if (lipi_typing_new(LIPI_SCRIPT_DEVANAGARI, &options, &typing) != LIPI_OK) exit(2);
  size_t tries = 0;
  do {
    lipi_typing_clear(typing);
    lipi_typing_key(typing, 'k', &diff);
    for (volatile int i = 0; i < 10000000; i++) {
    }
    lipi_typing_key(typing, 'a', &diff);
  } while (!is_diff(&diff, 0, "\u0905", 1) && ++tries < 20);
  CHECK(tries < 20, "the context is cleared by a pause");
  lipi_typing_free(typing);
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
        "the characters of Telugu");
  lipi_chars_free(&chars);
  lipi_chars_free(&chars);
  if (lipi_script_typing_chars(LIPI_SCRIPT_DEVANAGARI, &chars) != LIPI_OK) exit(2);
  CHECK(has_key(find_char(&chars, "\u092E"), "m"), "m -> \u092E");
  CHECK(has_key(find_char(&chars, "\u0915\u094D\u0937"), "x"), "x -> \u0915\u094D\u0937");
  CHECK(chars.common_count < chars.count, "characters only Devanagari has");
  lipi_chars_free(&chars);
  if (lipi_script_input_texts(LIPI_SCRIPT_ITRANS, &chars) != LIPI_OK) exit(2);
  CHECK(find_char(&chars, "RRi") && find_char(&chars, "R^i") && find_char(&chars, "x"),
        "the spellings of ITRANS");
  lipi_chars_free(&chars);
}

static void test_api_cleanup(void) {
  lipi_buffer out = {0};
  for (int i = 0; i < 3; i++) {
    lipi_cleanup();
    lipi_transliterate("ka", 2, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
    CHECK_TEXT(out.data, "\u0B95", "after a cleanup");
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
