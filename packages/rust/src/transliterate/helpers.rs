use crate::ScriptListEnum;
use crate::script_data::{KramaMeta, ListKind, ListMeta, ScriptData};
use alloc::borrow::{Cow, ToOwned};
use alloc::string::String;
use alloc::vec::Vec;
use core::fmt;
use core::ops::Range;

impl ScriptData {
    #[allow(dead_code)]
    pub fn krama_text_or_null(&self, idx: i16) -> Option<&str> {
        if idx < 0 {
            return None;
        }
        let idx = idx as usize;
        (idx < self.krama_meta.len()).then(|| self.krama_text_of_index(idx))
    }

    #[inline(always)]
    pub fn krama_text_or_empty(&self, idx: i16) -> &str {
        if idx < 0 {
            return "";
        }
        self.krama_text_of_index(idx as usize)
    }

    #[inline(always)]
    pub fn krama_text_of_index(&self, idx: usize) -> &str {
        match self.krama_meta.get(idx) {
            Some(meta) => {
                let start = meta.text_offset();
                let end = start + meta.text_len();
                // SAFETY: `krama_meta` and `krama_text_blob` come from one `lipi_data.bin`, whose
                // load checked every krama text to be in bounds and on char boundaries.
                unsafe { self.krama_text_blob.get_unchecked(start..end) }
            }
            None => "",
        }
    }

    #[inline(always)]
    pub fn krama_meta_of(&self, idx: usize) -> KramaMeta {
        self.krama_meta.get(idx).copied().unwrap_or_default()
    }

    #[inline(always)]
    pub fn krama_list_meta_of_index(&self, idx: usize) -> ListMeta {
        self.krama_meta
            .get(idx)
            .map_or(ListMeta::EMPTY, |m| m.list_meta())
    }

    #[inline(always)]
    pub fn krama_list_meta(&self, idx: i16) -> ListMeta {
        if idx < 0 {
            ListMeta::EMPTY
        } else {
            self.krama_list_meta_of_index(idx as usize)
        }
    }

    #[inline(always)]
    pub fn krama_kind(&self, idx: i16) -> Option<ListKind> {
        if idx < 0 {
            None
        } else {
            self.krama_meta.get(idx as usize).and_then(|m| m.kind())
        }
    }

    #[inline(always)]
    pub fn krama_is_halant(&self, idx: i16) -> bool {
        if idx < 0 {
            false
        } else {
            self.krama_meta
                .get(idx as usize)
                .is_some_and(|m| m.is_halant())
        }
    }

    #[inline(always)]
    pub fn list_meta_of(&self, list_ref: i16) -> ListMeta {
        if list_ref < 0 {
            ListMeta::EMPTY
        } else {
            self.list_meta
                .get(list_ref as usize)
                .copied()
                .unwrap_or(ListMeta::EMPTY)
        }
    }
}

#[cold]
#[inline(never)]
fn push_str_fallback(buf: &mut String, s: &str) {
    buf.push_str(s);
}

/// Fast unchecked UTF-8 single-character decoder returning `(ch, byte_len)`.
///
/// # Safety
/// `pos < bytes.len()` and `bytes[pos..]` must start at a valid UTF-8 character boundary
/// within a valid UTF-8 `&str`.
#[inline(always)]
pub(crate) unsafe fn decode_utf8_unchecked(bytes: &[u8], pos: usize) -> (char, usize) {
    let b0 = unsafe { *bytes.get_unchecked(pos) };
    if b0 < 0x80 {
        (b0 as char, 1)
    } else if b0 < 0xE0 {
        let b1 = unsafe { *bytes.get_unchecked(pos + 1) };
        let cp = (((b0 & 0x1F) as u32) << 6) | ((b1 & 0x3F) as u32);
        (unsafe { char::from_u32_unchecked(cp) }, 2)
    } else if b0 < 0xF0 {
        let b1 = unsafe { *bytes.get_unchecked(pos + 1) };
        let b2 = unsafe { *bytes.get_unchecked(pos + 2) };
        let cp = (((b0 & 0x0F) as u32) << 12) | (((b1 & 0x3F) as u32) << 6) | ((b2 & 0x3F) as u32);
        (unsafe { char::from_u32_unchecked(cp) }, 3)
    } else {
        let b1 = unsafe { *bytes.get_unchecked(pos + 1) };
        let b2 = unsafe { *bytes.get_unchecked(pos + 2) };
        let b3 = unsafe { *bytes.get_unchecked(pos + 3) };
        let cp = (((b0 & 0x07) as u32) << 18)
            | (((b1 & 0x3F) as u32) << 12)
            | (((b2 & 0x3F) as u32) << 6)
            | ((b3 & 0x3F) as u32);
        (unsafe { char::from_u32_unchecked(cp) }, 4)
    }
}

/// [`decode_utf8_unchecked`] for Brahmic input: the 3-byte `0xE0` lead (U+0800..=U+0FFF, the
/// blocks of Devanagari, Bengali, Gurmukhi, Gujarati, Odia, Tamil, Telugu, Kannada, Malayalam
/// and Sinhala) is checked first.
///
/// # Safety
/// Same contract as [`decode_utf8_unchecked`].
#[inline(always)]
pub(crate) unsafe fn decode_utf8_brahmic_unchecked(bytes: &[u8], pos: usize) -> (char, usize) {
    let b0 = unsafe { *bytes.get_unchecked(pos) };
    if b0 == 0xE0 {
        // valid UTF-8: `0xE0` starts a 3-byte sequence of U+0800..=U+0FFF
        let b1 = unsafe { *bytes.get_unchecked(pos + 1) };
        let b2 = unsafe { *bytes.get_unchecked(pos + 2) };
        let cp = (((b1 & 0x3F) as u32) << 6) | ((b2 & 0x3F) as u32);
        return (unsafe { char::from_u32_unchecked(cp) }, 3);
    }
    unsafe { decode_utf8_unchecked(bytes, pos) }
}

/// Length of the common byte prefix of `a` and `b`, compared 8 bytes at a time.
#[inline]
pub(crate) fn common_prefix_len(a: &[u8], b: &[u8]) -> usize {
    let n = a.len().min(b.len());
    let mut i = 0;
    while i + 8 <= n {
        // (little-endian load: the lowest differing byte is the first one in memory)
        let x = u64::from_le_bytes(a[i..i + 8].try_into().unwrap());
        let y = u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
        let diff = x ^ y;
        if diff != 0 {
            return i + (diff.trailing_zeros() >> 3) as usize;
        }
        i += 8;
    }
    while i < n && a[i] == b[i] {
        i += 1;
    }
    i
}

/// Fast 8-byte unaligned copy of a `KramaMeta`'s text from `krama_text_blob` into `buf`.
///
/// Covers `0..=8` byte krama outputs (99.5%+ of all scripts, including empty inherent-vowel
/// matras) with a single `u64` load + store when spare capacity permits, falling back otherwise.
#[inline(always)]
pub(crate) fn push_krama_meta_fast(buf: &mut String, blob: &str, meta: KramaMeta) {
    let len = meta.text_len();
    if len <= 8 && buf.capacity() - buf.len() >= 8 {
        // SAFETY:
        // - the load of `lipi_data.bin` checked `text_offset + 8 <= blob.len()` for every
        //   krama (`blob` ends with 8 NUL bytes), so the 8-byte read is in bounds of `blob`.
        // - `buf.capacity() - buf.len() >= 8`, so writing 8 bytes at `dst` is in-bounds.
        // - `set_len(old_len + len)` exposes only the exact `len` valid UTF-8 bytes.
        unsafe {
            let src = blob.as_ptr().add(meta.text_offset());
            let vec = buf.as_mut_vec();
            let old_len = vec.len();
            let dst = vec.as_mut_ptr().add(old_len);
            let word = core::ptr::read_unaligned(src as *const u64);
            core::ptr::write_unaligned(dst as *mut u64, word);
            vec.set_len(old_len + len);
        }
        return;
    }
    if len == 0 {
        return;
    }
    let start = meta.text_offset();
    // SAFETY: checked at load: `start..start + len` is in bounds and on char boundaries.
    let s = unsafe { blob.get_unchecked(start..start + len) };
    push_str_fallback(buf, s);
}

#[inline(always)]
pub(crate) fn push_krama_index_fast(buf: &mut String, script_data: &ScriptData, idx: usize) {
    if let Some(&meta) = script_data.krama_meta.get(idx) {
        push_krama_meta_fast(buf, script_data.krama_text_blob, meta);
    }
}

/// `String::push_str` specialised for the 1..=16 byte pieces that make up almost all
/// transliteration output: overlapping fixed-size copies lower to a couple of unaligned
/// moves instead of a call into libc `memcpy`.
#[inline(always)]
pub(crate) fn push_str_small(buf: &mut String, s: &str) {
    let len = s.len();
    if len == 0 {
        return;
    }
    if len > 16 || buf.capacity() - buf.len() < len {
        push_str_fallback(buf, s);
        return;
    }
    // SAFETY: `buf.capacity() - buf.len() >= len` and `1 <= len <= 16`.
    // Every read below stays within `s` (each fixed-size window starts at 0 or ends at
    // `len`, and is only used when `len` covers it), and the destination windows mirror
    // the source windows, so exactly the bytes `dst[0..len]` are written with `s`'s bytes.
    // `s` is valid UTF-8, so the resulting `String` contents stay valid UTF-8.
    unsafe {
        let vec = buf.as_mut_vec();
        let old_len = vec.len();
        let src = s.as_ptr();
        let dst = vec.as_mut_ptr().add(old_len);
        #[cfg(target_arch = "wasm32")]
        {
            // On wasm32 with bulk-memory, `copy_nonoverlapping` lowers to a single `memory.copy`
            // instruction instead of a 3-way overlapping load/store ladder inlined at every site.
            core::ptr::copy_nonoverlapping(src, dst, len);
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            if len >= 8 {
                let head = core::ptr::read_unaligned(src as *const u64);
                let tail = core::ptr::read_unaligned(src.add(len - 8) as *const u64);
                core::ptr::write_unaligned(dst as *mut u64, head);
                core::ptr::write_unaligned(dst.add(len - 8) as *mut u64, tail);
            } else if len >= 4 {
                let head = core::ptr::read_unaligned(src as *const u32);
                let tail = core::ptr::read_unaligned(src.add(len - 4) as *const u32);
                core::ptr::write_unaligned(dst as *mut u32, head);
                core::ptr::write_unaligned(dst.add(len - 4) as *mut u32, tail);
            } else {
                *dst = *src;
                *dst.add(len / 2) = *src.add(len / 2);
                *dst.add(len - 1) = *src.add(len - 1);
            }
        }
        vec.set_len(old_len + len);
    }
}

/// Custom struct to construct output string.
///
/// Uses a contiguous `String` buffer with piece boundary offsets for O(1)
/// piece-level access while avoiding per-piece heap allocations.
pub struct ResultStringBuilder {
    buf: String,
    /// Byte offsets marking the start of each "piece" within `buf`.
    offsets: Vec<usize>,
    /// Most transliterations only append to the output. Avoid maintaining and
    /// allocating the piece index unless a custom rule can rewrite prior output.
    /// This avoids keeping track of offsets for most cases
    track_pieces: bool,
}

impl ResultStringBuilder {
    #[allow(dead_code)]
    pub fn new(capacity: usize, track_pieces: bool) -> Self {
        Self::new_in(String::new(), capacity, track_pieces)
    }

    /// Like [`Self::new`], but reuses `buf`'s allocation (its contents are discarded).
    pub fn new_in(mut buf: String, capacity: usize, track_pieces: bool) -> Self {
        if buf.capacity() == 0 {
            // nothing to reuse: allocate exactly, skipping `reserve`'s growth logic
            buf = String::with_capacity(capacity);
        } else {
            buf.clear();
            buf.reserve(capacity);
        }
        ResultStringBuilder {
            buf,
            // Mostly we will be delaing with 3 byte per character so this allocation seems optimum
            offsets: if track_pieces {
                Vec::with_capacity(capacity / 3)
            } else {
                Vec::new()
            },
            track_pieces,
        }
    }

    /// Consume the builder without copying its contiguous output buffer.
    #[inline]
    pub fn into_string(self) -> String {
        self.buf
    }

    /// Returns the byte range for the i-th piece.
    #[inline]
    fn piece_range(&self, i: usize) -> Range<usize> {
        let start = self.offsets[i];
        let end = *self.offsets.get(i + 1).unwrap_or(&self.buf.len());
        start..end
    }

    #[inline(always)]
    pub fn emit(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.track_pieces {
            self.offsets.push(self.buf.len());
        }
        push_str_small(&mut self.buf, text);
    }
    /// Emit a single character without heap-allocating a String.
    #[inline(always)]
    pub fn emit_char(&mut self, c: char) {
        if self.track_pieces {
            self.offsets.push(self.buf.len());
        }
        self.buf.push(c);
    }
    pub fn emit_pieces(&mut self, pieces: &[impl AsRef<str>]) {
        for p in pieces {
            self.emit(p.as_ref());
        }
    }
    pub fn last_piece(&self) -> Option<&str> {
        if self.offsets.is_empty() {
            return None;
        }
        let i = self.offsets.len() - 1;
        self.buf.get(self.piece_range(i))
    }
    pub fn last_char(&self) -> Option<char> {
        self.buf.chars().next_back()
    }
    pub fn pop_last_char(&mut self) -> Option<char> {
        let c = self.buf.pop()?;
        // If popping made the last piece empty, remove its offset
        if let Some(&last_off) = self.offsets.last()
            && last_off >= self.buf.len()
            && last_off > 0
        {
            self.offsets.pop();
        }
        Some(c)
    }
    pub fn rewrite_tail_pieces<S: AsRef<str>>(&mut self, count: usize, new_pieces: &[S]) {
        let piece_count = self.offsets.len();
        let start = piece_count.saturating_sub(count);
        // Truncate buffer to the start of the removed region
        let buf_start = if start < self.offsets.len() {
            self.offsets[start]
        } else {
            self.buf.len()
        };
        self.buf.truncate(buf_start);
        self.offsets.truncate(start);
        for p in new_pieces {
            let p = p.as_ref();
            if !p.is_empty() {
                self.offsets.push(self.buf.len());
                self.buf.push_str(p);
            }
        }
    }

    pub fn with_last_char_moved_after(&mut self, before_pieces: &[&str], after_pieces: &[&str]) {
        let ch = self.pop_last_char();
        match ch {
            None => {
                self.emit_pieces(before_pieces);
                self.emit_pieces(after_pieces);
            }
            Some(c) => {
                self.emit_pieces(before_pieces);
                self.emit_char(c);
                self.emit_pieces(after_pieces);
            }
        }
    }

    /// index can be -ve
    pub fn peek_at(&self, index: isize) -> Option<&str> {
        let len = self.offsets.len() as isize;
        if len == 0 {
            return None;
        }

        let mut i = index;
        if i < 0 {
            i += len;
            if i < 0 {
                return None;
            }
        } else if i >= len {
            return None;
        }

        let idx = i as usize;
        self.buf.get(self.piece_range(idx))
    }

    pub fn rewrite_at(&mut self, index: isize, new_piece: &str) {
        let len = self.offsets.len() as isize;
        if len == 0 {
            return;
        }

        let mut i = index;
        if i < 0 {
            i += len;
            if i < 0 {
                return;
            }
        } else if i >= len {
            return;
        }

        let idx = i as usize;
        let range = self.piece_range(idx);
        let old_len = range.end - range.start;
        let new_len = new_piece.len();
        let diff = new_len as isize - old_len as isize;

        // SAFETY: `range` comes from `piece_range` (valid UTF-8 char boundaries in `self.buf`)
        // and `new_piece.as_bytes()` is valid UTF-8.
        unsafe {
            self.buf
                .as_mut_vec()
                .splice(range, new_piece.as_bytes().iter().copied());
        }

        // Adjust offsets for all pieces after the rewritten one
        for off in self.offsets.iter_mut().skip(idx + 1) {
            *off = (*off as isize + diff) as usize;
        }
    }
}

impl fmt::Display for ResultStringBuilder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.buf)
    }
}

pub type PrevContextItem<'a> = (Option<&'a str>, ListMeta);

pub const PREV_CONTEXT_MAX_LEN: usize = 3;

const KIND_MASK: u32 = 0x0F;
const VYANJANA_TAG: u32 = ListKind::Vyanjana as u32;
const MATRA_TAG: u32 = ListKind::Matra as u32;
const NUQTA_BIT: u32 = 0x10;

/// Fixed-size sliding window over the last `PREV_CONTEXT_MAX_LEN` context items,
/// packed into a 3-byte shift register (`state`: lowest byte = -1, byte 1 = -2, byte 2 = -3).
///
/// Each byte holds:
/// - bits 0..3: `ListKind` tag (0 = None, 1 = Anya, 2 = Vyanjana, 3 = Matra, 4 = Svara)
/// - bit 4 (`NUQTA_BIT`): whether the item's text equaled `brahmic_nuqta`
#[derive(Debug, Clone, Copy, Default)]
pub struct PrevContextBuilder {
    state: u32,
    len: u8,
}

impl PrevContextBuilder {
    #[inline(always)]
    pub fn new() -> PrevContextBuilder {
        PrevContextBuilder { state: 0, len: 0 }
    }

    #[inline(always)]
    pub fn clear(&mut self) {
        self.state = 0;
        self.len = 0;
    }

    #[inline(always)]
    pub fn length(&self) -> usize {
        self.len as usize
    }

    /// True if `-1` is `Vyanjana`.
    #[inline(always)]
    pub fn last_is_vyanjana(&self) -> bool {
        (self.state & KIND_MASK) == VYANJANA_TAG
    }

    /// True if `-1` is `Vyanjana`, OR (`-2` is `Vyanjana` and `-1` is `nuqta`).
    #[inline(always)]
    pub fn ends_with_vyanjana(&self) -> bool {
        let s = self.state;
        (s & KIND_MASK) == VYANJANA_TAG
            || (s & ((KIND_MASK << 8) | NUQTA_BIT)) == ((VYANJANA_TAG << 8) | NUQTA_BIT)
    }

    /// Clears the context if it ends with `Vyanjana + Matra` or `Vyanjana + Nuqta + Matra`.
    #[inline(always)]
    pub fn clear_if_vyanjana_matra(&mut self) {
        let s = self.state;
        if (s & ((KIND_MASK << 8) | KIND_MASK)) == ((VYANJANA_TAG << 8) | MATRA_TAG)
            || (s & ((KIND_MASK << 16) | (NUQTA_BIT << 8) | KIND_MASK))
                == ((VYANJANA_TAG << 16) | (NUQTA_BIT << 8) | MATRA_TAG)
        {
            self.clear();
        }
    }

    /// Push a new context item, enforcing the max length and skipping empty/None text.
    #[inline(always)]
    pub fn push(&mut self, text: Option<&str>, kind: Option<ListKind>, is_nuqta: bool) {
        if text.is_none_or(|s| s.is_empty()) {
            return;
        }
        let tag = kind.map_or(0u32, |k| k as u32) | ((is_nuqta as u32) << 4);
        self.state = ((self.state << 8) & 0x00FF_FFFF) | tag;
        if (self.len as usize) < PREV_CONTEXT_MAX_LEN {
            self.len += 1;
        }
    }
}

pub struct InputTextCursor<'a> {
    /// Pre-computed character table with byte offsets for O(1) indexed access.
    chars: Vec<(char, usize)>,
    text: &'a str,
    pos: usize,
}

// pub struct InputCursor {
//   pub ch: String,
//   // no cp(codepoint) or width needed here in rust
// }
// ^ No need for InputCursor here in the rust implementation

impl<'a> InputTextCursor<'a> {
    #[allow(dead_code)]
    pub fn new(text: &'a str) -> InputTextCursor<'a> {
        Self::new_in(text, Vec::new())
    }

    /// Like [`Self::new`], but reuses `chars`' allocation (its contents are discarded).
    /// Get the buffer back with [`Self::into_buffer`].
    pub fn new_in(text: &'a str, mut chars: Vec<(char, usize)>) -> InputTextCursor<'a> {
        // text.len() is an upper bound for char count; after this, capacity >= text.len() + 1
        if chars.capacity() == 0 {
            chars = Vec::with_capacity(text.len() + 1);
        } else {
            chars.clear();
            chars.reserve(text.len() + 1);
        }

        let dst = chars.spare_capacity_mut().as_mut_ptr();
        let mut len = 0;
        for (byte_idx, ch) in text.char_indices() {
            // SAFETY: a str has at most `text.len()` chars, so `len < text.len() + 1 <= capacity`.
            unsafe {
                dst.add(len)
                    .write(core::mem::MaybeUninit::new((ch, byte_idx)))
            };
            len += 1;
        }
        // SAFETY: `len <= text.len() < capacity`; all `len + 1` slots are now initialized.
        unsafe {
            dst.add(len)
                .write(core::mem::MaybeUninit::new(('\0', text.len())));
            chars.set_len(len + 1);
        }
        // ^ the trailing sentinel is needed for the last character to be accessible via the `peek_at` method
        // stores the char offsets

        InputTextCursor {
            text,
            chars,
            pos: 0,
        }
    }

    /// Takes the char-table buffer for reuse, leaving the cursor empty.
    pub fn take_buffer(&mut self) -> Vec<(char, usize)> {
        core::mem::take(&mut self.chars)
    }

    pub fn pos(&self) -> usize {
        self.pos
    }

    pub fn char_count(&self) -> usize {
        self.chars.len().saturating_sub(1)
    }

    /// Returns the character at the given index without heap allocation.
    pub fn peek_at(&self, index_units: usize) -> Option<char> {
        self.chars.get(index_units).map(|(ch, _)| *ch)
    }

    pub fn peek(&self) -> Option<char> {
        self.peek_at(self.pos)
    }

    #[allow(dead_code)]
    pub fn peek_at_offset_units(&self, offset_units: usize) -> Option<char> {
        self.peek_at(self.pos + offset_units)
    }

    /// Peek and return as a String (for APIs that need &str).
    /// Only call when you actually need the String form.
    pub fn peek_at_str(&self, index_units: usize) -> Option<&'a str> {
        // by using character offsets and slice of text we avoid unnecessary string allocations
        let start = self.chars.get(index_units).map(|(_, byte_idx)| *byte_idx)?;
        let end = self
            .chars
            .get(index_units + 1)
            .map(|(_, byte_idx)| *byte_idx)?;
        // SAFETY: every offset in `chars` comes from `char_indices` (or is `text.len()`),
        // so both ends are char boundaries of `text`, and `start <= end` as offsets
        // are strictly increasing.
        Some(unsafe { self.text.get_unchecked(start..end) })
    }

    /// units here is for char (and not bytes)
    /// in TS version `units` is byte index for utf-16 encoding used by js
    /// rust stores as utf-8 but has methods to access nth char or substring (char_substring)
    pub fn advance(&mut self, units: usize) {
        self.pos += units;
    }

    pub fn slice(&self, start: usize, end: usize) -> Option<&'a str> {
        if start > end || end > self.char_count() {
            return None;
        }
        let start_byte = self.chars.get(start).map(|(_, byte_idx)| *byte_idx)?;
        let end_byte = self.chars.get(end).map(|(_, byte_idx)| *byte_idx)?;
        // SAFETY: offsets in `chars` are char boundaries of `text` (see `peek_at_str`),
        // and `start <= end` was checked above so `start_byte <= end_byte`.
        Some(unsafe { self.text.get_unchecked(start_byte..end_byte) })
    }
}

/// Result type for `match_prev_krama_sequence`
pub struct MatchPrevKramaSequenceResult {
    pub matched: bool,
    pub matched_len: usize,
}

impl ScriptData {
    /// Match a sequence of krama items against previous context.
    /// `peek_at` returns the text at a given index.
    /// `prev` contains krama indices as `i16`; negative values cause an immediate non-match.
    pub fn match_prev_krama_sequence<F, T>(
        &self,
        peek_at: F,
        anchor_index: isize,
        prev: &[i16],
    ) -> MatchPrevKramaSequenceResult
    where
        T: AsRef<str>,
        F: Fn(isize) -> Option<T>,
    {
        for i in 0..prev.len() {
            let Some(expected_krama_index) = prev.get(prev.len() - 1 - i) else {
                return MatchPrevKramaSequenceResult {
                    matched: false,
                    matched_len: 0,
                };
            };
            let info = match peek_at(anchor_index - i as isize) {
                Some(v) => v,
                None => {
                    return MatchPrevKramaSequenceResult {
                        matched: false,
                        matched_len: 0,
                    };
                }
            };

            let got_krama_index = self.krama_index_of_text(info.as_ref());
            match got_krama_index {
                Some(got) if got == *expected_krama_index as usize => {}
                _ => {
                    return MatchPrevKramaSequenceResult {
                        matched: false,
                        matched_len: 0,
                    };
                }
            }
        }

        MatchPrevKramaSequenceResult {
            matched: true,
            matched_len: prev.len(),
        }
    }

    pub fn replace_with_pieces(&self, replace_with: &[i16]) -> Vec<&str> {
        replace_with
            .iter()
            .map(|&k| self.krama_text_or_empty(k))
            .filter(|s| !s.is_empty())
            .collect()
    }
}
pub const TAMIL_EXTENDED_SUPERSCRIPT_NUMBERS: [char; 3] = ['²', '³', '⁴'];

#[inline]
pub fn is_ta_ext_superscript_tail(ch: Option<char>) -> bool {
    ch.is_some_and(|c| TAMIL_EXTENDED_SUPERSCRIPT_NUMBERS.contains(&c))
}

pub const VEDIC_SVARAS: [char; 4] = ['॒', '॑', '᳚', '᳛'];

#[inline]
pub fn is_vedic_svara_tail(ch: Option<char>) -> bool {
    ch.is_some_and(|c| VEDIC_SVARAS.contains(&c))
}

impl ResultStringBuilder {
    pub fn emit_pieces_with_reorder(
        &mut self,
        pieces: &[&str],
        halant: &str,
        should_reorder: bool,
    ) {
        if pieces.is_empty() {
            return;
        }
        if !should_reorder {
            self.emit_pieces(pieces);
            return;
        }

        let first_piece = pieces.first().copied().unwrap_or("");
        if first_piece.starts_with(halant) {
            let rest_first = first_piece.strip_prefix(halant).unwrap_or("");
            let mut after_pieces: Vec<&str> = Vec::new();
            if !rest_first.is_empty() {
                after_pieces.push(rest_first);
            }
            for &p in pieces.iter().skip(1) {
                after_pieces.push(p);
            }
            self.with_last_char_moved_after(&[halant], &after_pieces);
        } else {
            self.with_last_char_moved_after(pieces, &[]);
        }
    }
}

#[inline]
pub fn is_script_tamil_ext(var: &ScriptListEnum) -> bool {
    var == &ScriptListEnum::TamilExtended
}

const VEDIC_SVARAS_TYPING_SYMBOLS: [&str; 4] = ["_", "'''", "''", "'"];
const VEDIC_SVARAS_NORMAL_SYMBOLS: [&str; 4] = ["↓", "↑↑↑", "↑↑", "↑"];

/// Typing alias rules: Vedic svara input in Tamil-Extended.
///
/// `x` -> `kSh` (क्ष) is a key in the typing data of each script, so that its `k` does not join
/// the key before it. Normal has no typing data, there it is replaced in the input.
pub fn apply_typing_input_aliases<'a>(
    text: &'a str,
    to_script_name: &ScriptListEnum,
) -> Cow<'a, str> {
    if text.is_empty() {
        return Cow::Borrowed(text);
    }

    let needs_x = matches!(to_script_name, ScriptListEnum::Normal) && text.contains('x');
    let is_ta_ext = is_script_tamil_ext(to_script_name);

    // For Tamil-Extended check whether any vedic typing symbol is present.
    let needs_vedic = is_ta_ext && VEDIC_SVARAS_TYPING_SYMBOLS.iter().any(|s| text.contains(s));

    // Fast path: nothing to do, return the original slice without allocating.
    if !needs_x && !needs_vedic {
        return Cow::Borrowed(text);
    }

    // Single allocation: apply all replacements to one owned String.
    let mut result = if needs_x {
        text.replace('x', "kSh")
    } else {
        text.to_owned()
    };

    if needs_vedic {
        for (symbol, normal) in VEDIC_SVARAS_TYPING_SYMBOLS
            .iter()
            .zip(VEDIC_SVARAS_NORMAL_SYMBOLS.iter())
        {
            if result.contains(symbol) {
                result = result.replace(symbol, normal);
            }
        }
    }

    Cow::Owned(result)
}

/// ZERO WIDTH JOINER: asks for a conjunct / half form, eg. क्‍ष (shown as the half क्)
pub const ZWJ: char = '\u{200D}';
/// ZERO WIDTH NON-JOINER: asks for no conjunct, eg. क्‌ष (shown with the visible halant)
pub const ZWNJ: char = '\u{200C}';

/// A Combining Diacritical Mark (U+0300 - U+036F), the marks of decomposed Latin letters
/// (ā as a + U+0304, ḥ as h + U+0323)
#[inline]
pub fn is_latin_combining_mark(c: char) -> bool {
    ('\u{0300}'..='\u{036F}').contains(&c)
}

/// A char of a word: a letter (Unicode `Alphabetic`) or a Latin combining mark
pub fn is_word_char(c: char) -> bool {
    c.is_alphabetic() || is_latin_combining_mark(c)
}

/// The krama index of ॐ (`AUM`, the first krama key)
pub const OM_KRAMA_INDEX: i16 = 0;

/// The standard romanization schemes
pub fn is_standard_scheme(script: &ScriptListEnum) -> bool {
    matches!(
        script,
        ScriptListEnum::Slp1
            | ScriptListEnum::HarvardKyoto
            | ScriptListEnum::Itrans
            | ScriptListEnum::Iast
    )
}

/// These characters are copied as they are (they are not looked up in the script data)
#[inline]
pub fn is_skip_char(c: char) -> bool {
    matches!(
        c,
        ' ' | '\n' | '\r' | '\t' | ',' | '~' | '!' | '@' | '?' | '%'
    )
}

/// Compare a char with a &str without heap allocation.
#[inline]
pub fn char_eq_str(c: char, s: &str) -> bool {
    let mut buf = [0u8; 4];
    let encoded = c.encode_utf8(&mut buf);
    encoded == s
}

/// `text` followed by `tail` (eg the Tamil-Extended superscript looked up with a match)
pub fn with_tail(text: &str, tail: Option<char>) -> String {
    let mut s = String::with_capacity(text.len() + 4);
    s.push_str(text);
    if let Some(c) = tail {
        s.push(c);
    }
    s
}

/// A krama that is read as a whole: not empty, and no `-1` (prefix only) entry
#[inline]
pub fn is_fully_read_krama(krama: Option<&[i16]>) -> bool {
    krama.is_some_and(|krama| !krama.is_empty() && !krama.contains(&-1))
}

/// Emit the target-script text of each krama index directly (negative/missing entries
/// produce nothing), without first collecting the pieces into a buffer.
#[inline(always)]
pub fn emit_krama_pieces(
    result: &mut ResultStringBuilder,
    to_script_data: &ScriptData,
    krama: &[i16],
) {
    for &k in krama {
        if k >= 0 {
            result.emit(to_script_data.krama_text_or_empty(k));
        }
    }
}

impl ScriptData {
    /// Whether the character is a mAtrA (vowel sign) of the script
    #[inline]
    pub fn is_matra_char(&self, c: char) -> bool {
        self.krama_index_of_char(c)
            .and_then(|i| self.krama_meta.get(i))
            .and_then(|m| m.kind())
            .is_some_and(ListKind::is_matra)
    }
}

#[cfg(test)]
mod tests {
    use super::{InputTextCursor, push_str_small};
    use alloc::string::String;

    #[test]
    fn push_str_small_matches_push_str_for_all_lengths() {
        let source = "aक𑀓bखc²de॑fgहijklmnop";
        for start in 0..source.len() {
            for end in start..=source.len() {
                let Some(piece) = source.get(start..end) else {
                    continue;
                };
                for prefix in ["", "x", "नम"] {
                    let mut expected = String::from(prefix);
                    expected.push_str(piece);
                    let mut actual = String::from(prefix);
                    actual.shrink_to_fit();
                    push_str_small(&mut actual, piece);
                    assert_eq!(actual, expected);
                }
            }
        }
    }

    #[test]
    fn input_cursor_preserves_utf8_character_boundaries() {
        let cursor = InputTextCursor::new("aक𑀓");

        assert_eq!(cursor.char_count(), 3);
        assert_eq!(cursor.peek_at(0), Some('a'));
        assert_eq!(cursor.peek_at(1), Some('क'));
        assert_eq!(cursor.peek_at(2), Some('𑀓'));
        assert_eq!(cursor.peek_at_str(1), Some("क"));
        assert_eq!(cursor.slice(0, 3), Some("aक𑀓"));
        assert_eq!(cursor.slice(1, 3), Some("क𑀓"));
        assert_eq!(cursor.slice(2, 2), Some(""));
    }

    #[test]
    fn input_cursor_rejects_invalid_ranges() {
        let cursor = InputTextCursor::new("क");

        assert_eq!(cursor.peek_at_str(1), None);
        assert_eq!(cursor.slice(1, 0), None);
        assert_eq!(cursor.slice(0, 2), None);
    }

    #[test]
    fn input_cursor_handles_empty_text() {
        let cursor = InputTextCursor::new("");

        assert_eq!(cursor.char_count(), 0);
        assert_eq!(cursor.peek(), Some('\0'));
        assert_eq!(cursor.peek_at_str(0), None);
        assert_eq!(cursor.slice(0, 0), Some(""));
    }
}
