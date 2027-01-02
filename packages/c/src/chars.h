/* The lists of the characters of a script, for typing helps and comparisons. */
#ifndef LIPI_CHARS_H
#define LIPI_CHARS_H

#include "script_data.h"

typedef struct lipi_key_node {
  const char *key;
  struct lipi_key_node *next;
} lipi_key_node;

/** A character while its keys are collected */
typedef struct lipi_keyed_char {
  lipi_str text;
  lipi_char_kind kind;
  lipi_key_node *first;
  lipi_key_node *last;
  size_t key_count;
} lipi_keyed_char;

/** (`NULL` if there is no memory) */
static const char *lipi_copy_text(lipi_arena *arena, lipi_str text) {
  char *copy = (char *)lipi_arena_alloc(arena, text.len + 1);
  if (copy != NULL && text.len > 0) memcpy(copy, text.data, text.len);
  return copy;
}

/** (no kind: anya) */
static lipi_char_kind lipi_char_kind_of(lipi_kind kind) {
  return kind == LIPI_KIND_NONE ? LIPI_CHAR_ANYA : (lipi_char_kind)kind;
}

static void lipi_add_key(lipi_arena *arena, lipi_keyed_char *to, const char *key) {
  lipi_key_node *node = (lipi_key_node *)lipi_arena_alloc(arena, sizeof(lipi_key_node));
  if (node == NULL) return;
  node->key = key;
  if (to->last == NULL) {
    to->first = node;
  } else {
    to->last->next = node;
  }
  to->last = node;
  to->key_count++;
}

/**
 * Adds the characters to the list, the ones with the same text and kind as one. A key whose character
 * the script lacks falls back to an empty text (`.a1` to the a1 mAtrA, which is the empty a mAtrA in
 * Devanagari), there is nothing to show for it. The context clearing `q` has no text either.
 */
static void lipi_merge_chars(lipi_arena *arena, lipi_chars *chars, lipi_keyed_char *from,
                             size_t count) {
  size_t merged = 0;
  for (size_t i = 0; i < count; i++) {
    if (from[i].text.len == 0 || from[i].key_count == 0) continue;
    size_t same = 0;
    while (same < merged &&
           (from[same].kind != from[i].kind || !lipi_str_eq(from[same].text, from[i].text))) {
      same++;
    }
    if (same == merged) {
      from[merged++] = from[i];
      continue;
    }
    for (const lipi_key_node *node = from[i].first; node != NULL; node = node->next) {
      const lipi_key_node *known = from[same].first;
      while (known != NULL && strcmp(known->key, node->key) != 0) known = known->next;
      if (known == NULL) lipi_add_key(arena, &from[same], node->key);
    }
  }
  for (size_t i = 0; i < merged; i++) {
    lipi_char *item = &chars->items[chars->count++];
    const char **keys = LIPI_ARENA_ARRAY(arena, const char *, from[i].key_count);
    if (keys == NULL) return;
    for (const lipi_key_node *node = from[i].first; node != NULL; node = node->next)
      keys[item->key_count++] = node->key;
    item->text = lipi_copy_text(arena, from[i].text);
    item->kind = from[i].kind;
    item->keys = keys;
  }
}

/** The texts of some kramas as one */
static lipi_str lipi_join_kramas(const lipi_script_data *data, lipi_arena *arena,
                                 lipi_kramas kramas) {
  size_t len = 0;
  for (size_t i = 0; i < kramas.len; i++) len += lipi_krama_text(data, kramas.items[i]).len;
  char *joined = (char *)lipi_arena_alloc(arena, len);
  if (joined == NULL) return lipi_str_of("", 0);
  size_t at = 0;
  for (size_t i = 0; i < kramas.len; i++) {
    lipi_str text = lipi_krama_text(data, kramas.items[i]);
    if (text.len > 0) memcpy(joined + at, text.data, text.len);
    at += text.len;
  }
  return lipi_str_of(joined, len);
}

static void lipi_collect_typing_chars(const lipi_script_data *data, const lipi_script_data *normal,
                                      const lipi_typing_map *typing_map, lipi_arena *arena,
                                      lipi_chars *chars) {
  const lipi_map *map = &typing_map->map;
  size_t max_count = LIPI_KRAMAS + map->count + typing_map->custom_count;
  lipi_keyed_char *common = LIPI_ARENA_ARRAY(arena, lipi_keyed_char, max_count);
  chars->items = LIPI_ARENA_ARRAY(arena, lipi_char, max_count);
  if (common == NULL || chars->items == NULL) return;
  size_t common_count = LIPI_KRAMAS;
  lipi_keyed_char *specific = common + LIPI_KRAMAS + map->count;
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    common[i].text = data->krama_texts[i];
    common[i].kind = lipi_char_kind_of(lipi_krama_kind(data, i));
  }
  for (size_t i = 0; i < typing_map->custom_count; i++) {
    specific[i].text = typing_map->customs[i].text;
    specific[i].kind = lipi_char_kind_of(typing_map->customs[i].kind);
  }
  for (size_t i = 0; i < map->count; i++) {
    const lipi_entry *entry = &map->entries[i];
    lipi_kramas kramas = entry->krama;
    if (entry->text.len == 0) continue;
    const char *key = lipi_copy_text(arena, entry->text);
    if (entry->custom >= 0) {
      lipi_add_key(arena, &specific[entry->custom], key);
    } else if (kramas.len == 1) {
      /* (one without a krama of its own is a prefix of longer keys which is a character too: `sh` -> श,
       * the start of `shh`) */
      if (kramas.items[0] >= 0) lipi_add_key(arena, &common[kramas.items[0]], key);
    } else if (kramas.len > 1 && entry->next_count == 0 && entry->is_fully_read) {
      /* A key of several krama (`x` -> क्ष). An intermediate typing state (`AU` of `AUM`) is not a key
       * of its own */
      lipi_keyed_char *added = &common[common_count++];
      added->text = lipi_join_kramas(data, arena, kramas);
      added->kind = lipi_char_kind_of(lipi_krama_kind(data, kramas.items[kramas.len - 1]));
      lipi_add_key(arena, added, key);
    }
  }
  /* the keys which are not in the typing map at all (`m` -> म), read by their code point */
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    lipi_str text = normal->krama_texts[i];
    uint32_t c = lipi_single_char(text);
    if (c != LIPI_END && lipi_krama_of_char(normal, c) == i &&
        lipi_map_find(map, text) == LIPI_NO_ENTRY) {
      lipi_add_key(arena, &common[i], lipi_copy_text(arena, text));
    }
  }
  if (arena->failed) return;
  lipi_merge_chars(arena, chars, common, common_count);
  chars->common_count = chars->count;
  lipi_merge_chars(arena, chars, specific, typing_map->custom_count);
}

static void lipi_collect_chars(const lipi_script_data *data, lipi_arena *arena, lipi_chars *chars) {
  chars->items = LIPI_ARENA_ARRAY(arena, lipi_char, LIPI_KRAMAS);
  if (chars->items == NULL) return;
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    chars->items[i].text = lipi_copy_text(arena, data->krama_texts[i]);
    chars->items[i].kind = lipi_char_kind_of(lipi_krama_kind(data, i));
  }
  chars->count = chars->common_count = LIPI_KRAMAS;
}

static void lipi_collect_input_texts(const lipi_script_data *data, lipi_arena *arena,
                                     lipi_chars *chars) {
  chars->items = LIPI_ARENA_ARRAY(arena, lipi_char, data->map.count);
  if (chars->items == NULL) return;
  for (size_t i = 0; i < data->map.count; i++) {
    const lipi_entry *entry = &data->map.entries[i];
    if (entry->text.len == 0 || !entry->is_fully_read) continue;
    lipi_char *item = &chars->items[chars->count++];
    item->text = lipi_copy_text(arena, entry->text);
    item->kind = LIPI_CHAR_ANYA;
  }
}

#endif
