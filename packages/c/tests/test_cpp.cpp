// The tests of the C++ API, and of the library used from several threads at once.
#include <atomic>
#include <thread>
#include <utility>

#include "check.h"
#include "lipilekhika.hpp"

namespace lipi = lipilekhika;

static void test_cpp_transliterate() {
  CHECK(lipi::transliterate("namaste", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI) ==
            "\u0928\u092E\u0938\u094D\u0924\u0947",
        "UTF-8");
  CHECK(lipi::transliterate(u"namaste", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI) ==
            u"\u0928\u092E\u0938\u094D\u0924\u0947",
        "UTF-16");
  CHECK(lipi::transliterate("\u0905\u0928\u094D\u0924\u0903", LIPI_SCRIPT_DEVANAGARI,
                            LIPI_SCRIPT_IAST) == "anta\u1E25",
        "to IAST");
  CHECK(lipi::transliterate("", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL).empty(), "an empty text");
  CHECK(
      lipi::transliterate(std::string("k\0a", 3), LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_NORMAL).size() ==
          3,
      "a NUL in the text");
  CHECK(lipi::script_from_name("hindi") == LIPI_SCRIPT_DEVANAGARI && !lipi::script_from_name("no"),
        "names");
  CHECK(
      lipi::script_name(LIPI_SCRIPT_TAMIL) == "Tamil" && lipi::script_name(LIPI_SCRIPT_NONE) == "",
      "names");
}

static void test_cpp_errors() {
  lipi_status status = LIPI_OK;
  try {
    lipi::transliterate("\xFF", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_TAMIL);
  } catch (const lipi::Error &error) {
    status = error.status();
  }
  CHECK(status == LIPI_ERR_INVALID_UTF8, "bad UTF-8");
  status = LIPI_OK;
  try {
    lipi::TypingContext context(LIPI_SCRIPT_NONE);
  } catch (const lipi::Error &error) {
    status = error.status();
  }
  CHECK(status == LIPI_ERR_INVALID_SCRIPT, "bad script");
}

static void test_cpp_typing() {
  lipi::TypingContext context(LIPI_SCRIPT_DEVANAGARI);
  CHECK(context.take_key(U'k').add_text == "\u0915\u094D", "k");
  lipi::TypingContext moved = std::move(context);
  lipi::TypingDiff diff = moved.take_key(U'i');
  CHECK(diff.delete_count == 1 && diff.add_text == "\u093F", "ki");
  moved.clear();
  moved.set_inherent_vowel(true);
  CHECK(moved.options().include_inherent_vowel && moved.take_key(U'k').add_text == "\u0915",
        "the inherent vowel");
  bool has_m = false;
  for (const lipi::Char &item : lipi::typing_chars(LIPI_SCRIPT_DEVANAGARI))
    for (const std::string &key : item.keys) has_m |= key == "m" && item.text == "\u092E";
  CHECK(has_m, "m -> \u092E");
  CHECK(lipi::script_chars(LIPI_SCRIPT_DEVANAGARI).size() ==
            lipi::script_chars(LIPI_SCRIPT_IAST).size(),
        "the characters of two scripts");
}

/// The first use of every script, by several threads at once (for the thread sanitizer)
static void test_cpp_threads() {
  for (int round = 0; round < 10; round++) {
    lipi_cleanup();
    std::atomic<int> ready{0}, wrong{0};
    std::vector<std::thread> threads;
    for (int t = 0; t < 8; t++) {
      threads.emplace_back([&] {
        ready++;
        while (ready < 8) std::this_thread::yield();
        for (int id = 1; id <= 25; id++) {
          auto script = static_cast<lipi::Script>(id);
          if (lipi_script_name(script) == nullptr) continue;
          std::string text = lipi::transliterate("ka 1", LIPI_SCRIPT_NORMAL, script);
          if (lipi::transliterate(text, script, LIPI_SCRIPT_NORMAL) != "ka 1") wrong++;
          lipi::transliterate(u"ka", LIPI_SCRIPT_NORMAL, script, 0xFFFF);
          lipi::TypingContext(script).take_key(U'k');
        }
      });
    }
    for (std::thread &thread : threads) thread.join();
    CHECK(wrong == 0, "%d wrong texts", wrong.load());
  }
}

int main(int argc, char **argv) {
  static const test TESTS[] = {{"cpp_transliterate", test_cpp_transliterate},
                               {"cpp_errors", test_cpp_errors},
                               {"cpp_typing", test_cpp_typing},
                               {"cpp_threads", test_cpp_threads}};
  int result = run_tests(TESTS, sizeof(TESTS) / sizeof(TESTS[0]), argc > 1 ? argv[1] : nullptr);
  lipi_cleanup();
  return result;
}
