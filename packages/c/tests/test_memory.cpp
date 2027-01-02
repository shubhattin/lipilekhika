/*
 * Memory safety tests running under the guard-page allocator (`guard_alloc.h`):
 *   test_memory [test name prefix]
 *   test_memory --violate <kind>    (verifies the allocator traps each bug class)
 */
#include <atomic>
#include <cstdlib>
#include <functional>
#include <string>
#include <thread>
#include <vector>

#include "cases.h"
#include "check.h"
#include "guard_alloc.h"
#include "lipilekhika.h"

namespace {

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
  std::string out;
  out.reserve(text.size() * static_cast<size_t>(times));
  for (int i = 0; i < times; i++) out += text;
  return out;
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
  lipi_status st = lipi_transliterate(input.data(), input.len(), from, to, options, &out);
  CHECK(st == LIPI_OK, "%s", lipi_status_message(st));
  std::string result(out.data, out.len);
  lipi_buffer_free(&out);
  return result;
}

std::u16string to_utf16(const std::string &text) {
  std::vector<uint16_t> buf(text.size() + 1);
  size_t len = utf8_to_utf16(text.c_str(), buf.data());
  return std::u16string(reinterpret_cast<const char16_t *>(buf.data()), len);
}

std::u16string transliterate16(const std::u16string &text, lipi_script from, lipi_script to,
                               uint32_t options) {
  GuardedText input(std::string(reinterpret_cast<const char *>(text.data()), text.size() * 2));
  lipi_buffer16 out = {};
  lipi_status st = lipi_transliterate_utf16(reinterpret_cast<const uint16_t *>(input.data()),
                                            text.size(), from, to, options, &out);
  CHECK(st == LIPI_OK, "%s", lipi_status_message(st));
  std::u16string result(reinterpret_cast<const char16_t *>(out.data), out.len);
  lipi_buffer16_free(&out);
  return result;
}

std::string type(const std::string &keys, lipi_script script) {
  lipi_typing *t;
  while (lipi_typing_new(script, nullptr, &t) != LIPI_OK) guard_fail_after(-1);
  std::string text;
  for (size_t i = 0; i < keys.size(); i++) {
    lipi_typing_diff diff;
    lipi_status st = lipi_typing_key(t, static_cast<unsigned char>(keys[i]), &diff);
    if (st != LIPI_OK) {
      CHECK(st == LIPI_ERR_NO_MEMORY && guard_has_failed(), "%s", lipi_status_message(st));
      CHECK(diff.delete_count == 0 && diff.add_len == 0, "error diff must be empty");
      guard_fail_after(-1);
      lipi_typing_clear(t);
      text.clear();
      i = static_cast<size_t>(-1);
      continue;
    }
    for (size_t n = 0; n < diff.delete_count; n++) {
      CHECK(!text.empty(), "delete_count exceeds buffer");
      while (!text.empty() && (text.back() & 0xC0) == 0x80) text.pop_back();
      if (!text.empty()) text.pop_back();
    }
    text.append(diff.add_text, diff.add_len);
  }
  lipi_typing_free(t);
  return text;
}

void check_no_leaks() {
  lipi_cleanup();
  CHECK(guard_live_blocks() == 0, "%zu leaked blocks", guard_live_blocks());
}

/* ---- Tests ---- */

void test_all_pairs() {
  for (lipi_script from : all_scripts()) {
    std::string text = transliterate(SAMPLE, LIPI_SCRIPT_NORMAL, from);
    for (lipi_script to : all_scripts()) {
      for (uint32_t opts : {0u, ALL_OPTIONS}) {
        std::string output = transliterate(text, from, to, opts);
        CHECK(transliterate16(to_utf16(text), from, to, opts) == to_utf16(output),
              "UTF-16: %s -> %s", lipi_script_name(from), lipi_script_name(to));
      }
    }
    lipi_cleanup();
  }
  check_no_leaks();
}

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
      CHECK(get(script, &chars) == LIPI_OK, "list of %s", lipi_script_name(script));
      lipi_chars_free(&chars);
    }
  }
  check_no_leaks();
  guard_chunk_size = 8192;
}

void test_every_length() {
  const struct {
    const char *text;
    lipi_script from, to;
  } TEXTS[] = {{"k", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI},
               {"k", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_BRAHMI},
               {"\u0916", LIPI_SCRIPT_DEVANAGARI, LIPI_SCRIPT_TAMIL_EXTENDED},
               {"kh", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL_EXTENDED},
               {"\u0919\u094D\u0917", LIPI_SCRIPT_DEVANAGARI, LIPI_SCRIPT_BRAHMI}};
  for (uint32_t opts : {0u, ALL_OPTIONS}) {
    for (const auto &t : TEXTS) {
      std::string text;
      for (int times = 1; times <= 120; times++) {
        text += t.text;
        std::string expected = transliterate(text, t.from, t.to, opts);
        for (int copied = 1; copied <= 16; copied++) {
          std::string copies = repeat("\u00E9", copied);
          CHECK(transliterate(text + " " + copies, t.from, t.to, opts) == expected + " " + copies,
                "%d x %s, %d copied", times, t.text, copied);
        }
        transliterate16(to_utf16(text), t.from, t.to, opts);
      }
    }
  }
  check_no_leaks();
}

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
              "reused buffer");
        CHECK(out.data[out.len] == '\0' && out.capacity > out.len, "NUL terminator");
      }
    }
  }
  lipi_buffer_free(&out);
  for (size_t cap = 1; cap < 120; cap++) {
    out.data = static_cast<char *>(guard_malloc(cap));
    out.capacity = cap;
    lipi_transliterate("kSh", 3, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI, 0, &out);
    CHECK_TEXT(out.data, "\u0915\u094D\u0937\u094D", "buffer cap %zu", cap);
    lipi_buffer_free(&out);
  }
  check_no_leaks();
}

void test_cut_texts() {
  for (lipi_script from : all_scripts()) {
    std::string text = transliterate("kShA~ AUM shrI x1", LIPI_SCRIPT_NORMAL, from);
    lipi_buffer out = {};
    for (size_t i = 0; i <= text.size(); i++) {
      GuardedText start(text.substr(0, i)), end(text.substr(i));
      bool valid = i == text.size() || (text[i] & 0xC0) != 0x80;
      for (lipi_script to : {LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL_EXTENDED, LIPI_SCRIPT_GRANTH}) {
        for (uint32_t opts : {0u, ALL_OPTIONS}) {
          for (const GuardedText *part : {&start, &end}) {
            lipi_status st = lipi_transliterate(part->data(), part->len(), from, to, opts, &out);
            CHECK(st == (valid ? LIPI_OK : LIPI_ERR_INVALID_UTF8), "%s: %s at %zu",
                  lipi_script_name(from), lipi_status_message(st), i);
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
        for (const std::string &bad : INVALID) {
          GuardedText at_end(before + bad), inside(before + bad + "ka");
          for (const GuardedText *text : {&at_end, &inside}) {
            lipi_status st = lipi_transliterate(text->data(), text->len(), from, to, 0, &out);
            CHECK(st == LIPI_ERR_INVALID_UTF8 && out.len == 0, "%s -> %s: %s",
                  lipi_script_name(from), lipi_script_name(to), lipi_status_message(st));
          }
        }
      }
    }
  }
  lipi_buffer_free(&out);
  check_no_leaks();
}

void test_typing() {
  const std::string keys = "namaskAraH shrIkRShNaH kShatriyaH kAUM 123 gaGgA ";
  for (lipi_script script : all_scripts()) {
    CHECK(
        type(repeat(keys, 5), script) == transliterate(repeat(keys, 5), LIPI_SCRIPT_NORMAL, script),
        "typing in %s", lipi_script_name(script));
    type(repeat("kRShNa", 60), script);
    type(repeat("k", 200), script);
  }
  std::vector<lipi_typing *> contexts;
  lipi_typing_diff diff;
  for (lipi_script script : all_scripts()) {
    lipi_typing *t;
    CHECK(lipi_typing_new(script, nullptr, &t) == LIPI_OK, "typing_new");
    contexts.push_back(t);
  }
  for (int i = 0; i < 300; i++) {
    for (lipi_typing *t : contexts) {
      if (i % 7 == 0) lipi_typing_set_inherent_vowel(t, i % 14 == 0);
      if (i % 11 == 0) lipi_typing_set_native_numerals(t, i % 22 == 0);
      if (i % 90 == 89) lipi_typing_clear(t);
      lipi_typing_key(t, static_cast<unsigned char>("kShaiAUM1_'RRu"[i % 14]), &diff);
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
      CHECK(get(script, &chars) == LIPI_OK, "list of %s", lipi_script_name(script));
      lipi_cleanup(); /* verify returned strings are self-contained */
      size_t len = 0;
      for (size_t i = 0; i < chars.count; i++) {
        len += strlen(chars.items[i].text);
        for (size_t k = 0; k < chars.items[i].key_count; k++) len += strlen(chars.items[i].keys[k]);
      }
      CHECK(len > 0, "texts of %s", lipi_script_name(script));
      lipi_chars_free(&chars);
      lipi_chars_free(&chars);
    }
  }
  check_no_leaks();
}

void fail_each_allocation(const char *name, const std::function<void()> &use) {
  lipi_cleanup();
  const size_t before = guard_live_blocks();
  for (bool has_data : {false, true}) {
    long count = 0;
    for (bool failed = true; failed; count++) {
      if (!has_data) lipi_cleanup();
      guard_fail_after(count);
      use();
      failed = guard_has_failed() != 0;
      guard_fail_after(-1);
      if (count > 5000) break;
    }
    CHECK(count > 1 && count < 5000, "%s: %ld allocations", name, count);
  }
  lipi_cleanup();
  CHECK(guard_live_blocks() == before, "%s: %zu leaked blocks", name, guard_live_blocks() - before);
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
      lipi_status st =
          lipi_transliterate(guarded.data(), guarded.len(), c.from, c.to, c.options, &out);
      if (st != LIPI_OK) {
        CHECK(st == LIPI_ERR_NO_MEMORY && out.len == 0, "%s", lipi_status_message(st));
        guard_fail_after(-1);
        st = lipi_transliterate(guarded.data(), guarded.len(), c.from, c.to, c.options, &out);
        CHECK(st == LIPI_OK, "retry on same buffer");
      }
      CHECK(std::string(out.data, out.len) == expected, "output after OOM recovery");
      lipi_buffer_free(&out);
    });
  }
  const std::string keys = "namaste " + repeat("kRShNa", 15) + " AUM";
  const std::string typed = transliterate(keys, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TELUGU);
  fail_each_allocation("typing", [&] { CHECK(type(keys, LIPI_SCRIPT_TELUGU) == typed, "typing"); });
  for (auto get : {lipi_script_chars, lipi_script_typing_chars, lipi_script_input_texts}) {
    fail_each_allocation("list", [&] {
      lipi_chars chars;
      lipi_status st = get(LIPI_SCRIPT_TAMIL, &chars);
      CHECK(st == LIPI_OK || (st == LIPI_ERR_NO_MEMORY && chars.count == 0), "list");
      lipi_chars_free(&chars);
    });
  }
  check_no_leaks();
}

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
    CHECK(wrong == 0, "%d mismatched", wrong.load());
    check_no_leaks();
  }
}

/* ---- Guard allocator self-checks ---- */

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
    lipi_typing *t;
    lipi_typing_diff diff;
    if (lipi_typing_new(LIPI_SCRIPT_TAMIL, nullptr, &t) != LIPI_OK) return 0;
    lipi_typing_free(t);
    lipi_typing_key(t, 'k', &diff);
  } else if (what == "text_without_end") {
    GuardedText text("ka");
    lipi_buffer out = {};
    lipi_transliterate(text.data(), 3, LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL, 0, &out);
  }
  printf("not caught: %s\n", what.c_str());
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
