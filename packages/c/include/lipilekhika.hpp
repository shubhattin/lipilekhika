/*
 * The C++ API of Lipi Lekhika (C++17), over the C one: only this header, and the library to link.
 *
 *   std::string text =
 *       lipilekhika::transliterate("namaste", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI);
 *
 * Errors are thrown: `lipilekhika::Error`, or `std::bad_alloc`.
 */
#ifndef LIPILEKHIKA_HPP
#define LIPILEKHIKA_HPP

#include <cstddef>
#include <cstdint>
#include <memory>
#include <new>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#include "lipilekhika.h"

namespace lipilekhika {

/** A script: `LIPI_SCRIPT_DEVANAGARI`, or from a name with `script_from_name` */
using Script = lipi_script;

/** The text is not valid UTF-8, or the script is not one */
class Error : public std::runtime_error {
 public:
  explicit Error(lipi_status status)
      : std::runtime_error(lipi_status_message(status)), status_(status) {}
  lipi_status status() const noexcept { return status_; }

 private:
  lipi_status status_;
};

namespace detail {

inline void check(lipi_status status) {
  if (status == LIPI_ERR_NO_MEMORY) throw std::bad_alloc();
  if (status != LIPI_OK) throw Error(status);
}

struct Buffer : lipi_buffer {
  Buffer() : lipi_buffer{} {}
  ~Buffer() { lipi_buffer_free(this); }
  Buffer(const Buffer &) = delete;
  Buffer &operator=(const Buffer &) = delete;
};

struct Buffer16 : lipi_buffer16 {
  Buffer16() : lipi_buffer16{} {}
  ~Buffer16() { lipi_buffer16_free(this); }
  Buffer16(const Buffer16 &) = delete;
  Buffer16 &operator=(const Buffer16 &) = delete;
};

struct Chars : lipi_chars {
  Chars() : lipi_chars{} {}
  ~Chars() { lipi_chars_free(this); }
  Chars(const Chars &) = delete;
  Chars &operator=(const Chars &) = delete;
};

} // namespace detail

/* ---- Scripts ---- */

/** The script of a name, language or alias in any case (`"Devanagari"`, `"Hindi"`, `"dev"`) */
inline std::optional<Script> script_from_name(const std::string &name) {
  Script script = lipi_script_from_name(name.c_str());
  if (script == LIPI_SCRIPT_NONE) return std::nullopt;
  return script;
}

/** (empty for an id that is not a script) */
inline std::string_view script_name(Script script) {
  const char *name = lipi_script_name(script);
  return name != nullptr ? name : std::string_view();
}

/* ---- Transliteration ---- */

/** - `options`: `LIPI_OPT_...` flags, combined with `|` */
inline std::string transliterate(std::string_view text, Script from, Script to,
                                 uint32_t options = 0) {
  detail::Buffer out;
  detail::check(lipi_transliterate(text.data(), text.size(), from, to, options, &out));
  return std::string(out.data, out.len);
}

/** UTF-16, without a conversion to UTF-8 */
inline std::u16string transliterate(std::u16string_view text, Script from, Script to,
                                    uint32_t options = 0) {
  static_assert(sizeof(char16_t) == sizeof(uint16_t), "char16_t has 16 bits");
  detail::Buffer16 out;
  detail::check(lipi_transliterate_utf16(reinterpret_cast<const uint16_t *>(text.data()),
                                         text.size(), from, to, options, &out));
  return std::u16string(reinterpret_cast<const char16_t *>(out.data), out.len);
}

/* ---- Typing ---- */

/** What a key changes in the text before the caret */
struct TypingDiff {
  /** How many characters (code points) to delete before the caret */
  std::size_t delete_count;
  /** The same in UTF-16 units */
  std::size_t delete_count_utf16;
  /** The UTF-8 text to insert then. It is in the context: valid until its next call. */
  std::string_view add_text;
  /** `0`: nothing typed next changes what is written so far */
  std::size_t context_length;
};

/** Typing into a script, key by key */
class TypingContext {
 public:
  explicit TypingContext(Script script) : TypingContext(script, lipi_typing_default_options()) {}
  TypingContext(Script script, const lipi_typing_options &options) {
    lipi_typing *typing = nullptr;
    detail::check(lipi_typing_new(script, &options, &typing));
    typing_.reset(typing);
  }

  /** - `key`: a code point */
  TypingDiff take_key(char32_t key) {
    lipi_typing_diff diff;
    detail::check(lipi_typing_key(typing_.get(), static_cast<uint32_t>(key), &diff));
    return {diff.delete_count,
            diff.delete_count_utf16,
            {diff.add_text, diff.add_len},
            diff.context_length};
  }

  /** Forgets what was typed, eg. when the caret was moved */
  void clear() { lipi_typing_clear(typing_.get()); }

  void set_native_numerals(bool value) { lipi_typing_set_native_numerals(typing_.get(), value); }
  void set_inherent_vowel(bool value) { lipi_typing_set_inherent_vowel(typing_.get(), value); }
  lipi_typing_options options() const { return lipi_typing_get_options(typing_.get()); }

 private:
  struct Free {
    void operator()(lipi_typing *typing) const noexcept { lipi_typing_free(typing); }
  };
  std::unique_ptr<lipi_typing, Free> typing_;
};

/* ---- The characters of a script ---- */

struct Char {
  std::string text;
  lipi_char_kind kind;
  /** The keys it is typed with (only from `typing_chars`) */
  std::vector<std::string> keys;
  /** Every script has it, not only this one */
  bool is_common;
};

namespace detail {
inline std::vector<Char> list(Script script, lipi_status (*get)(lipi_script, lipi_chars *)) {
  Chars chars;
  check(get(script, &chars));
  std::vector<Char> items;
  items.reserve(chars.count);
  for (std::size_t i = 0; i < chars.count; i++) {
    const lipi_char &item = chars.items[i];
    items.push_back(
        {item.text, item.kind, {item.keys, item.keys + item.key_count}, i < chars.common_count});
  }
  return items;
}
} // namespace detail

/** Every character of a script, the same index is the same letter in every script */
inline std::vector<Char> script_chars(Script script) {
  return detail::list(script, lipi_script_chars);
}

/** The characters of a script with the keys that type them */
inline std::vector<Char> typing_chars(Script script) {
  return detail::list(script, lipi_script_typing_chars);
}

} // namespace lipilekhika

#endif
