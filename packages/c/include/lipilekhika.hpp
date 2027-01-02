/*
 * Header-only C++17 wrapper over `lipilekhika.h`.
 *
 *   std::string text =
 *       lipilekhika::transliterate("namaste", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI);
 *
 * Throws `lipilekhika::Error` on invalid input/script, or `std::bad_alloc` on OOM.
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

using Script = lipi_script;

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

template <typename T, void (*Free)(T *)>
struct Owned : T {
  Owned() : T{} {}
  ~Owned() { Free(this); }
  Owned(const Owned &) = delete;
  Owned &operator=(const Owned &) = delete;
};

} // namespace detail

/* ---- Scripts ---- */

inline std::optional<Script> script_from_name(const std::string &name) {
  Script script = lipi_script_from_name(name.c_str());
  if (script == LIPI_SCRIPT_NONE) return std::nullopt;
  return script;
}

inline std::string_view script_name(Script script) {
  const char *name = lipi_script_name(script);
  return name != nullptr ? name : std::string_view();
}

/* ---- Transliteration ---- */

inline std::string transliterate(std::string_view text, Script from, Script to,
                                 uint32_t options = 0) {
  detail::Owned<lipi_buffer, lipi_buffer_free> out;
  detail::check(lipi_transliterate(text.data(), text.size(), from, to, options, &out));
  return std::string(out.data, out.len);
}

inline std::u16string transliterate(std::u16string_view text, Script from, Script to,
                                    uint32_t options = 0) {
  static_assert(sizeof(char16_t) == sizeof(uint16_t), "char16_t must be 16 bits");
  detail::Owned<lipi_buffer16, lipi_buffer16_free> out;
  detail::check(lipi_transliterate_utf16(reinterpret_cast<const uint16_t *>(text.data()),
                                         text.size(), from, to, options, &out));
  return std::u16string(reinterpret_cast<const char16_t *>(out.data), out.len);
}

/* ---- Typing ---- */

struct TypingDiff {
  std::size_t delete_count;
  std::size_t delete_count_utf16;
  std::string_view add_text; /* points into context buffer; valid until next call */
  std::size_t context_length;
};

class TypingContext {
 public:
  explicit TypingContext(Script script) : TypingContext(script, lipi_typing_default_options()) {}
  TypingContext(Script script, const lipi_typing_options &options) {
    lipi_typing *typing = nullptr;
    detail::check(lipi_typing_new(script, &options, &typing));
    typing_.reset(typing);
  }

  TypingDiff take_key(char32_t key) {
    lipi_typing_diff diff;
    detail::check(lipi_typing_key(typing_.get(), static_cast<uint32_t>(key), &diff));
    return {diff.delete_count,
            diff.delete_count_utf16,
            {diff.add_text, diff.add_len},
            diff.context_length};
  }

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

/* ---- Script character lists ---- */

struct Char {
  std::string text;
  lipi_char_kind kind;
  std::vector<std::string> keys;
  bool is_common;
};

namespace detail {
inline std::vector<Char> list(Script script, lipi_status (*get)(lipi_script, lipi_chars *)) {
  Owned<lipi_chars, lipi_chars_free> chars;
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

inline std::vector<Char> script_chars(Script script) {
  return detail::list(script, lipi_script_chars);
}

inline std::vector<Char> typing_chars(Script script) {
  return detail::list(script, lipi_script_typing_chars);
}

} // namespace lipilekhika

#endif
