#include "guard_alloc.h"

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <unordered_map>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <signal.h>
#include <sys/mman.h>
#include <unistd.h>
#if !defined(MAP_ANONYMOUS)
#define MAP_ANONYMOUS MAP_ANON
#endif
#endif

namespace {

constexpr unsigned char NEW = 0xAA, AROUND = 0xCD;

struct Block {
  unsigned char *pages;
  /** without the page that can not be accessed */
  std::size_t pages_size;
  std::size_t size;
  bool is_freed;
};

std::mutex mutex;
std::unordered_map<void *, Block> blocks;
std::size_t live_blocks = 0;
long allocations_left = -1;
bool has_failed = false;

[[noreturn]] void fail(const char *message) {
  std::fprintf(stderr, "guard: %s\n", message);
  std::fflush(stderr);
  std::_Exit(1);
}

std::size_t page_size() {
#ifdef _WIN32
  SYSTEM_INFO info;
  GetSystemInfo(&info);
  return info.dwPageSize;
#else
  return static_cast<std::size_t>(sysconf(_SC_PAGESIZE));
#endif
}

unsigned char *map_pages(std::size_t size) {
#ifdef _WIN32
  void *pages = VirtualAlloc(nullptr, size, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
  if (pages == nullptr) fail("no memory for the test");
#else
  void *pages = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (pages == MAP_FAILED) fail("no memory for the test");
#endif
  return static_cast<unsigned char *>(pages);
}

/** Every access to them crashes from now on, and no other block gets their addresses */
void forbid_pages(unsigned char *pages, std::size_t size) {
#ifdef _WIN32
  DWORD before;
  if (!VirtualProtect(pages, size, PAGE_NOACCESS, &before)) fail("VirtualProtect");
#else
  /* (mapped again: the memory itself is given back) */
  if (mmap(pages, size, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0) == MAP_FAILED)
    fail("mmap");
#endif
}

void *allocate(std::size_t size, std::size_t align) {
  static const std::size_t PAGE = page_size();
  std::size_t used = (size + align - 1) / align * align;
  /* (there is always something before the block) */
  std::size_t pages_size = (used + 16 + PAGE - 1) / PAGE * PAGE;
  unsigned char *pages = map_pages(pages_size + PAGE);
  forbid_pages(pages + pages_size, PAGE);
  std::memset(pages, AROUND, pages_size);
  unsigned char *block = pages + pages_size - used;
  std::memset(block, NEW, size);
  blocks[block] = {pages, pages_size, size, false};
  live_blocks++;
  return block;
}

void release(void *pointer) {
  auto found = blocks.find(pointer);
  if (found == blocks.end()) fail("what is freed is not a block");
  Block &block = found->second;
  if (block.is_freed) fail("a block is freed twice");
  unsigned char *start = static_cast<unsigned char *>(pointer);
  for (unsigned char *at = block.pages; at < start; at++)
    if (*at != AROUND) fail("something was written before a block");
  for (unsigned char *at = start + block.size; at < block.pages + block.pages_size; at++)
    if (*at != AROUND) fail("something was written after a block");
  forbid_pages(block.pages, block.pages_size);
  block.is_freed = true;
  live_blocks--;
}

/** Whether this allocation is the one that fails */
bool is_out_of_memory() {
  if (allocations_left < 0) return false;
  if (allocations_left-- > 0) return false;
  has_failed = true;
  return true;
}

} // namespace

std::size_t guard_chunk_size = 8192;

void *guard_malloc(std::size_t size) {
  std::lock_guard<std::mutex> lock(mutex);
  return is_out_of_memory() ? nullptr : allocate(size, 8);
}

void *guard_realloc(void *block, std::size_t size) {
  std::lock_guard<std::mutex> lock(mutex);
  if (is_out_of_memory()) return nullptr;
  void *moved = allocate(size, 8);
  if (block != nullptr) {
    auto found = blocks.find(block);
    if (found == blocks.end() || found->second.is_freed) fail("what is moved is not a block");
    std::size_t before = found->second.size;
    std::memcpy(moved, block, before < size ? before : size);
    release(block);
  }
  return moved;
}

void guard_free(void *block) {
  if (block == nullptr) return;
  std::lock_guard<std::mutex> lock(mutex);
  release(block);
}

char *guard_copy(const void *bytes, std::size_t size) {
  std::lock_guard<std::mutex> lock(mutex);
  void *copy = allocate(size, 1);
  if (size > 0) std::memcpy(copy, bytes, size);
  return static_cast<char *>(copy);
}

void guard_fail_after(long count) {
  std::lock_guard<std::mutex> lock(mutex);
  allocations_left = count;
  if (count >= 0) has_failed = false;
}

int guard_has_failed(void) {
  std::lock_guard<std::mutex> lock(mutex);
  return has_failed;
}

std::size_t guard_live_blocks(void) {
  std::lock_guard<std::mutex> lock(mutex);
  return live_blocks;
}

#ifdef _WIN32
static LONG WINAPI on_bad_access(EXCEPTION_POINTERS *) { fail("bad access"); }
void guard_catch_bad_access(void) { SetUnhandledExceptionFilter(on_bad_access); }
#else
static void on_bad_access(int) {
  /* (only what is allowed in a signal handler) */
  static const char MESSAGE[] = "guard: bad access\n";
  ssize_t written = write(2, MESSAGE, sizeof(MESSAGE) - 1);
  _exit(written > 0 ? 1 : 2);
}
void guard_catch_bad_access(void) {
  signal(SIGSEGV, on_bad_access);
  signal(SIGBUS, on_bad_access);
}
#endif
