package transliterate

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

func kramaTextOrEmpty(s *scriptdata.ScriptData, idx int) string {
	if idx < 0 || idx >= len(s.KramaTextArr) {
		return ""
	}
	return s.KramaTextArr[idx].Text
}

func kramaIndexOfText(s *scriptdata.ScriptData, text string) int {
	if idx, ok := s.KramaTextLookup[text]; ok {
		return idx
	}
	return -1
}

// kramaIndexOfChar is kramaIndexOfText for a single rune (no string needed).
func kramaIndexOfChar(s *scriptdata.ScriptData, r rune) int {
	return s.KramaTextCharLookup.Get(r)
}

// kramaListMeta returns the ListMeta (kind + linked matra index) of krama_text_arr[kramaIdx].
func kramaListMeta(s *scriptdata.ScriptData, kramaIdx int) scriptdata.ListMeta {
	if kramaIdx < 0 || kramaIdx >= len(s.KramaMeta) {
		return scriptdata.ListMetaEmpty
	}
	km := s.KramaMeta[kramaIdx]
	return scriptdata.ListMeta{Kind: km.Kind, MatraKramaIdx: km.MatraKramaIdx}
}

func kramaKind(s *scriptdata.ScriptData, kramaIdx int) scriptdata.ListKind {
	if kramaIdx < 0 || kramaIdx >= len(s.KramaMeta) {
		return scriptdata.ListKindNone
	}
	return s.KramaMeta[kramaIdx].Kind
}

// resultStringBuilder constructs the output string.
//
// Uses a contiguous byte buffer with piece boundary offsets for O(1) piece-level access
// while avoiding per-piece allocations.
type resultStringBuilder struct {
	buf []byte
	// Byte offsets marking the start of each "piece" within `buf`.
	offsets []int
	// Most transliterations only append to the output. Avoid maintaining the piece index
	// unless something (custom rules, sinhala conjunct halant) can rewrite prior output.
	trackPieces bool
}

// newResultStringBuilder reuses `buf`'s allocation (its contents are discarded).
func newResultStringBuilder(buf []byte, capacity int, trackPieces bool) resultStringBuilder {
	if cap(buf) < capacity {
		buf = make([]byte, 0, capacity)
	}
	r := resultStringBuilder{buf: buf[:0], trackPieces: trackPieces}
	if trackPieces {
		// mostly we will be dealing with 3 bytes per character
		r.offsets = make([]int, 0, capacity/3+1)
	}
	return r
}

func (r *resultStringBuilder) pieceRange(i int) (int, int) {
	start := r.offsets[i]
	end := len(r.buf)
	if i+1 < len(r.offsets) {
		end = r.offsets[i+1]
	}
	return start, end
}

func (r *resultStringBuilder) emit(text string) {
	if text == "" {
		return
	}
	if r.trackPieces {
		r.offsets = append(r.offsets, len(r.buf))
	}
	r.buf = append(r.buf, text...)
}

// emitRune emits a single character without allocating a string.
func (r *resultStringBuilder) emitRune(c rune) {
	if r.trackPieces {
		r.offsets = append(r.offsets, len(r.buf))
	}
	r.buf = utf8.AppendRune(r.buf, c)
}

func (r *resultStringBuilder) emitPieces(pieces []string) {
	for _, p := range pieces {
		r.emit(p)
	}
}

func (r *resultStringBuilder) lastPiece() (string, bool) {
	if len(r.offsets) == 0 {
		return "", false
	}
	start, end := r.pieceRange(len(r.offsets) - 1)
	return string(r.buf[start:end]), true
}

func (r *resultStringBuilder) lastChar() (rune, bool) {
	if len(r.buf) == 0 {
		return 0, false
	}
	c, _ := utf8.DecodeLastRune(r.buf)
	return c, true
}

func (r *resultStringBuilder) popLastChar() (rune, bool) {
	if len(r.buf) == 0 {
		return 0, false
	}
	c, size := utf8.DecodeLastRune(r.buf)
	r.buf = r.buf[:len(r.buf)-size]
	// If popping made the last piece empty, remove its offset
	if n := len(r.offsets); n > 0 {
		lastOff := r.offsets[n-1]
		if lastOff >= len(r.buf) && lastOff > 0 {
			r.offsets = r.offsets[:n-1]
		}
	}
	return c, true
}

func (r *resultStringBuilder) rewriteTailPieces(count int, newPieces []string) {
	start := len(r.offsets) - count
	if start < 0 {
		start = 0
	}
	// Truncate buffer to the start of the removed region
	bufStart := len(r.buf)
	if start < len(r.offsets) {
		bufStart = r.offsets[start]
	}
	r.buf = r.buf[:bufStart]
	r.offsets = r.offsets[:start]
	for _, p := range newPieces {
		if p != "" {
			r.offsets = append(r.offsets, len(r.buf))
			r.buf = append(r.buf, p...)
		}
	}
}

func (r *resultStringBuilder) withLastCharMovedAfter(beforePieces, afterPieces []string) {
	c, ok := r.popLastChar()
	r.emitPieces(beforePieces)
	if ok {
		r.emitRune(c)
	}
	r.emitPieces(afterPieces)
}

// peekAt returns the piece at `index` (index can be -ve).
func (r *resultStringBuilder) peekAt(index int) (string, bool) {
	n := len(r.offsets)
	if index < 0 {
		index += n
	}
	if index < 0 || index >= n {
		return "", false
	}
	start, end := r.pieceRange(index)
	return string(r.buf[start:end]), true
}

func (r *resultStringBuilder) rewriteAt(index int, newPiece string) {
	n := len(r.offsets)
	if index < 0 {
		index += n
	}
	if index < 0 || index >= n {
		return
	}
	start, end := r.pieceRange(index)
	diff := len(newPiece) - (end - start)

	tail := append([]byte(nil), r.buf[end:]...)
	r.buf = append(append(r.buf[:start], newPiece...), tail...)

	// Adjust offsets for all pieces after the rewritten one
	for i := index + 1; i < n; i++ {
		r.offsets[i] += diff
	}
}

func (r *resultStringBuilder) emitPiecesWithReorder(pieces []string, halant string, shouldReorder bool) {
	if len(pieces) == 0 {
		return
	}
	if !shouldReorder {
		r.emitPieces(pieces)
		return
	}
	first := pieces[0]
	if strings.HasPrefix(first, halant) {
		restFirst := first[len(halant):]
		afterPieces := make([]string, 0, len(pieces))
		if restFirst != "" {
			afterPieces = append(afterPieces, restFirst)
		}
		afterPieces = append(afterPieces, pieces[1:]...)
		r.withLastCharMovedAfter([]string{halant}, afterPieces)
	} else {
		r.withLastCharMovedAfter(pieces, nil)
	}
}

const (
	prevContextMaxLen = 3
	prevKindMask      = uint32(0x0F)
	prevVyanjanaTag   = uint32(scriptdata.ListKindVyanjana)
	prevMatraTag      = uint32(scriptdata.ListKindMatra)
	prevNuqtaBit      = uint32(0x10)
)

// prevContextBuilder is a fixed-size sliding window over the last `prevContextMaxLen`
// context items, packed into a 3-byte shift register (`state`: lowest byte = -1,
// byte 1 = -2, byte 2 = -3).
//
// Each byte stores:
//   - bits 0..3: ListKind tag (0 = None, 1 = Anya, 2 = Vyanjana, 3 = Matra, 4 = Svara)
//   - bit 4 (prevNuqtaBit): whether the item's text equaled brahmicNuqta
type prevContextBuilder struct {
	state uint32
	len   uint8
}

func (p *prevContextBuilder) clear() {
	p.state = 0
	p.len = 0
}

func (p *prevContextBuilder) length() int {
	return int(p.len)
}

func (p *prevContextBuilder) lastIsVyanjana() bool {
	return (p.state & prevKindMask) == prevVyanjanaTag
}

func (p *prevContextBuilder) endsWithVyanjana() bool {
	s := p.state
	return (s&prevKindMask) == prevVyanjanaTag ||
		(s&((prevKindMask<<8)|prevNuqtaBit)) == ((prevVyanjanaTag<<8)|prevNuqtaBit)
}

func (p *prevContextBuilder) clearIfVyanjanaMatra() {
	s := p.state
	if (s&((prevKindMask<<8)|prevKindMask)) == ((prevVyanjanaTag<<8)|prevMatraTag) ||
		(s&((prevKindMask<<16)|(prevNuqtaBit<<8)|prevKindMask)) ==
			((prevVyanjanaTag<<16)|(prevNuqtaBit<<8)|prevMatraTag) {
		p.clear()
	}
}

// push adds a new context item, enforcing the max length and skipping empty text.
func (p *prevContextBuilder) push(text string, kind scriptdata.ListKind, isNuqta bool) {
	if text == "" {
		return
	}
	tag := uint32(kind)
	if isNuqta {
		tag |= prevNuqtaBit
	}
	p.state = ((p.state << 8) & 0x00FFFFFF) | tag
	if p.len < prevContextMaxLen {
		p.len++
	}
}

type cursorChar struct {
	r   rune
	off int // byte offset in the text
}

// inputCursor walks the input by character (rune) units.
type inputCursor struct {
	// Pre-computed character table with byte offsets for O(1) indexed access.
	// Has a trailing sentinel (offset = len(text)) so the last character can be sliced.
	chars []cursorChar
	text  string
	pos   int
}

// newInputCursor reuses `buf`'s allocation for the char table (its contents are discarded).
func newInputCursor(text string, buf []cursorChar) inputCursor {
	// len(text) is an upper bound for the rune count
	if cap(buf) < len(text)+1 {
		buf = make([]cursorChar, 0, len(text)+1)
	}
	chars := buf[:0]
	for off, r := range text {
		chars = append(chars, cursorChar{r: r, off: off})
	}
	chars = append(chars, cursorChar{r: 0, off: len(text)})
	return inputCursor{chars: chars, text: text}
}

func (c *inputCursor) charCount() int {
	return len(c.chars) - 1
}

// peekAt returns the character at `index` (false if out of range).
func (c *inputCursor) peekAt(index int) (rune, bool) {
	if index < 0 || index >= len(c.chars)-1 {
		return 0, false
	}
	return c.chars[index].r, true
}

func (c *inputCursor) peek() (rune, bool) {
	return c.peekAt(c.pos)
}

// peekAtStr returns the character at `index` as a substring of the text (no allocation).
func (c *inputCursor) peekAtStr(index int) (string, bool) {
	if index < 0 || index >= len(c.chars)-1 {
		return "", false
	}
	return c.text[c.chars[index].off:c.chars[index+1].off], true
}

func (c *inputCursor) advance(units int) {
	c.pos += units
}

// slice returns the text of characters [start, end) as a substring ("" if out of range).
func (c *inputCursor) slice(start, end int) string {
	if start < 0 || start > end || end > c.charCount() {
		return ""
	}
	return c.text[c.chars[start].off:c.chars[end].off]
}

type peekAtFunc func(index int) (string, bool)

// matchPrevKramaSequence matches a sequence of krama items against previous context.
// `prev` contains krama indices; negative values never match.
func matchPrevKramaSequence(
	peekAt peekAtFunc,
	anchorIndex int,
	prev []int16,
	s *scriptdata.ScriptData,
) (matched bool, matchedLen int) {
	for i := 0; i < len(prev); i++ {
		expectedKrama := int(prev[len(prev)-1-i])
		info, ok := peekAt(anchorIndex - i)
		if !ok {
			return false, 0
		}
		gotKrama := kramaIndexOfText(s, info)
		if gotKrama < 0 || gotKrama != expectedKrama {
			return false, 0
		}
	}
	return true, len(prev)
}

func replaceWithPieces(replaceWith []int16, s *scriptdata.ScriptData) []string {
	out := make([]string, 0, len(replaceWith))
	for _, k := range replaceWith {
		t := kramaTextOrEmpty(s, int(k))
		if t != "" {
			out = append(out, t)
		}
	}
	return out
}

func isTaExtSuperscriptTail(r rune, ok bool) bool {
	return ok && (r == '²' || r == '³' || r == '⁴')
}

// isLatinCombiningMark reports whether `r` is a Combining Diacritical Mark (U+0300 - U+036F), the
// marks of decomposed Latin letters (ā as a + U+0304, ḥ as h + U+0323).
func isLatinCombiningMark(r rune) bool {
	return r >= 0x300 && r <= 0x36f
}

// isWordRune reports a rune of a word: a letter (Unicode Alphabetic) or a Latin combining mark
func isWordRune(r rune) bool {
	return isLatinCombiningMark(r) || unicode.IsLetter(r) || unicode.Is(unicode.Nl, r) ||
		unicode.Is(unicode.Other_Alphabetic, r)
}

// omKramaIndex is the krama index of ॐ (`AUM`, the first krama key)
const omKramaIndex = 0

// isStandardScheme reports the standard romanization schemes
func isStandardScheme(name string) bool {
	switch name {
	case "SLP1", "Harvard-Kyoto", "ITRANS", "IAST":
		return true
	}
	return false
}

func isVedicSvaraTail(r rune, ok bool) bool {
	return ok && (r == '॒' || r == '॑' || r == '᳚' || r == '᳛')
}

func isScriptTamilExt(scriptName string) bool {
	return scriptName == "Tamil-Extended"
}

func isSkipChar(r rune) bool {
	switch r {
	case ' ', '\n', '\r', '\t', ',', '~', '!', '@', '?', '%':
		return true
	}
	return false
}

var vedicSvarasTypingSymbols = []string{"_", "'''", "''", "'"}
var vedicSvarasNormalSymbols = []string{"↓", "↑↑↑", "↑↑", "↑"}

// applyTypingInputAliases applies custom typing alias rules: Vedic svara input in Tamil-Extended.
//
// x -> kSh (क्ष) is a key in the typing data of each script, so that its k does not join the key
// before it. Normal has no typing data, there it is replaced in the input.
func applyTypingInputAliases(text, toScriptName string) string {
	if text == "" {
		return text
	}
	if toScriptName == "Normal" && strings.Contains(text, "x") {
		text = strings.ReplaceAll(text, "x", "kSh")
	}
	if isScriptTamilExt(toScriptName) {
		for i := range vedicSvarasTypingSymbols {
			sym := vedicSvarasTypingSymbols[i]
			if strings.Contains(text, sym) {
				text = strings.ReplaceAll(text, sym, vedicSvarasNormalSymbols[i])
			}
		}
	}
	return text
}

const (
	// ZERO WIDTH JOINER: asks for a conjunct / half form, eg. क्‍ष (shown as the half क्)
	zwjRune = '\u200d'
	// ZERO WIDTH NON-JOINER: asks for no conjunct, eg. क्‌ष (shown with the visible halant)
	zwnjRune = '\u200c'
	zwj      = string(zwjRune)
)

func hasNegative(v []int16) bool {
	for _, n := range v {
		if n < 0 {
			return true
		}
	}
	return false
}

func containsI16(v []int16, x int16) bool {
	for _, n := range v {
		if n == x {
			return true
		}
	}
	return false
}

func containsRune(v []rune, x rune) bool {
	for _, n := range v {
		if n == x {
			return true
		}
	}
	return false
}

// runeIsStr reports whether `s` is exactly the single rune `r`.
func runeIsStr(r rune, s string) bool {
	sr, size := utf8.DecodeRuneInString(s)
	return size > 0 && size == len(s) && sr == r
}

// firstRuneDiffers reports whether the first runes of `a` and `b` differ (an empty string has none).
func firstRuneDiffers(a, b string) bool {
	if a == "" || b == "" {
		return a != b
	}
	ra, _ := utf8.DecodeRuneInString(a)
	rb, _ := utf8.DecodeRuneInString(b)
	return ra != rb
}

// emitKramaPieces emits the target-script text of each krama index directly
// (negative/missing entries produce nothing), without first collecting the pieces.
func emitKramaPieces(result *resultStringBuilder, toData *scriptdata.ScriptData, krama []int16) {
	for _, k := range krama {
		if k >= 0 {
			result.emit(kramaTextOrEmpty(toData, int(k)))
		}
	}
}

func hasKramaOtherThanNeg1(krama []int16) bool {
	for _, k := range krama {
		if k != -1 {
			return true
		}
	}
	return false
}

// anyKramaKind reports whether any krama entry has the given kind
// (`ListKindNone` matches entries without a kind).
func anyKramaKind(s *scriptdata.ScriptData, krama []int16, kind scriptdata.ListKind) bool {
	for _, k := range krama {
		if kramaKind(s, int(k)) == kind {
			return true
		}
	}
	return false
}

func lastRuneIsVedicSvara(s string) bool {
	if s == "" {
		return false
	}
	r, _ := utf8.DecodeLastRuneInString(s)
	return isVedicSvaraTail(r, true)
}

// isFullyReadKrama reports a krama that is read as a whole: not empty, and no `-1` (prefix only)
// entry
func isFullyReadKrama(krama []int16) bool {
	return len(krama) > 0 && !containsI16(krama, -1)
}

// isMatraChar reports whether the character is a mAtrA (vowel sign) of the script
func isMatraChar(s *scriptdata.ScriptData, r rune) bool {
	i := kramaIndexOfChar(s, r)
	return i >= 0 && kramaKind(s, i) == scriptdata.ListKindMatra
}
