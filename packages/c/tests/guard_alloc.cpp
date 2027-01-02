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

constexpr unsigned char FILL_NEW = 0xAA, FILL_CANARY = 0xCD;

struct Block {
  unsigned char *pages;
  std::size_t pages_size; /* excluding trailing guard page */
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
  if (pages == nullptr) fail("VirtualAlloc failed");
#else
  void *pages = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (pages == MAP_FAILED) fail("mmap failed");
#endif
  return static_cast<unsigned char *>(pages);
}

void forbid_pages(unsigned char *pages, std::size_t size) {
#ifdef _WIN32
  DWORD prev;
  if (!VirtualProtect(pages, size, PAGE_NOACCESS, &prev)) fail("VirtualProtect failed");
#else
  if (mmap(pages, size, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0) == MAP_FAILED)
    fail("mmap guard failed");
#endif
}

void *allocate(std::size_t size, std::size_t align) {
  static const std::size_t PAGE = page_size();
  std::size_t used = (size + align - 1) / align * align;
  std::size_t pages_size = (used + 16 + PAGE - 1) / PAGE * PAGE;
  unsigned char *pages = map_pages(pages_size + PAGE);
  forbid_pages(pages + pages_size, PAGE);
  std::memset(pages, FILL_CANARY, pages_size);
  unsigned char *block = pages + pages_size - used;
  std::memset(block, FILL_NEW, size);
  blocks[block] = {pages, pages_size, size, false};
  live_blocks++;
  return block;
}

void release(void *ptr) {
  auto it = blocks.find(ptr);
  if (it == blocks.end()) fail("free of unknown pointer");
  Block &b = it->second;
  if (b.is_freed) fail("double free");
  unsigned char *start = static_cast<unsigned char *>(ptr);
  for (unsigned char *p = b.pages; p < start; p++)
    if (*p != FILL_CANARY) fail("underflow before block");
  for (unsigned char *p = start + b.size; p < b.pages + b.pages_size; p++)
    if (*p != FILL_CANARY) fail("overflow in alignment padding");
  forbid_pages(b.pages, b.pages_size);
  b.is_freed = true;
  live_blocks--;
}

bool should_fail() {
  if (allocations_left < 0) return false;
  if (allocations_left-- > 0) return false;
  has_failed = true;
  return true;
}

} // namespace

std::size_t guard_chunk_size = 8192;

void *guard_malloc(std::size_t size) {
  std::lock_guard<std::mutex> lock(mutex);
  return should_fail() ? nullptr : allocate(size, 8);
}

void *guard_realloc(void *block, std::size_t size) {
  std::lock_guard<std::mutex> lock(mutex);
  if (should_fail()) return nullptr;
  void *moved = allocate(size, 8);
  if (block != nullptr) {
    auto it = blocks.find(block);
    if (it == blocks.end() || it->second.is_freed) fail("realloc of invalid block");
    std::size_t prev = it->second.size;
    std::memcpy(moved, block, prev < size ? prev : size);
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
  static const char MSG[] = "guard: bad access\n";
  ssize_t n = write(2, MSG, sizeof(MSG) - 1);
  _exit(n > 0 ? 1 : 2);
}
void guard_catch_bad_access(void) {
  signal(SIGSEGV, on_bad_access);
  signal(SIGBUS, on_bad_access);
}
#endif
