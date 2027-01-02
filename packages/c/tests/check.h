/* The test runner: checks that count, and named groups of tests that the program runs. */
#ifndef LIPI_TEST_CHECK_H
#define LIPI_TEST_CHECK_H

#include <stdio.h>
#include <string.h>

static size_t checks, failures;

/** Counts a check, with a message (like `printf`) if it fails */
#define CHECK(condition, ...)                         \
  do {                                                \
    checks++;                                         \
    if (!(condition) && ++failures <= 30) {           \
      fprintf(stderr, "%s:%d: ", __FILE__, __LINE__); \
      fprintf(stderr, __VA_ARGS__);                   \
      fprintf(stderr, "\n");                          \
    }                                                 \
  } while (0)

#define CHECK_TEXT(actual, expected, ...)                                            \
  do {                                                                               \
    const char *actual_text = (actual), *expected_text = (expected);                 \
    bool is_same_text = strcmp(actual_text, expected_text) == 0;                     \
    CHECK(is_same_text, __VA_ARGS__);                                                \
    if (!is_same_text && failures <= 30)                                             \
      fprintf(stderr, "  got      %s\n  expected %s\n", actual_text, expected_text); \
  } while (0)

typedef struct test {
  const char *name;
  void (*run)(void);
} test;

/** Runs the tests whose name starts with `filter` (`NULL`: all). Returns the exit code. */
static int run_tests(const test *tests, size_t count, const char *filter) {
  size_t ran = 0;
  for (size_t i = 0; i < count; i++) {
    if (filter != NULL && strncmp(tests[i].name, filter, strlen(filter)) != 0) continue;
    size_t checks_before = checks, failures_before = failures;
    tests[i].run();
    ran++;
    printf("%-6s %-40s %zu checks\n", failures == failures_before ? "ok" : "FAILED", tests[i].name,
           checks - checks_before);
    fflush(stdout);
  }
  if (ran == 0) fprintf(stderr, "no test starts with %s\n", filter);
  return ran == 0 || failures > 0;
}

#endif
