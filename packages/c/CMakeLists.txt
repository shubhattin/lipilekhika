cmake_minimum_required(VERSION 3.21)

# the version is in the public header only
file(STRINGS include/lipilekhika.h version_line REGEX "#define LIPI_VERSION ")
string(REGEX MATCH "[0-9]+\\.[0-9]+\\.[0-9]+" version "${version_line}")

project(
  lipilekhika
  VERSION ${version}
  DESCRIPTION "Transliteration for the Indian Brahmic scripts and their romanizations"
  HOMEPAGE_URL "https://lipilekhika.in"
  LANGUAGES C)

option(BUILD_SHARED_LIBS "Build a shared library" OFF)
# (off when another project adds this one, and the release has no tests)
set(is_dev OFF)
if(PROJECT_IS_TOP_LEVEL AND EXISTS ${CMAKE_CURRENT_SOURCE_DIR}/tests)
  set(is_dev ON)
endif()
option(LIPILEKHIKA_DEV "Build the tests and the benchmark (needs Bun and a C++ compiler)" ${is_dev})
option(LIPILEKHIKA_FUZZ "Build the fuzz test (needs Clang)" OFF)

# ---- The library ----

include(GNUInstallDirs)
include(CMakePackageConfigHelpers)

add_library(lipilekhika src/lipilekhika.c)
add_library(lipilekhika::lipilekhika ALIAS lipilekhika)
target_compile_features(lipilekhika PUBLIC c_std_11)
set_target_properties(
  lipilekhika
  PROPERTIES C_VISIBILITY_PRESET hidden
             POSITION_INDEPENDENT_CODE ON
             VERSION ${PROJECT_VERSION}
             SOVERSION ${PROJECT_VERSION_MAJOR})
target_include_directories(
  lipilekhika PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
                     $<INSTALL_INTERFACE:${CMAKE_INSTALL_INCLUDEDIR}>)
if(BUILD_SHARED_LIBS)
  target_compile_definitions(lipilekhika PUBLIC LIPI_SHARED PRIVATE LIPI_BUILDING)
endif()

# ---- find_package(lipilekhika) and pkg-config ----

install(TARGETS lipilekhika EXPORT lipilekhika-targets)
install(FILES include/lipilekhika.h include/lipilekhika_ids.h include/lipilekhika.hpp
        DESTINATION ${CMAKE_INSTALL_INCLUDEDIR})
set(CONFIG_DIR ${CMAKE_INSTALL_LIBDIR}/cmake/lipilekhika)
install(
  EXPORT lipilekhika-targets
  NAMESPACE lipilekhika::
  FILE lipilekhikaConfig.cmake
  DESTINATION ${CONFIG_DIR})
write_basic_package_version_file(lipilekhikaConfigVersion.cmake COMPATIBILITY SameMajorVersion)
install(FILES ${CMAKE_CURRENT_BINARY_DIR}/lipilekhikaConfigVersion.cmake
        DESTINATION ${CONFIG_DIR})
configure_file(cmake/lipilekhika.pc.in lipilekhika.pc @ONLY)
install(FILES ${CMAKE_CURRENT_BINARY_DIR}/lipilekhika.pc
        DESTINATION ${CMAKE_INSTALL_LIBDIR}/pkgconfig)

# ---- Fuzzing ----

if(LIPILEKHIKA_FUZZ)
  add_executable(lipi_fuzz tests/fuzz.c)
  target_link_libraries(lipi_fuzz PRIVATE lipilekhika)
  target_link_options(lipi_fuzz PRIVATE -fsanitize=fuzzer)
endif()

# ---- Tests and the benchmark ----

if(NOT LIPILEKHIKA_DEV)
  return()
endif()

enable_language(CXX)
enable_testing()
find_package(Threads REQUIRED)

if(MSVC)
  # (the tests have texts in UTF-8, and use fopen)
  add_compile_options(/W4 /utf-8 /wd4127)
  add_compile_definitions(_CRT_SECURE_NO_WARNINGS)
  target_compile_options(lipilekhika PRIVATE /W4 /wd4127)
else()
  add_compile_options(-Wall -Wextra)
  target_compile_options(lipilekhika PRIVATE -Wall -Wextra -Wpedantic -Wshadow)
endif()

add_executable(test_core tests/test_core.c)
target_include_directories(test_core PRIVATE include)
target_compile_features(test_core PRIVATE c_std_11)
add_executable(test_api tests/test_api.c)
target_link_libraries(test_api PRIVATE lipilekhika)
add_executable(test_cpp tests/test_cpp.cpp)
target_compile_features(test_cpp PRIVATE cxx_std_17)
target_link_libraries(test_cpp PRIVATE lipilekhika Threads::Threads)
# (with the library in it, its allocator is another one)
add_executable(test_memory tests/test_memory.cpp tests/guard_alloc.cpp tests/guarded_library.c)
target_include_directories(test_memory PRIVATE include)
target_compile_features(test_memory PRIVATE c_std_11 cxx_std_17)
target_link_libraries(test_memory PRIVATE Threads::Threads)
add_executable(bench bench/bench.c)
target_link_libraries(bench PRIVATE lipilekhika)

# The cases of test_data/ (YAML) are converted by Bun before the tests that read them. Each start of a
# name is a test of its own, so that `ctest -j` runs them at the same time.
set(CASES ${CMAKE_CURRENT_BINARY_DIR}/cases)
find_program(BUN bun REQUIRED)
add_test(NAME gen_cases COMMAND ${BUN} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/gen_test_cases.ts ${CASES})
set_tests_properties(gen_cases PROPERTIES FIXTURES_SETUP cases)
foreach(
  name
  data
  cases_transliteration
  cases_usual_loop
  cases_typing
  cases_checkpoints
  random_usual_loop
  usual_loop_custom_joiner
  random_utf16
  random_invalid_utf8
  random_typing
  random_typed_words
  typing
  failures)
  add_test(NAME ${name} COMMAND test_core ${CASES} ${name})
  set_tests_properties(${name} PROPERTIES FIXTURES_REQUIRED cases)
endforeach()
add_test(NAME api COMMAND test_api)
add_test(NAME cpp COMMAND test_cpp)
foreach(
  name
  all_pairs
  growing_output
  every_length
  data_blocks
  reused_buffer
  cut_texts
  invalid_utf8
  typing
  lists
  out_of_memory
  threads)
  add_test(NAME memory_${name} COMMAND test_memory memory_${name})
endforeach()
# the allocator of the memory tests finds what it is there for
foreach(
  name
  read_after
  write_after
  write_padding
  write_before
  use_after_free
  use_after_move
  double_free
  invalid_free
  typing_after_free
  text_without_end)
  add_test(NAME guard_finds_${name} COMMAND test_memory --violate ${name})
  set_tests_properties(guard_finds_${name} PROPERTIES PASS_REGULAR_EXPRESSION "guard: ")
endforeach()
