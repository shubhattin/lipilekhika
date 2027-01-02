/*
 * The benchmarks, over the same cases as the ones of the other packages:
 *
 *   bench <folder of the cases> [samples]
 *
 * First one cold pass (the first use of every script is in it), then statistics of warm passes.
 */
#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 199309L
#endif
#include <time.h>

#include "../tests/cases.h"

static double now_ms(void) {
  struct timespec now;
#if defined(CLOCK_MONOTONIC)
  clock_gettime(CLOCK_MONOTONIC, &now);
#else
  timespec_get(&now, TIME_UTC);
#endif
  return (double)now.tv_sec * 1e3 + (double)now.tv_nsec / 1e6;
}

static trans_case *cases;
static typing_case *typing_cases;
static size_t case_count, typing_count;
/** UTF-16 copies of the inputs */
static uint16_t **inputs16;
static size_t *lengths16;
/** So that nothing is optimized out */
static size_t total;

static void check(lipi_status status) {
  if (status == LIPI_OK) return;
  fprintf(stderr, "%s\n", lipi_status_message(status));
  exit(1);
}

static void transliterate_reused(void) {
  static lipi_buffer out;
  for (size_t i = 0; i < case_count; i++) {
    const trans_case *c = &cases[i];
    check(lipi_transliterate(c->input, c->input_len, c->from, c->to, c->options, &out));
    total += out.len;
  }
}

static void transliterate_new(void) {
  for (size_t i = 0; i < case_count; i++) {
    const trans_case *c = &cases[i];
    lipi_buffer out = {0};
    check(lipi_transliterate(c->input, c->input_len, c->from, c->to, c->options, &out));
    total += out.len;
    lipi_buffer_free(&out);
  }
}

static void transliterate_utf16(void) {
  static lipi_buffer16 out;
  for (size_t i = 0; i < case_count; i++) {
    const trans_case *c = &cases[i];
    check(lipi_transliterate_utf16(inputs16[i], lengths16[i], c->from, c->to, c->options, &out));
    total += out.len;
  }
}

static lipi_typing_options typing_options(void) {
  lipi_typing_options options = lipi_typing_default_options();
  options.auto_clear_ms = LIPI_NEVER_CLEAR;
  return options;
}

static void type_normal_to_others(void) {
  static typed_text text;
  lipi_typing_options options = typing_options();
  for (size_t i = 0; i < case_count; i++) {
    if (cases[i].from != LIPI_SCRIPT_NORMAL) continue;
    type_all(&text, cases[i].input, cases[i].to, &options);
    total += text.len;
  }
}

static void type_cases(void) {
  static typed_text text;
  for (size_t i = 0; i < typing_count; i++) {
    type_all(&text, typing_cases[i].text, typing_cases[i].script, &typing_cases[i].options);
    total += text.len;
  }
}

static int compare(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return (x > y) - (x < y);
}

static double timed(void (*pass)(void), int times) {
  double start = now_ms();
  for (int i = 0; i < times; i++) pass();
  return (now_ms() - start) / times;
}

static void bench(const char *name, void (*pass)(void), int samples) {
  double *times = (double *)malloc((size_t)samples * sizeof(double));
  if (times == NULL) exit(1);
  /* warm up, and make a sample at least a millisecond long */
  double one = timed(pass, 3);
  int repeat = one < 1 ? (int)(1 / one) + 1 : 1;
  double sum = 0;
  for (int i = 0; i < samples; i++) sum += times[i] = timed(pass, repeat);
  qsort(times, (size_t)samples, sizeof(double), compare);
  printf("%-34s %9.3f %9.3f %9.3f %9.3f\n", name, sum / samples, times[0], times[samples / 2],
         times[samples * 99 / 100]);
  free(times);
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: bench <folder of the cases> [samples]\n");
    return 2;
  }
  int samples = argc > 2 ? atoi(argv[2]) : 200;
  cases = read_trans_cases(argv[1], &case_count);
  typing_cases = read_typing_cases(argv[1], &typing_count);
  inputs16 = (uint16_t **)calloc(case_count, sizeof(uint16_t *));
  lengths16 = (size_t *)calloc(case_count, sizeof(size_t));
  size_t bytes = 0;
  for (size_t i = 0; i < case_count; i++) {
    bytes += cases[i].input_len;
    inputs16[i] = (uint16_t *)malloc((cases[i].input_len + 1) * sizeof(uint16_t));
    for (const char *rest = cases[i].input; *rest != '\0';) {
      uint32_t c = next_char(&rest);
      if (c >= 0x10000) {
        inputs16[i][lengths16[i]++] = (uint16_t)(0xD7C0 + (c >> 10));
        c = 0xDC00 | (c & 0x3FF);
      }
      inputs16[i][lengths16[i]++] = (uint16_t)c;
    }
  }
  printf("%zu cases, %.2f MB of UTF-8\n\n", case_count, (double)bytes / 1e6);

  printf("cold, one pass (ms)\n");
  printf("%-34s %9.3f\n", "transliteration", timed(transliterate_new, 1));
  printf("%-34s %9.3f\n\n", "typing", timed(type_normal_to_others, 1));

  printf("%-34s %9s %9s %9s %9s\n", "warm (ms)", "mean", "min", "median", "p99");
  bench("transliteration, reused buffer", transliterate_reused, samples);
  bench("transliteration, new buffers", transliterate_new, samples);
  bench("transliteration, UTF-16", transliterate_utf16, samples);
  bench("typing Normal -> others", type_normal_to_others, samples / 4 + 1);
  bench("typing cases", type_cases, samples);
  return total == 0;
}
