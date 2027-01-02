/*
 * A fuzz test, for the libFuzzer of Clang:
 *
 *   cmake --preset fuzz && cmake --build --preset fuzz && ./build/fuzz/lipi_fuzz -max_total_time=60
 *
 * The first bytes say what to do with the rest: any bytes as UTF-8, UTF-16 and keys.
 */
#include <stdlib.h>
#include <string.h>

#include "lipilekhika.h"

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
  static lipi_buffer out, other;
  static lipi_buffer16 out16;
  if (size < 4) return 0;
  lipi_script from = (lipi_script)(data[0] % 27), to = (lipi_script)(data[1] % 27);
  uint32_t options = data[2] | (uint32_t)(data[3] & 1) << 8;
  bool has_options = (data[3] & 2) != 0;
  /* (in memory of its size, so that reading past it is found) */
  size_t len = size - 4;
  char *text = (char *)malloc(len + 1);
  if (text == NULL) return 0;
  memcpy(text, data + 4, len);
  text[len] = '\0';
  char *exact = (char *)realloc(text, len > 0 ? len : 1);
  if (exact == NULL) exact = text;
  lipi_status status = lipi_transliterate(exact, len, from, to, has_options ? options : 0, &out);
  /* what is written is valid UTF-8 */
  if (status == LIPI_OK && lipi_transliterate(out.data, out.len, LIPI_SCRIPT_TAMIL,
                                              LIPI_SCRIPT_TAMIL, 0, &other) != LIPI_OK) {
    abort();
  }
  uint16_t *units = (uint16_t *)malloc(len + 2);
  if (units != NULL) {
    memcpy(units, exact, len / 2 * 2);
    lipi_transliterate_utf16(units, len / 2, from, to, has_options ? options : 0, &out16);
    free(units);
  }
  lipi_typing_options typing_options = {LIPI_NEVER_CLEAR, (data[3] & 4) != 0, (data[3] & 8) != 0};
  lipi_typing *typing;
  if (lipi_typing_new(to, &typing_options, &typing) == LIPI_OK) {
    lipi_typing_diff diff;
    size_t written = 0;
    for (size_t i = 0; i < len; i++) {
      uint32_t key = (uint8_t)exact[i];
      if (key >= 0xF0) key = 0x0300 + (key & 0x0F) * 9;
      if (lipi_typing_key(typing, key, &diff) != LIPI_OK) abort();
      /* never more is deleted than was typed */
      if (diff.delete_count > written) abort();
      written -= diff.delete_count;
      for (size_t b = 0; b < diff.add_len; b++)
        written += ((uint8_t)diff.add_text[b] & 0xC0) != 0x80;
    }
    lipi_typing_free(typing);
  }
  free(exact);
  return 0;
}
