/* Character list builders for typing help tables and script comparisons. */
#ifndef LIPI_CHARS_H
#define LIPI_CHARS_H

#include "script_data.h"

typedef struct lipi_key_node {
  const char *key;
  struct lipi_key_node *next;
} lipi_key_node;

typedef struct lipi_keyed_char {
  lipi_str text;
  lipi_char_kind kind;
  lipi_key_node *first;
  lipi_key_node *last;
  size_t key_count;
} lipi_keyed_char;

static const char *lipi_copy_text(lipi_arena *arena, lipi_str text) {
  char *copy = (char *)lipi_arena_alloc(arena, text.len + 1);
  if (copy != NULL && text.len > 0) memcpy(copy, text.data, text.len);
  return copy;
}

static lipi_char_kind lipi_char_kind_of(lipi_kind kind) {
  return kind == LIPI_KIND_NONE ? LIPI_CHAR_ANYA : (lipi_char_kind)kind;
}

static void lipi_add_key(lipi_arena *arena, lipi_keyed_char *dst, const char *key) {
  lipi_key_node *node = (lipi_key_node *)lipi_arena_alloc(arena, sizeof(*node));
  if (node == NULL) return;
  node->key = key;
  if (dst->last == NULL) {
    dst->first = node;
  } else {
    dst->last->next = node;
  }
  dst->last = node;
  dst->key_count++;
}

/** Deduplicates entries sharing `(text, kind)` and appends them into `chars`. */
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
    for (const lipi_key_node *n = from[i].first; n != NULL; n = n->next) {
      const lipi_key_node *k = from[same].first;
      while (k != NULL && strcmp(k->key, n->key) != 0) k = k->next;
      if (k == NULL) lipi_add_key(arena, &from[same], n->key);
    }
  }
  for (size_t i = 0; i < merged; i++) {
    lipi_char *item = &chars->items[chars->count++];
    const char **keys = LIPI_ARENA_ARRAY(arena, const char *, from[i].key_count);
    if (keys == NULL) return;
    for (const lipi_key_node *n = from[i].first; n != NULL; n = n->next)
      keys[item->key_count++] = n->key;
    item->text = lipi_copy_text(arena, from[i].text);
    item->kind = from[i].kind;
    item->keys = keys;
  }
}

static lipi_str lipi_join_kramas(const lipi_script_data *data, lipi_arena *arena,
                                 lipi_kramas kramas) {
  size_t len = 0;
  for (size_t i = 0; i < kramas.len; i++) len += lipi_krama_text(data, kramas.items[i]).len;
  char *buf = (char *)lipi_arena_alloc(arena, len);
  if (buf == NULL) return LIPI_STR_EMPTY;
  size_t at = 0;
  for (size_t i = 0; i < kramas.len; i++) {
    lipi_str text = lipi_krama_text(data, kramas.items[i]);
    if (text.len > 0) memcpy(buf + at, text.data, text.len);
    at += text.len;
  }
  return lipi_str_of(buf, len);
}

static void lipi_collect_typing_chars(const lipi_script_data *data, const lipi_script_data *normal,
                                      const lipi_typing_map *tmap, lipi_arena *arena,
                                      lipi_chars *chars) {
  const lipi_map *map = &tmap->map;
  size_t max_count = LIPI_KRAMAS + map->count + tmap->custom_count;
  lipi_keyed_char *common = LIPI_ARENA_ARRAY(arena, lipi_keyed_char, max_count);
  chars->items = LIPI_ARENA_ARRAY(arena, lipi_char, max_count);
  if (common == NULL || chars->items == NULL) return;

  size_t common_count = LIPI_KRAMAS;
  lipi_keyed_char *specific = common + LIPI_KRAMAS + map->count;
  for (int i = 0; i < LIPI_KRAMAS; i++) {
    common[i].text = data->krama_texts[i];
    common[i].kind = lipi_char_kind_of(lipi_krama_kind(data, i));
  }
  for (size_t i = 0; i < tmap->custom_count; i++) {
    specific[i].text = tmap->customs[i].text;
    specific[i].kind = lipi_char_kind_of(tmap->customs[i].kind);
  }
  for (size_t i = 0; i < map->count; i++) {
    const lipi_entry *e = &map->entries[i];
    if (e->text.len == 0) continue;
    if (e->custom >= 0) {
      lipi_add_key(arena, &specific[e->custom], lipi_copy_text(arena, e->text));
    } else if (e->krama.len == 1) {
      if (e->krama.items[0] >= 0)
        lipi_add_key(arena, &common[e->krama.items[0]], lipi_copy_text(arena, e->text));
    } else if (e->krama.len > 1 && e->next_count == 0 && e->is_fully_read) {
      lipi_keyed_char *added = &common[common_count++];
      added->text = lipi_join_kramas(data, arena, e->krama);
      added->kind = lipi_char_kind_of(lipi_krama_kind(data, e->krama.items[e->krama.len - 1]));
      lipi_add_key(arena, added, lipi_copy_text(arena, e->text));
    }
  }
  /* Single-char keys handled directly via `Normal`'s krama table rather than the typing map. */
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
  lipi_merge_chars(arena, chars, specific, tmap->custom_count);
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
    const lipi_entry *e = &data->map.entries[i];
    if (e->text.len == 0 || !e->is_fully_read) continue;
    lipi_char *item = &chars->items[chars->count++];
    item->text = lipi_copy_text(arena, e->text);
    item->kind = LIPI_CHAR_ANYA;
  }
}

#endif
