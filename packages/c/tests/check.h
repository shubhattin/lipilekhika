/* Minimal test harness: assertion macros and prefix-filtered test runner. */
#ifndef LIPI_TEST_CHECK_H
#define LIPI_TEST_CHECK_H

#include <stdio.h>
#include <string.h>

static size_t checks, failures;

#define CHECK(cond, ...)                              \
  do {                                                \
    checks++;                                         \
    if (!(cond) && ++failures <= 30) {                \
      fprintf(stderr, "%s:%d: ", __FILE__, __LINE__); \
      fprintf(stderr, __VA_ARGS__);                   \
      fprintf(stderr, "\n");                          \
    }                                                 \
  } while (0)

#define CHECK_TEXT(actual, expected, ...)                                                        \
  do {                                                                                           \
    const char *act_ = (actual), *exp_ = (expected);                                             \
    bool same_ = strcmp(act_, exp_) == 0;                                                        \
    CHECK(same_, __VA_ARGS__);                                                                   \
    if (!same_ && failures <= 30) fprintf(stderr, "  got      %s\n  expected %s\n", act_, exp_); \
  } while (0)

typedef struct test {
  const char *name;
  void (*run)(void);
} test;

static int run_tests(const test *tests, size_t count, const char *filter) {
  size_t ran = 0;
  for (size_t i = 0; i < count; i++) {
    if (filter != NULL && strncmp(tests[i].name, filter, strlen(filter)) != 0) continue;
    size_t c0 = checks, f0 = failures;
    tests[i].run();
    ran++;
    printf("%-6s %-40s %zu checks\n", failures == f0 ? "ok" : "FAILED", tests[i].name, checks - c0);
    fflush(stdout);
  }
  if (ran == 0) fprintf(stderr, "no test starts with %s\n", filter);
  return ran == 0 || failures > 0;
}

#endif
