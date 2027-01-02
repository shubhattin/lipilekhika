/*
 * The memory tests: everything of the API with an allocator that finds every access outside of a block
 * and to a freed one, blocks freed twice or never, and that can fail (`guard_alloc.h`). The texts given
 * to the library also end at memory that can not be accessed.
 *
 *   test_memory [start of the name of a test]
 *   test_memory --violate <what>      does something wrong, the allocator has to find it
 */
#include <atomic>
#include <cstdlib>
#include <functional>
#include <string>
#include <thread>
#include <vector>

#include "check.h"
#include "guard_alloc.h"
#include "lipilekhika.h"

namespace {

/** A text whose end is the end of the memory */
class GuardedText {
 public:
  explicit GuardedText(const std::string &text)
      : data_(guard_copy(text.data(), text.size())), len_(text.size()) {}
  ~GuardedText() { guard_free(data_); }
  GuardedText(const GuardedText &) = delete;
  GuardedText &operator=(const GuardedText &) = delete;
  const char *data() const { return data_; }
  size_t len() const { return len_; }

 private:
  char *data_;
  size_t len_;
};

std::string repeat(const std::string &text, int times) {
  std::string all;
  for (int i = 0; i < times; i++) all += text;
  return all;
}

std::vector<lipi_script> all_scripts() {
  std::vector<lipi_script> scripts;
  size_t count;
  const lipi_name *names = lipi_names(&count);
  for (size_t i = 0; i < count; i++)
    if (names[i].kind == LIPI_NAME_SCRIPT) scripts.push_back(names[i].script);
  return scripts;
}

const uint32_t ALL_OPTIONS = 0x1FF;
const char SAMPLE[] =
    "namaskAraH shrIkRShNaH kShatriyaH kAUM AUM x 123 gaGgA .k RR lRR ka\u0304i\u0304";

std::string transliterate(const std::string &text, lipi_script from, lipi_script to,
                          uint32_t options = 0) {
  GuardedText input(text);
  lipi_buffer out = {};
  lipi_status status = lipi_transliterate(input.data(), input.len(), from, to, options, &out);
  CHECK(status == LIPI_OK, "%s", lipi_status_message(status));
  std::string result(out.data, out.len);
  lipi_buffer_free(&out);
  return result;
}

std::u16string to_utf16(const std::string &text) {
  std::u16string units;
  for (size_t i = 0; i < text.size();) {
    unsigned char first = static_cast<unsigned char>(text[i]);
    int len = first < 0x80 ? 1 : first < 0xE0 ? 2 : first < 0xF0 ? 3 : 4;
    char32_t c = len == 1 ? first : first & (0x7F >> len);
    for (int k = 1; k < len; k++) c = c << 6 | (static_cast<unsigned char>(text[i + k]) & 0x3F);
    i += len;
    if (c >= 0x10000) {
      units += static_cast<char16_t>(0xD7C0 + (c >> 10));
      c = 0xDC00 | (c & 0x3FF);
    }
    units += static_cast<char16_t>(c);
  }
  return units;
}

std::u16string transliterate16(const std::u16string &text, lipi_script from, lipi_script to,
                               uint32_t options) {
  GuardedText input(std::string(reinterpret_cast<const char *>(text.data()), text.size() * 2));
  lipi_buffer16 out = {};
  lipi_status status = lipi_transliterate_utf16(reinterpret_cast<const uint16_t *>(input.data()),
                                                text.size(), from, to, options, &out);
  CHECK(status == LIPI_OK, "%s", lipi_status_message(status));
  std::u16string result(reinterpret_cast<const char16_t *>(out.data), out.len);
  lipi_buffer16_free(&out);
  return result;
}

/** Types ASCII keys. An allocation that fails is tried again with the context as it was before the
 * error, by typing all of it again: then nothing may be different. */
std::string type(const std::string &keys, lipi_script script) {
  lipi_typing *typing;
  while (lipi_typing_new(script, nullptr, &typing) != LIPI_OK) guard_fail_after(-1);
  std::string text;
  for (size_t i = 0; i < keys.size(); i++) {
    lipi_typing_diff diff;
    lipi_status status = lipi_typing_key(typing, static_cast<unsigned char>(keys[i]), &diff);
    if (status != LIPI_OK) {
      CHECK(status == LIPI_ERR_NO_MEMORY && guard_has_failed(), "%s", lipi_status_message(status));
      CHECK(diff.delete_count == 0 && diff.add_len == 0, "the diff of an error is empty");
      guard_fail_after(-1);
      lipi_typing_clear(typing);
      text.clear();
      i = static_cast<size_t>(-1);
      continue;
    }
    for (size_t n = 0; n < diff.delete_count; n++) {
      CHECK(!text.empty(), "more is deleted than there is");
      while (!text.empty() && (text.back() & 0xC0) == 0x80) text.pop_back();
      if (!text.empty()) text.pop_back();
    }
    text.append(diff.add_text, diff.add_len);
  }
  lipi_typing_free(typing);
  return text;
}

/** Nothing of the library is left after a cleanup */
void check_no_leaks() {
  lipi_cleanup();
  CHECK(guard_live_blocks() == 0, "%zu blocks were not freed", guard_live_blocks());
}

/* ---- The tests ---- */

void test_all_pairs() {
  for (lipi_script from : all_scripts()) {
    std::string text = transliterate(SAMPLE, LIPI_SCRIPT_NORMAL, from);
    for (lipi_script to : all_scripts()) {
      for (uint32_t options : {0u, ALL_OPTIONS}) {
        std::string output = transliterate(text, from, to, options);
        CHECK(transliterate16(to_utf16(text), from, to, options) == to_utf16(output),
              "UTF-16: %s -> %s", lipi_script_name(from), lipi_script_name(to));
      }
    }
    lipi_cleanup();
  }
  check_no_leaks();
}

/** Texts that grow over their first allocation again and again: an `x` is 9 bytes as क्ष */
void test_growing_output() {
  const std::string TEXTS[] = {repeat("x", 5000),       repeat("kSha", 3000),
                               repeat("RR lRR ", 1500), repeat("1234567890", 1000),
                               repeat("AUM ", 2000),    repeat("gh bh Dh ", 1000)};
  for (const std::string &text : TEXTS) {
    for (lipi_script to : all_scripts()) {
      std::string output = transliterate(text, LIPI_SCRIPT_NORMAL, to);
      CHECK(transliterate16(to_utf16(text), LIPI_SCRIPT_NORMAL, to, 0) == to_utf16(output),
            "UTF-16: %s", lipi_script_name(to));
      transliterate(output, to, LIPI_SCRIPT_TAMIL_EXTENDED);
      transliterate(output, to, LIPI_SCRIPT_NORMAL, ALL_OPTIONS);
    }
  }
  check_no_leaks();
}

/** Every part of the data of the scripts is a block of its own */
void test_data_blocks() {
  guard_chunk_size = 0;
  lipi_cleanup();
  for (lipi_script script : all_scripts()) {
    std::string text = transliterate(SAMPLE, LIPI_SCRIPT_NORMAL, script);
    transliterate(text, script, LIPI_SCRIPT_TAMIL_EXTENDED, ALL_OPTIONS);
    transliterate(text, script, LIPI_SCRIPT_NORMAL, ALL_OPTIONS);
    type("namaste kRShNa ", script);
    for (auto get : {lipi_script_chars, lipi_script_typing_chars, lipi_script_input_texts}) {
      lipi_chars chars;
      CHECK(get(script, &chars) == LIPI_OK, "a list of %s", lipi_script_name(script));
      lipi_chars_free(&chars);
    }
  }
  check_no_leaks();
  guard_chunk_size = 8192;
}

/**
 * Every length of texts that become longer than what is allocated first, so that the output grows at
 * every place (in the loop of the usual characters, and in the step) and ends at every distance to the
 * end of its memory, also right at it.
 */
void test_every_length() {
  const struct {
    const char *text;
    lipi_script from, to;
  } TEXTS[] = {/* a letter to one and a halant: 1 byte to 6 */
               {"k", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI},
               {"k", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_BRAHMI},
               /* to a letter and a superscript */
               {"\u0916", LIPI_SCRIPT_DEVANAGARI, LIPI_SCRIPT_TAMIL_EXTENDED},
               {"kh", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL_EXTENDED},
               {"\u0919\u094D\u0917", LIPI_SCRIPT_DEVANAGARI, LIPI_SCRIPT_BRAHMI}};
  /* (with the options there is no loop, which always leaves some room) */
  for (uint32_t options : {0u, ALL_OPTIONS}) {
    for (const auto &t : TEXTS) {
      std::string text;
      for (int times = 1; times <= 120; times++) {
        text += t.text;
        std::string expected = transliterate(text, t.from, t.to, options);
        /* (characters that are copied by the step, one by one) */
        for (int copied = 1; copied <= 16; copied++) {
          std::string copies = repeat("\u00E9", copied);
          CHECK(
              transliterate(text + " " + copies, t.from, t.to, options) == expected + " " + copies,
              "%d times %s, %d copied", times, t.text, copied);
        }
        transliterate16(to_utf16(text), t.from, t.to, options);
      }
    }
  }
  check_no_leaks();
}

/** One buffer for texts of every size, at every small size of its memory */
void test_reused_buffer() {
  lipi_buffer out = {};
  for (int round = 0; round < 3; round++) {
    for (int times : {1, 50, 0, 3, 200, 2}) {
      std::string text = repeat("namaste kAUM ", times);
      GuardedText input(text);
      for (lipi_script to : {LIPI_SCRIPT_TELUGU, LIPI_SCRIPT_BRAHMI, LIPI_SCRIPT_TAMIL_EXTENDED,
                             LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_IAST}) {
        lipi_transliterate(input.data(), input.len(), LIPI_SCRIPT_NORMAL, to, 0, &out);
        CHECK(std::string(out.data, out.len) == transliterate(text, LIPI_SCRIPT_NORMAL, to),
              "a reused buffer");
        CHECK(out.data[out.len] == '\0' && out.capacity > out.len, "the terminator");
      }
    }
  }
  lipi_buffer_free(&out);
  /* an own block as the buffer, of every small size */
  for (size_t capacity = 1; capacity < 120; capacity++) {
    out.data = static_cast<char *>(guard_malloc(capacity));
    out.capacity = capacity;
    lipi_transliterate("kSh", 3, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI, 0, &out);
    CHECK_TEXT(out.data, "\u0915\u094D\u0937\u094D", "a buffer of %zu", capacity);
    lipi_buffer_free(&out);
  }
  check_no_leaks();
}

/** Every start and every end of a text, cut inside of characters too: never read past the end */
void test_cut_texts() {
  for (lipi_script from : all_scripts()) {
    std::string text = transliterate("kShA~ AUM shrI x1", LIPI_SCRIPT_NORMAL, from);
    lipi_buffer out = {};
    for (size_t i = 0; i <= text.size(); i++) {
      GuardedText start(text.substr(0, i)), end(text.substr(i));
      bool is_whole = i == text.size() || (text[i] & 0xC0) != 0x80;
      for (lipi_script to : {LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL_EXTENDED, LIPI_SCRIPT_GRANTH}) {
        for (uint32_t options : {0u, ALL_OPTIONS}) {
          for (const GuardedText *part : {&start, &end}) {
            lipi_status status =
                lipi_transliterate(part->data(), part->len(), from, to, options, &out);
            CHECK(status == (is_whole ? LIPI_OK : LIPI_ERR_INVALID_UTF8), "%s: %s at %zu",
                  lipi_script_name(from), lipi_status_message(status), i);
          }
        }
      }
    }
    lipi_buffer_free(&out);
  }
  check_no_leaks();
}

void test_invalid_utf8() {
  const std::string INVALID[] = {"\x80",
                                 "\xBF",
                                 "\xC0\xAF",
                                 "\xC1\xBF",
                                 "\xC2",
                                 "\xE0",
                                 "\xE0\xA4",
                                 "\xE0\x80\x80",
                                 "\xE0\x9F\xBF",
                                 "\xED\xA0\x80",
                                 "\xED\xBF\xBF",
                                 "\xF0",
                                 "\xF0\x90",
                                 "\xF0\x90\x80",
                                 "\xF0\x80\x80\x80",
                                 "\xF4\x90\x80\x80",
                                 "\xF5\x80\x80\x80",
                                 "\xFF"};
  const std::string BEFORE[] = {"",           "namaste",     "k", "\u0928\u092E\u0938\u094D",
                                "\U00011013", "\u0B95\u00B2"};
  lipi_buffer out = {};
  for (lipi_script from : all_scripts()) {
    for (lipi_script to :
         {LIPI_SCRIPT_DEVANAGARI, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL_EXTENDED}) {
      for (const std::string &before : BEFORE) {
        for (const std::string &bytes : INVALID) {
          GuardedText at_end(before + bytes), inside(before + bytes + "ka");
          for (const GuardedText *text : {&at_end, &inside}) {
            lipi_status status = lipi_transliterate(text->data(), text->len(), from, to, 0, &out);
            CHECK(status == LIPI_ERR_INVALID_UTF8 && out.len == 0, "%s -> %s: %s",
                  lipi_script_name(from), lipi_script_name(to), lipi_status_message(status));
          }
        }
      }
    }
  }
  lipi_buffer_free(&out);
  check_no_leaks();
}

void test_typing() {
  /* (without the two vowels in a row that are keys of their own when typing) */
  const std::string keys = "namaskAraH shrIkRShNaH kShatriyaH kAUM 123 gaGgA ";
  for (lipi_script script : all_scripts()) {
    CHECK(
        type(repeat(keys, 5), script) == transliterate(repeat(keys, 5), LIPI_SCRIPT_NORMAL, script),
        "typing in %s", lipi_script_name(script));
    /* the start of a long context is committed */
    type(repeat("kRShNa", 60), script);
    type(repeat("k", 200), script);
  }
  /* many at once, freed in another order, with changes of the options */
  std::vector<lipi_typing *> contexts;
  lipi_typing_diff diff;
  for (lipi_script script : all_scripts()) {
    lipi_typing *typing;
    CHECK(lipi_typing_new(script, nullptr, &typing) == LIPI_OK, "a context");
    contexts.push_back(typing);
  }
  for (int i = 0; i < 300; i++) {
    for (lipi_typing *typing : contexts) {
      if (i % 7 == 0) lipi_typing_set_inherent_vowel(typing, i % 14 == 0);
      if (i % 11 == 0) lipi_typing_set_native_numerals(typing, i % 22 == 0);
      if (i % 90 == 89) lipi_typing_clear(typing);
      lipi_typing_key(typing, static_cast<unsigned char>("kShaiAUM1_'RRu"[i % 14]), &diff);
      /* (all of the text can be read) */
      volatile char sum = 0;
      for (size_t k = 0; k < diff.add_len; k++) sum = static_cast<char>(sum + diff.add_text[k]);
    }
  }
  for (size_t i = 0; i < contexts.size(); i += 2) lipi_typing_free(contexts[i]);
  for (size_t i = 1; i < contexts.size(); i += 2) lipi_typing_free(contexts[i]);
  check_no_leaks();
}

void test_lists() {
  for (lipi_script script : all_scripts()) {
    for (auto get : {lipi_script_chars, lipi_script_typing_chars, lipi_script_input_texts}) {
      lipi_chars chars;
      CHECK(get(script, &chars) == LIPI_OK, "a list of %s", lipi_script_name(script));
      /* the list is on its own: nothing of it is in the data of the library */
      lipi_cleanup();
      size_t len = 0;
      for (size_t i = 0; i < chars.count; i++) {
        len += strlen(chars.items[i].text);
        for (size_t k = 0; k < chars.items[i].key_count; k++) len += strlen(chars.items[i].keys[k]);
      }
      CHECK(len > 0, "the texts of %s", lipi_script_name(script));
      lipi_chars_free(&chars);
      lipi_chars_free(&chars);
    }
  }
  check_no_leaks();
}

/** Runs `use` with each of its allocations failing once, with and without the data of the scripts being
 * there. `use` itself checks that what comes after the failure is right. */
void fail_each_allocation(const char *name, const std::function<void()> &use) {
  lipi_cleanup();
  const size_t blocks_before = guard_live_blocks();
  for (bool has_data : {false, true}) {
    long count = 0;
    for (bool has_failed = true; has_failed; count++) {
      if (!has_data) lipi_cleanup();
      guard_fail_after(count);
      use();
      has_failed = guard_has_failed() != 0;
      guard_fail_after(-1);
      if (count > 5000) break;
    }
    CHECK(count > 1 && count < 5000, "%s: %ld allocations", name, count);
  }
  lipi_cleanup();
  CHECK(guard_live_blocks() == blocks_before, "%s: %zu blocks were not freed", name,
        guard_live_blocks() - blocks_before);
}

void test_out_of_memory() {
  const std::string text = repeat("x kAUM 1 ", 30);
  struct {
    lipi_script from, to;
    uint32_t options;
  } const CASES[] = {{LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI, 0},
                     {LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_SINHALA, ALL_OPTIONS},
                     {LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_NORMAL, 0},
                     {LIPI_SCRIPT_TAMIL_EXTENDED, LIPI_SCRIPT_NORMAL, ALL_OPTIONS}};
  for (const auto &c : CASES) {
    std::string input = transliterate(text, LIPI_SCRIPT_NORMAL, c.from);
    std::string expected = transliterate(input, c.from, c.to, c.options);
    GuardedText guarded(input);
    fail_each_allocation("transliterate", [&] {
      lipi_buffer out = {};
      lipi_status status =
          lipi_transliterate(guarded.data(), guarded.len(), c.from, c.to, c.options, &out);
      if (status != LIPI_OK) {
        CHECK(status == LIPI_ERR_NO_MEMORY && out.len == 0, "%s", lipi_status_message(status));
        guard_fail_after(-1);
        status = lipi_transliterate(guarded.data(), guarded.len(), c.from, c.to, c.options, &out);
        CHECK(status == LIPI_OK, "the same buffer after an error");
      }
      CHECK(std::string(out.data, out.len) == expected, "the text after an error");
      lipi_buffer_free(&out);
    });
  }
  const std::string keys = "namaste " + repeat("kRShNa", 15) + " AUM";
  const std::string typed = transliterate(keys, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TELUGU);
  fail_each_allocation("typing", [&] {
    std::string text_typed = type(keys, LIPI_SCRIPT_TELUGU);
    CHECK(text_typed == typed, "what is typed after an error");
  });
  for (auto get : {lipi_script_chars, lipi_script_typing_chars, lipi_script_input_texts}) {
    fail_each_allocation("a list", [&] {
      lipi_chars chars;
      lipi_status status = get(LIPI_SCRIPT_TAMIL, &chars);
      CHECK(status == LIPI_OK || (status == LIPI_ERR_NO_MEMORY && chars.count == 0), "a list");
      lipi_chars_free(&chars);
    });
  }
  check_no_leaks();
}

/** The first use of the scripts by all threads at once (what a slower one made is freed), then each with
 * its own buffers and context */
void test_threads() {
  for (int round = 0; round < 6; round++) {
    lipi_cleanup();
    std::atomic<int> ready{0}, wrong{0};
    std::vector<std::thread> threads;
    for (int t = 0; t < 8; t++) {
      threads.emplace_back([&, t] {
        lipi_buffer out = {}, back = {};
        lipi_typing_diff diff;
        ready++;
        while (ready < 8) std::this_thread::yield();
        for (int id = 1; id <= 25; id++) {
          lipi_script script = static_cast<lipi_script>(id);
          lipi_typing *typing;
          if (lipi_script_name(script) == nullptr) continue;
          lipi_transliterate("ka 1", 4, LIPI_SCRIPT_NORMAL, script, t % 2 ? ALL_OPTIONS : 0, &out);
          lipi_transliterate("ka 1", 4, LIPI_SCRIPT_NORMAL, script, 0, &out);
          lipi_transliterate(out.data, out.len, script, LIPI_SCRIPT_NORMAL, 0, &back);
          if (strcmp(back.data, "ka 1") != 0) wrong++;
          if (lipi_typing_new(script, nullptr, &typing) != LIPI_OK) wrong++;
          for (char key : {'k', 'R', 'R'})
            if (lipi_typing_key(typing, static_cast<uint32_t>(key), &diff) != LIPI_OK) wrong++;
          lipi_typing_free(typing);
        }
        lipi_buffer_free(&out);
        lipi_buffer_free(&back);
      });
    }
    for (std::thread &thread : threads) thread.join();
    CHECK(wrong == 0, "%d are wrong", wrong.load());
    check_no_leaks();
  }
}

/* ---- What the allocator has to find ---- */

int violate(const std::string &what) {
  volatile char *block = static_cast<char *>(guard_malloc(20));
  if (what == "read_after") {
    return block[24];
  } else if (what == "write_after") {
    block[24] = 1;
  } else if (what == "write_padding") {
    block[20] = 1;
    guard_free(const_cast<char *>(block));
  } else if (what == "write_before") {
    block[-1] = 1;
    guard_free(const_cast<char *>(block));
  } else if (what == "use_after_free") {
    guard_free(const_cast<char *>(block));
    return block[0];
  } else if (what == "use_after_move") {
    guard_free(guard_realloc(const_cast<char *>(block), 40));
    return block[0];
  } else if (what == "double_free") {
    guard_free(const_cast<char *>(block));
    guard_free(const_cast<char *>(block));
  } else if (what == "invalid_free") {
    guard_free(const_cast<char *>(block) + 8);
  } else if (what == "typing_after_free") {
    lipi_typing *typing;
    lipi_typing_diff diff;
    if (lipi_typing_new(LIPI_SCRIPT_TAMIL, nullptr, &typing) != LIPI_OK) return 0;
    lipi_typing_free(typing);
    lipi_typing_key(typing, 'k', &diff);
  } else if (what == "text_without_end") {
    /* (the length is wrong) */
    GuardedText text("ka");
    lipi_buffer out = {};
    lipi_transliterate(text.data(), 3, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  }
  printf("not found: %s\n", what.c_str());
  return 0;
}

} // namespace

int main(int argc, char **argv) {
  static const test TESTS[] = {{"memory_all_pairs", test_all_pairs},
                               {"memory_growing_output", test_growing_output},
                               {"memory_every_length", test_every_length},
                               {"memory_data_blocks", test_data_blocks},
                               {"memory_reused_buffer", test_reused_buffer},
                               {"memory_cut_texts", test_cut_texts},
                               {"memory_invalid_utf8", test_invalid_utf8},
                               {"memory_typing", test_typing},
                               {"memory_lists", test_lists},
                               {"memory_out_of_memory", test_out_of_memory},
                               {"memory_threads", test_threads}};
  guard_catch_bad_access();
  if (argc == 3 && std::string(argv[1]) == "--violate") return violate(argv[2]);
  return run_tests(TESTS, sizeof(TESTS) / sizeof(TESTS[0]), argc > 1 ? argv[1] : nullptr);
}
