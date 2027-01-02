# Lipi Lekhika — C and C++

> A fast transliteration library for Indian Brahmic scripts

[![Tests](https://github.com/shubhattin/lipilekhika/actions/workflows/c_ci.yml/badge.svg)](https://github.com/shubhattin/lipilekhika/actions/workflows/c_ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

🌐 **[Website](https://lipilekhika.in)** • 📖 **[Documentation](https://lipilekhika.in/getting-started/c)** • 📝 **[Changelog](./CHANGELOG.md)**

---

- **One file to compile, no dependencies**: C11, with all script data in it (a 90 KB program on Linux)
- **As fast as the Rust crate**: about 450 MB/s on one thread, for UTF-8 and for UTF-16
- **Checks its input**: text that is not valid UTF-8 is an error, never a crash
- **Typing**: what each key changes in the text, for editors and input methods
- **C++17 API** in one header, and a 46 KB WebAssembly build

## Installation

There is no release yet. Each one has (tags are `c-lib@v<version>`, as this is a monorepo):

- **The files**: `lipilekhika-c-v<version>-files.zip`. Add `lipilekhika.c` and `lipilekhika.h` (and `lipilekhika.hpp` for C++) to your project.
- **CMake**: `lipilekhika-c-v<version>.tar.gz`, with `FetchContent`:

  ```cmake
  include(FetchContent)
  FetchContent_Declare(lipilekhika URL https://github.com/shubhattin/lipilekhika/releases/download/c-lib%40v0.1.0/lipilekhika-c-v0.1.0.tar.gz)
  FetchContent_MakeAvailable(lipilekhika)
  target_link_libraries(my_app PRIVATE lipilekhika::lipilekhika)
  ```

  Or `cmake --install` it, then `find_package(lipilekhika)` or `pkg-config lipilekhika`.

From this folder it is `cc -Iinclude main.c src/lipilekhika.c`.

## Quick start

```c
#include <lipilekhika.h>
#include <stdio.h>

int main(void) {
  lipi_buffer out = {0};
  lipi_status status = lipi_transliterate("namaste", LIPI_NUL_TERMINATED, LIPI_SCRIPT_NORMAL,
                                          LIPI_SCRIPT_DEVANAGARI, 0, &out);
  if (status != LIPI_OK) {
    fprintf(stderr, "%s\n", lipi_status_message(status));
    return 1;
  }
  puts(out.data); // नमस्ते
  lipi_buffer_free(&out);
}
```

Give the same `lipi_buffer` to many calls: its memory is used again. `lipi_script_from_name("hindi")` is the script of a name, language or alias. Options are flags, combined with `|` (`LIPI_OPT_...`).

```cpp
#include <lipilekhika.hpp>

std::string text = lipilekhika::transliterate("namaste", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI);
```

### Typing

```c
lipi_typing *typing;
lipi_typing_diff diff;
lipi_typing_new(LIPI_SCRIPT_DEVANAGARI, NULL, &typing);
lipi_typing_key(typing, 'k', &diff); // insert "क्"
lipi_typing_key(typing, 'i', &diff); // delete 1 character, insert "ि"
lipi_typing_free(typing);
```

Delete `diff.delete_count` characters before the caret, then insert `diff.add_text` (`add_len` bytes, not NUL-terminated). Everything else is in [`lipilekhika.h`](./include/lipilekhika.h).

## Memory and threads

- The data of a script is read on its first use and kept (a few KB each). `lipi_cleanup` frees all of it.
- Functions can be called from several threads, as long as they do not share a `lipi_buffer` or `lipi_typing`.
- Other allocation functions: compile with `LIPI_MALLOC`, `LIPI_REALLOC` and `LIPI_FREE` defined (all three). Without a clock: `LIPI_NO_CLOCK`.

## Development

See [CONTRIBUTING.md](../../CONTRIBUTING.md#c-package-packagesc).
