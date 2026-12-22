package transliterate

// The streaming fast paths: plain transliterations (no custom rules, not from Tamil-Extended, no
// Sinhala conjunct-enabling halant) read the UTF-8 input and write the output directly, with no char
// table of the input and no context object. They are tested against the generic path
// (transliterateGeneric), which stays the reference of the behaviour.
//
// What keeps the loops small:
//
//   - The output is a slice of the whole buffer and the length written so far, both local. Room for
//     the texts of a step is made once at its start, each text is then one 8-byte store.
//   - The usual characters (scriptdata.FastData.Usual) have a loop of their own.
//   - A halant / inherent vowel that depends on the item before is always stored, only the length
//     added for it depends on the condition: there is no branch to mispredict.
//
// The loops are the ones of fast_paths.rs of the Rust package.

import (
	"encoding/binary"
	"unicode/utf8"
	"unsafe"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

const (
	kindAnya     = scriptdata.ListKindAnya
	kindVyanjana = scriptdata.ListKindVyanjana
	kindMatra    = scriptdata.ListKindMatra
	kindSvara    = scriptdata.ListKindSvara

	// room is the free bytes in the output at the start of a step of a loop. A step writes at most
	// three short texts (8-byte stores); a longer text makes its own room and leaves this much free.
	room = 32
)

// makeRoom returns `out` with at least `need` bytes free after its first `at`
func makeRoom(out []byte, at, need int) []byte {
	if len(out)-at >= need {
		return out
	}
	next := make([]byte, 2*len(out)+need)
	copy(next, out[:at])
	return next
}

// putText copies `text`, of any length, and leaves `room` bytes free
func putText(out []byte, at int, text string) ([]byte, int) {
	out = makeRoom(out, at, len(text)+room)
	return out, at + copy(out[at:], text)
}

// putShortIf stores a text of up to 8 bytes and counts it if `condition` is 1 (0: it is not
// written). At least 8 bytes are free.
func putShortIf(out []byte, at int, text scriptdata.FastKrama, condition int) int {
	binary.LittleEndian.PutUint64(out[at:], text.Word)
	return at + text.Len()&-condition
}

func toInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// putKrama writes the text of krama `index` of `to`. `room` bytes are free after it if they were
// before the step.
func putKrama(out []byte, at int, to *scriptdata.ScriptData, kramas *scriptdata.FastKramas, index int) ([]byte, int) {
	k := &kramas[uint8(index)]
	if k.Flags()&scriptdata.FastKramaIsLong != 0 {
		return putText(out, at, to.KramaMeta[index].Text)
	}
	binary.LittleEndian.PutUint64(out[at:], k.Word)
	return out, at + k.Len()
}

// putKramas writes the texts of the kramas (-1 has none)
func putKramas(out []byte, at int, to *scriptdata.ScriptData, krama []int16) ([]byte, int) {
	for _, k := range krama {
		if k >= 0 && int(k) < len(to.KramaMeta) {
			out, at = putText(out, at, to.KramaMeta[k].Text)
		}
	}
	return out, at
}

// outputString is the first `at` bytes of `out`, which is not used any more (the conversion of
// strings.Builder: the bytes are not copied)
func outputString(out []byte, at int) string {
	if at == 0 {
		return ""
	}
	return unsafe.String(&out[0], at)
}

// decodeRune decodes the character at `pos`
func decodeRune(text string, pos int) (rune, int) {
	if b := text[pos]; b < utf8.RuneSelf {
		return rune(b), 1
	} else if b == 0xE0 && pos+2 < len(text) {
		// the blocks of the scripts from Devanagari to Sinhala (U+0800 - U+0FFF)
		b1, b2 := text[pos+1], text[pos+2]
		if b1&0xE0 == 0xA0 && b2&0xC0 == 0x80 {
			return rune(b1&0x3F)<<6 | rune(b2&0x3F), 3
		}
	}
	return utf8.DecodeRuneInString(text[pos:])
}

// usualChar is the index in scriptdata.FastData.Usual of the character which starts with the bytes
// `c`, and its length (not used without an index)
func usualChar(c, block uint32) (index uint32, length int) {
	if c&scriptdata.UsualBlockMask == block {
		return 0x80 | c>>2&0x40 | c>>16&0x3f, 3
	}
	if c&0x80 == 0 {
		return c & 0x7f, 1
	}
	return scriptdata.UsualNoIndex, 1
}

// isUnusual reports that the character with the index `next` can make a longer text with the one of
// `item`, or that `item` is one for the general step (`slow`)
func isUnusual(item, next, slow uint32) bool {
	return next == item&scriptdata.UsualNext0Mask ||
		next == item>>scriptdata.UsualNext1Shift&0xff ||
		item&(slow|next<<18&scriptdata.UsualNextNoIndex) != 0
}

func slowBits(useNativeNumerals bool) uint32 {
	if useNativeNumerals {
		return scriptdata.UsualSlow
	}
	return scriptdata.UsualSlow | scriptdata.UsualIsASCIIDigit
}

func isASCIIDigit(r rune) bool { return r >= '0' && r <= '9' }

// endsWithSuperscript reports a Tamil-Extended superscript (² ³ ⁴) at the end of `out`
func endsWithSuperscript(out []byte) bool {
	n := len(out)
	if n < 2 {
		return false
	}
	switch last := out[n-1]; out[n-2] {
	case 0xC2:
		return last == 0xB2 || last == 0xB3
	case 0x81:
		return last == 0xB4 && n >= 3 && out[n-3] == 0xE2
	}
	return false
}

// moveBeforeSuperscript (to Tamil-Extended, after an item of the kind `kind` was written from
// `start` to `at`): if a superscript is before it, a mAtrA / halant or a Vedic svara goes before the
// superscript, and of a mAtrA which starts with the halant (்ரு²) only that.
func moveBeforeSuperscript(out []byte, start, at int, kind scriptdata.ListKind, halant string) {
	if at == start || !endsWithSuperscript(out[:start]) {
		return
	}
	_, size := utf8.DecodeLastRune(out[:start])
	superscriptAt := start - size
	item := out[start:at]
	moved := 0
	last, _ := utf8.DecodeLastRune(item)
	if len(item) >= len(halant) && string(item[:len(halant)]) == halant &&
		(kind == kindMatra || len(item) == len(halant)) {
		moved = len(halant)
	} else if kind == kindMatra || isVedicSvaraTail(last, true) {
		moved = len(item)
	}
	var superscript [utf8.UTFMax]byte
	copy(superscript[:], out[superscriptAt:start])
	copy(out[superscriptAt:], out[start:start+moved])
	copy(out[superscriptAt+moved:], superscript[:size])
}

func lastKind(s *scriptdata.ScriptData, krama []int16) scriptdata.ListKind {
	if len(krama) == 0 {
		return scriptdata.ListKindNone
	}
	return kramaKind(s, int(krama[len(krama)-1]))
}

// signHasBaseStr checks whether text[:bytePos] ends with a syllable base for a dead-consonant
// sign (Tamil anusvAra ம்), see signHasBase
func signHasBaseStr(s *scriptdata.ScriptData, text string, bytePos int) bool {
	before := text[:bytePos]
	prev, size := utf8.DecodeLastRuneInString(before)
	for size > 0 && isVedicSvaraTail(prev, true) {
		before = before[:len(before)-size]
		prev, size = utf8.DecodeLastRuneInString(before)
	}
	if size == 0 {
		return false
	}
	kramaIndex := kramaIndexOfChar(s, prev)
	if kramaIndex < 0 {
		// a vowel sign or vowel written as its parts (ௌ as ெ + ௗ): the text of the last two
		start := len(before) - size
		_, size2 := utf8.DecodeLastRuneInString(before[:start])
		if size2 == 0 {
			return false
		}
		mapIndex := s.TextToKramaMapIndex(before[start-size2:], false)
		if mapIndex < 0 {
			return false
		}
		krama := s.TextToKramaMap.Krama(mapIndex)
		if len(krama) == 0 {
			return false
		}
		kramaIndex = int(krama[len(krama)-1])
	}
	switch kramaKind(s, kramaIndex) {
	case kindVyanjana, kindSvara, kindMatra:
		return true
	}
	return false
}

// ---------------------------------------------------------------------------------------------
// From a brahmic script
// ---------------------------------------------------------------------------------------------

// What the inherent vowel (brahmic -> other) depends on, the last item(s) read
const (
	baseNone = iota
	// a vyanjana: it has its inherent vowel, unless a mAtrA, halant or nuqta follows
	baseVyanjana
	// a vyanjana + nuqta
	baseVyanjanaNuqta
)

func baseAfter(base int, kind scriptdata.ListKind, isNuqta bool) int {
	if kind == kindVyanjana {
		return baseVyanjana
	}
	if isNuqta && base == baseVyanjana {
		return baseVyanjanaNuqta
	}
	return baseNone
}

// usualToSame (Brahmic -> Brahmic and Other -> Other: no item depends on the one before) writes the
// usual characters from `pos` on, until one for the general step, the end of the text (the 4 bytes
// of a character and of the next one are read) or of the room in `out`, or a superscript of
// Tamil-Extended. It returns the new `pos` and `at`.
//
// The text is read and the output is written with pointers: with the slices and their bounds checks
// there are not enough registers for the loop. The condition of the loop has the bounds.
func usualToSame(
	text string, pos int, out []byte, at int,
	usual *scriptdata.UsualItems, block, slow uint32, kramas *scriptdata.FastKramas,
	isToTamilExt bool,
) (int, int) {
	lastPos, lastAt := len(text)-8, len(out)-room
	if pos > lastPos || at > lastAt {
		return pos, at
	}
	in, o := unsafe.Pointer(unsafe.StringData(text)), unsafe.Pointer(unsafe.SliceData(out))
	index, length := usualChar(loadAt(in, pos), block)
	for pos <= lastPos && at <= lastAt {
		item := usual[index%scriptdata.UsualItemsLen]
		nextIndex, nextLength := usualChar(loadAt(in, pos+length), block)
		if isUnusual(item, nextIndex, slow) {
			break
		}
		if item&scriptdata.UsualCopy != 0 {
			storeAt(o, at, uint64(loadAt(in, pos)))
			at += length
		} else {
			k := &kramas[uint8(item>>scriptdata.UsualKramaShift)]
			if k.Flags()&scriptdata.FastKramaIsLong != 0 {
				break
			}
			storeAt(o, at, k.Word)
			at += k.Len()
			if isToTamilExt && endsWithSuperscript(out[:at]) {
				pos += length
				break
			}
		}
		pos += length
		index, length = nextIndex, nextLength
	}
	return pos, at
}

// loadAt reads the 4 bytes at `pos` as a little-endian number
func loadAt(p unsafe.Pointer, pos int) uint32 {
	return binary.LittleEndian.Uint32((*[4]byte)(unsafe.Add(p, pos))[:])
}

// storeAt writes the 8 bytes of a little-endian number at `at`
func storeAt(p unsafe.Pointer, at int, word uint64) {
	binary.LittleEndian.PutUint64((*[8]byte)(unsafe.Add(p, at))[:], word)
}

// usualToOther is usualToSame for an `other` target script: with the inherent vowel `schwa` after
// a vyanjana without a mAtrA / halant (see fromBrahmicFast), `base` is what it depends on
func usualToOther(
	text string, pos int, out []byte, at, base int,
	usual *scriptdata.UsualItems, block, slow uint32, kramas *scriptdata.FastKramas,
	schwa scriptdata.FastKrama,
) (int, int, int) {
	lastPos, lastAt := len(text)-8, len(out)-room
	if pos > lastPos || at > lastAt {
		return pos, at, base
	}
	in, o := unsafe.Pointer(unsafe.StringData(text)), unsafe.Pointer(unsafe.SliceData(out))
	schwaWord, schwaLen := schwa.Word, schwa.Len()
	owes := (base + 1) >> 1
	index, length := usualChar(loadAt(in, pos), block)
	for pos <= lastPos && at <= lastAt {
		item := usual[index%scriptdata.UsualItemsLen]
		nextIndex, nextLength := usualChar(loadAt(in, pos+length), block)
		k := &kramas[uint8(item>>scriptdata.UsualKramaShift)]
		if isUnusual(item, nextIndex, slow) || k.Flags()&scriptdata.FastKramaIsLong != 0 {
			break
		}
		storeAt(o, at, schwaWord)
		at += schwaLen & -(owes & int(item>>24))
		owes = int(item >> 25 & 1)
		base = owes
		if item&scriptdata.UsualCopy != 0 {
			storeAt(o, at, uint64(loadAt(in, pos)))
			at += length
		} else {
			storeAt(o, at, k.Word)
			at += k.Len()
		}
		pos += length
		index, length = nextIndex, nextLength
	}
	return pos, at, base
}

// fromBrahmicFast is a plain Brahmic -> Brahmic (one item after the other, no context) or
// Brahmic -> Other transliteration (the inherent vowel is written after a vyanjana without a mAtrA /
// halant; not with the preserve specific chars option).
//
// To Tamil-Extended the loop of the usual characters stops after a superscript, the general step
// writes the next item (see moveBeforeSuperscript).
func fromBrahmicFast(text string, from, to *scriptdata.ScriptData, useNativeNumerals bool) string {
	n := len(text)
	toOther := to.ScriptType == scriptdata.ScriptTypeOther
	size := n
	if !toOther {
		// enough also for 3-byte -> 4-byte scripts (Devanagari -> Brahmi)
		size += n / 2
	}
	out, at := make([]byte, size+room), 0

	fromFast, toFast := from.Fast(), to.Fast()
	usual, block := &fromFast.Usual, fromFast.UsualBlock
	kramas, schwa := &toFast.Kramas, toFast.Joiner
	slow := slowBits(useNativeNumerals)
	isToTamilExt := isScriptTamilExt(to.ScriptName)
	chars, table := &from.CombinedCharLookup, &from.TextToKramaMap
	base := baseNone

	for pos := 0; pos < n; {
		afterSuperscript := isToTamilExt && endsWithSuperscript(out[:at])
		// The usual characters, while the 4 bytes of one and of the next can be read
		if pos+8 <= n && !afterSuperscript {
			if toOther {
				pos, at, base = usualToOther(text, pos, out, at, base, usual, block, slow, kramas, schwa)
			} else {
				pos, at = usualToSame(text, pos, out, at, usual, block, slow, kramas, isToTamilExt)
			}
			if isToTamilExt && endsWithSuperscript(out[:at]) {
				continue
			}
		}

		out = makeRoom(out, at, room)
		start := at
		ch, chLen := decodeRune(text, pos)
		raw := chars.GetRaw(ch)
		if !useNativeNumerals && isASCIIDigit(ch) {
			raw = scriptdata.SkipCharTag
		}

		// the krama a character or a match stands for, and the kind of its item
		krama, kind := -1, scriptdata.ListKindNone
		if raw >= scriptdata.SkipCharTag {
			// a character that is copied, or an unknown one
			if toOther {
				// (a ZWJ / ZWNJ is not written in an `other` script and does not end the syllable,
				// see emitUnknownChar)
				if ch == zwjRune || ch == zwnjRune {
					pos += chLen
					continue
				}
				joins := ch == fromFast.Halant || ch == fromFast.Nuqta
				at = putShortIf(out, at, schwa, toInt(base != baseNone && !joins))
				base = baseNone
			}
			out, at = putText(out, at, text[pos:pos+chLen])
			pos += chLen
			continue
		}
		if raw >= scriptdata.DirectKramaFlag {
			krama = int(raw &^ scriptdata.DirectKramaFlag)
			pos += chLen
		} else {
			// the character starts an entry of the map: follow the transitions to the longest text
			index, end := int(raw), pos+chLen
			entry := &table.Compact[index]
			for entry.HasTrans() && end < n {
				next, nextLen := decodeRune(text, end)
				target := entry.NextTarget(next, table.Overflow)
				if target < 0 {
					break
				}
				index = target
				entry = &table.Compact[index]
				end += nextLen
			}
			if index == from.DeadConsonantSignIndex && !signHasBaseStr(from, text, pos) {
				// Tamil ம் without a syllable to go with: only the consonant is read here
				krama = kramaIndexOfChar(from, ch)
				if krama < 0 {
					if toOther {
						at = putShortIf(out, at, schwa, toInt(base != baseNone))
						base = baseNone
					}
					out, at = putText(out, at, text[pos:pos+chLen])
					pos += chLen
					continue
				}
				pos += chLen
			} else if single := entry.KramaOfEntry(); single >= 0 {
				krama, kind = single, entry.FallbackKind
				pos = end
			} else {
				// several kramas, or a text without any (copied)
				hasOutput := entry.KramaKind() == scriptdata.KramaKindHasOutput
				isChar := end == pos+chLen
				pos = end
				if toOther && !hasOutput && isChar && (ch == zwjRune || ch == zwnjRune) {
					continue
				}
				several := table.Krama(index)
				if toOther {
					if hasOutput {
						kind = entry.FallbackKind
						if kind == scriptdata.ListKindNone && len(several) > 0 {
							kind = kramaKind(from, int(several[0]))
						}
					}
					at = putShortIf(out, at, schwa, toInt(base != baseNone && kind != kindMatra))
					base = baseAfter(base, kind, false)
				}
				if hasOutput {
					out, at = putKramas(out, at, to, several)
					if afterSuperscript {
						moveBeforeSuperscript(out, start, at, lastKind(to, several), to.Halant)
					}
				} else {
					out, at = putText(out, at, table.Text(index))
				}
				continue
			}
		}

		if toOther {
			km := fromFast.Kramas[krama]
			if kind == scriptdata.ListKindNone {
				kind = km.Kind()
			}
			owesSchwa := base != baseNone && kind != kindMatra && !km.IsHalantOrNuqta()
			at = putShortIf(out, at, schwa, toInt(owesSchwa))
			base = baseAfter(base, kind, km.IsNuqta())
		}
		out, at = putKrama(out, at, to, kramas, krama)
		if afterSuperscript {
			moveBeforeSuperscript(out, start, at, kramas[krama].Kind(), to.Halant)
		}
	}

	if toOther && base != baseNone {
		// the inherent vowel of a last vyanjana
		out, at = putText(out, at, to.SchwaCharacter)
	}
	return outputString(out, at)
}

// ---------------------------------------------------------------------------------------------
// From an `other` script (typing too)
// ---------------------------------------------------------------------------------------------

// TypingCheckpoint is where an incremental (typing) transliteration can resume: the state right
// before the last token of the input, which the next key can still change. Everything before it is
// settled. The zero value is the start of the input.
type TypingCheckpoint struct {
	// InPos is the start of that token in the input, OutLen the length of the output before it
	InPos, OutLen int
	prev          prevContextBuilder
}

// lookupMap is the map read by a fast path and its characters: the one of the source script, or in
// typing the typing map of the target script
type lookupMap struct {
	data   *scriptdata.ScriptData
	typing bool
	chars  *scriptdata.CharIndexTable
	table  *scriptdata.MapTable
}

func lookupMapOf(from, to *scriptdata.ScriptData, typing bool) lookupMap {
	if typing {
		return lookupMap{to, true, &to.TypingCombinedCharLookup, &to.TypingTextToKramaMap}
	}
	return lookupMap{from, false, &from.CombinedCharLookup, &from.TextToKramaMap}
}

// longestMatch is the longest match of Step 1 at `pos`, whose first character ends at `end` and is
// the entry `index` of the map. It returns the entry and where the match ends.
//
// `to`: the brahmic target script when a vyanjana is before it (see retractToVowel), else nil.
func (m *lookupMap) longestMatch(text string, pos, end, index int, to *scriptdata.ScriptData) (int, int) {
	firstEnd := end
	entry := &m.table.Compact[index]
	for entry.HasTrans() && end < len(text) {
		next, nextLen := decodeRune(text, end)
		target := entry.NextTarget(next, m.table.Overflow)
		if target < 0 {
			break
		}
		index = target
		entry = &m.table.Compact[index]
		end += nextLen
	}
	if end == firstEnd {
		return index, end
	}
	shorter := -1
	// A match past a vowel that is not one has no single krama, or is ॐ (0): checked for every map
	// by TestRetractedMatchesHaveNoSingleKrama.
	if entry.SingleKrama <= 0 && to != nil {
		shorter = m.retractToVowel(text[pos:end], to)
	}
	// the combining marks U+0300 - U+036F start with the byte 0xCC or 0xCD
	if shorter < 0 && end < len(text) && text[end]&0xFE == 0xCC {
		mark, _ := decodeRune(text, end)
		shorter = nfdSplitBeforeMarkedLetterStr(m.data, *m.table, m.typing, index, text[pos:end], mark)
	}
	if shorter >= 0 {
		return shorter, pos + len(m.table.Text(shorter))
	}
	return index, end
}

// retractToVowel: after a vyanjana, a match that starts with a vowel and then becomes something else
// (`kAUM`: `A` `AU` `AUM` = ॐ) is read only up to that vowel. It walks the text of the match again and
// returns the entry of the vowel, -1 if the match is kept.
func (m *lookupMap) retractToVowel(matched string, to *scriptdata.ScriptData) int {
	index, vowel := -1, -1
	for _, r := range matched {
		if index < 0 {
			index = m.chars.GetMapIndex(r)
		} else {
			index = m.table.NextTarget(index, r)
		}
		if index < 0 {
			return -1
		}
		isVowel := false
		if single := int(m.table.Compact[index].SingleKrama); single >= 0 {
			kind := kramaKind(to, single)
			isVowel = kind == kindSvara || kind == kindMatra
		}
		if isVowel {
			vowel = index
		} else if vowel >= 0 {
			if krama := m.table.Krama(index); len(krama) > 0 && krama[0] >= 0 {
				return vowel
			}
		}
	}
	return -1
}

// nfdSplitBeforeMarkedLetterStr handles decomposed (NFD) Latin text, see
// nfdSplitBeforeMarkedLetter: it returns the index in the map of the match without its last letter,
// which takes the `mark` after the match. -1 if the match is kept.
func nfdSplitBeforeMarkedLetterStr(
	lookupData *scriptdata.ScriptData,
	table scriptdata.MapTable,
	useTypingMap bool,
	matchIndex int,
	matchedText string,
	mark rune,
) int {
	if !isLatinCombiningMark(mark) || table.NextTarget(matchIndex, mark) >= 0 {
		return -1
	}
	last, lastSize := utf8.DecodeLastRuneInString(matchedText)
	head := matchedText[:len(matchedText)-lastSize]
	headIndex := lookupData.TextToKramaMapIndex(head, useTypingMap)
	if headIndex < 0 || !isFullyReadKrama(table.Krama(headIndex)) {
		return -1
	}
	if lookupData.TextToKramaMapIndex(string(last)+string(mark), useTypingMap) < 0 {
		return -1
	}
	return headIndex
}

// brahmicWriter is what the items of an Other -> Brahmic transliteration are written with. (The loop
// has the output in local variables and gives it to the methods by value.)
type brahmicWriter struct {
	to                   *scriptdata.ScriptData
	kramas               *scriptdata.FastKramas
	halant               scriptdata.FastKrama
	includeInherentVowel bool
	typing               bool
	// Every item but the usual ones is then written by the general methods (emitOtherMatch,
	// emitSign), see moveBeforeSuperscript
	isToTamilExt bool
}

// brahmicItem is an item to write in a brahmic script (the general case, see join)
type brahmicItem struct {
	kind scriptdata.ListKind
	// for a svara, the krama of its mAtrA (NoKrama if none)
	matra int
	// what is written for a mAtrA after a vyanjana
	text              string
	isHalant, isNuqta bool
	// longer keys start with this one (typing)
	hasNext bool
	// typing into Tamil-Extended: it ends with a superscript, a Vedic svara typed next goes before
	// that (the context is kept for it)
	endsWithSuperscript bool
}

// join writes what the vyanjana before `item` still needs: the halant, or `item` itself as its mAtrA
// (returns true). Then `item` is added to the context.
func (w *brahmicWriter) join(out []byte, at int, prev *prevContextBuilder, item *brahmicItem) ([]byte, int, bool) {
	out = makeRoom(out, at, room)
	start := at
	if item.kind == kindAnya {
		prev.clearIfVyanjanaMatra()
	}
	written := prev.lastIsVyanjana() && (item.kind == kindMatra || item.kind == kindSvara)
	if written {
		if item.kind == kindMatra {
			out, at = putText(out, at, item.text)
		} else {
			out, at = putKrama(out, at, w.to, w.kramas, item.matra)
		}
	} else if item.kind != kindMatra && w.owesHalant(prev, item.kind, item.isHalant) {
		at = putShortIf(out, at, w.halant, 1)
	}
	if w.isToTamilExt {
		moveBeforeSuperscript(out, start, at, kindMatra, w.to.Halant)
	}
	keepsContext := w.isToTamilExt && (item.endsWithSuperscript || endsWithSuperscript(out[:at]))
	if w.typing && !item.hasNext && item.kind != kindVyanjana && !keepsContext {
		prev.clear()
	} else {
		prev.pushKind(item.kind, item.isNuqta)
	}
	return out, at, written
}

// owesHalant reports that the vyanjana before the item takes a halant (the item is not its vowel)
func (w *brahmicWriter) owesHalant(prev *prevContextBuilder, kind scriptdata.ListKind, isHalant bool) bool {
	if w.includeInherentVowel {
		return kind == kindVyanjana && prev.endsWithVyanjana()
	}
	return prev.lastIsVyanjana() && !isHalant
}

// emitOtherMatch writes the matches of Step 1 that otherToBrahmicFast does not write itself: custom
// characters (typing), several kramas, a text without a krama, a mAtrA key, ॐ.
func (w *brahmicWriter) emitOtherMatch(
	out []byte, at int, prev *prevContextBuilder, table *scriptdata.MapTable, index int, text string,
) ([]byte, int) {
	entry := &table.Compact[index]
	item := brahmicItem{matra: scriptdata.NoKrama, text: text, hasNext: entry.HasNext()}

	if w.typing && entry.CustomBackRef >= 0 && int(entry.CustomBackRef) < len(w.to.CustomScriptCharsArr) {
		custom := &w.to.CustomScriptCharsArr[entry.CustomBackRef]
		item.kind = custom.Kind
		item.isHalant = text == w.to.Halant
		item.isNuqta = w.to.Nuqta != nil && text == *w.to.Nuqta
		out, at, _ = w.join(out, at, prev, &item)
		return putText(out, at, custom.Text)
	}

	var krama []int16
	hasOutput := false
	switch entry.KramaKind() {
	case scriptdata.KramaKindHasOutput:
		hasOutput = true
		krama = table.Krama(index)
	case scriptdata.KramaKindNone:
		item.hasNext = false
		if entry.FallbackKramaIdx >= 0 {
			krama = []int16{int16(entry.FallbackKramaIdx)}
		}
	}
	if len(krama) == 0 {
		// written as it is, it ends the context (in typing not a prefix of longer keys, while one
		// can follow)
		out, at, _ = w.join(out, at, prev, &item)
		if !w.typing || entry.KramaKind() != scriptdata.KramaKindPrefixOnly {
			prev.clear()
		}
		return putText(out, at, text)
	}

	first := w.kramas[scriptdata.NoKrama]
	if k := krama[0]; k >= 0 {
		first = w.kramas[uint8(k)]
	}
	if hasOutput {
		item.isHalant = len(krama) == 1 && first.IsHalant()
		item.kind = entry.FallbackKind
		item.endsWithSuperscript = w.isToTamilExt &&
			endsWithSuperscript([]byte(kramaTextOrEmpty(w.to, int(krama[len(krama)-1]))))
	}
	if item.kind == scriptdata.ListKindNone {
		item.kind = first.Kind()
		item.matra = first.MatraIdx()
	}
	if item.isHalant {
		item.text = w.to.Halant
	}
	out, at, written := w.join(out, at, prev, &item)
	if !written {
		start := at
		out, at = putKramas(out, at, w.to, krama)
		if w.isToTamilExt {
			moveBeforeSuperscript(out, start, at, lastKind(w.to, krama), w.to.Halant)
		}
	}
	return out, at
}

// emitSign writes a character read in the krama texts (Step 2) that otherToBrahmicFast does not
// write itself: the halant, the nuqta or a mAtrA of the target script (to Tamil-Extended any)
func (w *brahmicWriter) emitSign(
	out []byte, at int, prev *prevContextBuilder, krama int, text string,
) ([]byte, int) {
	km := w.kramas[krama]
	item := brahmicItem{
		kind:     km.Kind(),
		matra:    km.MatraIdx(),
		text:     text,
		isHalant: text == w.to.Halant,
		isNuqta:  w.to.Nuqta != nil && text == *w.to.Nuqta,
	}
	out, at, written := w.join(out, at, prev, &item)
	if !written {
		start := at
		out, at = putKrama(makeRoom(out, at, room), at, w.to, w.kramas, krama)
		if w.isToTamilExt {
			moveBeforeSuperscript(out, start, at, km.Kind(), w.to.Halant)
		}
	}
	return out, at
}

// usualFromOther writes the usual ASCII characters from `pos` on (one-shot, without the inherent
// vowel option), until one for the general step, the last one of the text or the end of the room in
// `out`, or a superscript of Tamil-Extended. It returns the new `pos` and `at`.
//
// With pointers as usualToSame. There is no branch on what an item is: the halant is always
// stored and its length only added if the vyanjana before takes one, and the krama that is written
// is the one of the item or its mAtrA.
func usualFromOther(
	text string, pos int, out []byte, at int, prev *prevContextBuilder,
	usual *scriptdata.UsualItems, slow uint32, kramas *scriptdata.FastKramas,
	halant scriptdata.FastKrama, isToTamilExt bool,
) (int, int) {
	lastPos, lastAt := len(text)-2, len(out)-room
	if pos > lastPos || at > lastAt {
		return pos, at
	}
	in, o := unsafe.Pointer(unsafe.StringData(text)), unsafe.Pointer(unsafe.SliceData(out))
	halantWord, halantLen := halant.Word, halant.Len()
	afterVyanjana := uint32(toInt(prev.lastIsVyanjana()))
	kinds := prev.state
	ch := uint32(*(*byte)(unsafe.Add(in, pos)))
	for pos <= lastPos && at <= lastAt && ch < utf8.RuneSelf {
		item := usual[ch%scriptdata.UsualItemsLen]
		next := uint32(*(*byte)(unsafe.Add(in, pos+1)))
		nextIndex := next
		if next >= utf8.RuneSelf {
			nextIndex = scriptdata.UsualNoIndex
		}
		krama := item >> scriptdata.UsualKramaShift & 0xff
		k := &kramas[uint8(krama)]
		flags := k.Flags()
		if isUnusual(item, nextIndex, slow) ||
			flags&(scriptdata.FastKramaIsMatra|scriptdata.FastKramaIsLong) != 0 {
			break
		}
		storeAt(o, at, halantWord)
		if item&scriptdata.UsualCopy != 0 {
			at += halantLen & -int(afterVyanjana)
			storeAt(o, at, uint64(ch))
			at++
			afterVyanjana, kinds = 0, 0
		} else {
			isSvara := flags / scriptdata.FastKramaIsSvara
			at += halantLen & -int(afterVyanjana&^(isSvara|flags/scriptdata.FastKramaIsHalant))
			isMatra := afterVyanjana & isSvara & 1
			krama ^= (krama ^ uint32(k.MatraIdx())) & -isMatra
			written := &kramas[uint8(krama)]
			storeAt(o, at, written.Word)
			at += written.Len()
			afterVyanjana = flags / scriptdata.FastKramaIsVyanjana & 1
			kinds = kinds<<8 | uint32(k.Kind())
			if isToTamilExt && endsWithSuperscript(out[:at]) {
				pos++
				break
			}
		}
		pos++
		ch = next
	}
	// (the length of the context only counts in typing)
	prev.state = kinds & 0xffffff
	return pos, at
}

// otherToBrahmicFast is a plain Other -> Brahmic transliteration, one-shot or typing emulation
// (`typing`), of `text` from the checkpoint `from`. The output (only of the text from there) is in
// the buffer that is returned, up to the returned length.
//
// It also returns the length of the context after the text and, in typing, the checkpoint before the
// last token of `text` (its OutLen is in the returned output). A token is read only from the text
// from its start (the longest match never looks back), and a vowel retraction (`kAUM`) happens on a
// prefix of the match, so the next key can only change the last token: a match which got to the end
// of the text is the last token. (Tamil-Extended: a sign goes before a superscript already written,
// the checkpoint is not moved past one.)
func otherToBrahmicFast(
	text string,
	checkpoint TypingCheckpoint,
	from, to *scriptdata.ScriptData,
	useNativeNumerals, includeInherentVowel, typing bool,
	out []byte,
) (output []byte, length, contextLength int, next TypingCheckpoint) {
	n, pos, at := len(text), checkpoint.InPos, 0
	prev := checkpoint.prev
	checkpoint.OutLen = 0
	if size := (n-pos)*3 + room; len(out) < size {
		out = make([]byte, size)
	}

	toFast := to.Fast()
	kramas, halant := &toFast.Kramas, toFast.Joiner
	w := brahmicWriter{to, kramas, halant, includeInherentVowel, typing, isScriptTamilExt(to.ScriptName)}
	isToTamilExt := w.isToTamilExt
	lookup := lookupMapOf(from, to, typing)
	chars, compact := lookup.chars, lookup.table.Compact
	slow := slowBits(useNativeNumerals)
	// (typing reads one or two tokens per key)
	var usual *scriptdata.UsualItems
	if !typing && !includeInherentVowel {
		usual = &from.Fast().Usual
	}

	for pos < n {
		if usual != nil && !(isToTamilExt && endsWithSuperscript(out[:at])) {
			pos, at = usualFromOther(text, pos, out, at, &prev, usual, slow, kramas, halant, isToTamilExt)
			if isToTamilExt && endsWithSuperscript(out[:at]) {
				continue
			}
		}

		afterSuperscript := isToTamilExt && endsWithSuperscript(out[:at])
		if typing && !afterSuperscript {
			checkpoint = TypingCheckpoint{InPos: pos, OutLen: at, prev: prev}
		}
		if len(out)-at < room {
			out = makeRoom(out, at, room)
		}

		ch, chLen := decodeRune(text, pos)
		raw := chars.GetRaw(ch)
		keepsDigit := !useNativeNumerals && isASCIIDigit(ch)
		if keepsDigit {
			raw = scriptdata.SkipCharTag
		}

		// the krama to write, its item is not a custom character and has no kind of its own
		krama, hasNext, isHalant := -1, false, false
		if raw < scriptdata.DirectKramaFlag {
			var brahmic *scriptdata.ScriptData
			if prev.endsWithVyanjana() {
				brahmic = to
			}
			index, end := lookup.longestMatch(text, pos, pos+chLen, int(raw), brahmic)
			entry := &compact[index]
			krama = entry.KramaOfEntry()
			if krama < 0 || isToTamilExt || entry.FallbackKind != scriptdata.ListKindNone ||
				(typing && entry.CustomBackRef >= 0) || kramas[krama].Kind() == kindMatra {
				out, at = w.emitOtherMatch(out, at, &prev, lookup.table, index, text[pos:end])
				pos = end
				continue
			}
			if entry.SingleKrama >= 0 {
				hasNext, isHalant = entry.HasNext(), kramas[krama].IsHalant()
			}
			pos = end
		} else if raw < scriptdata.SkipCharTag {
			// read in the krama texts (Step 2)
			krama = int(raw &^ scriptdata.DirectKramaFlag)
			if isToTamilExt || kramas[krama].Kind() == kindMatra ||
				(chLen > 1 && (ch == toFast.Halant || ch == toFast.Nuqta)) {
				out, at = w.emitSign(out, at, &prev, krama, text[pos:pos+chLen])
				pos += chLen
				continue
			}
			pos += chLen
		} else {
			// a skip char, a digit that is kept, or an unknown character: copied, it ends the context
			// (a digit does not, but nothing after it can tell)
			start := at
			at = putShortIf(out, at, halant,
				toInt(!includeInherentVowel && prev.lastIsVyanjana() && ch != toFast.Halant))
			if afterSuperscript {
				moveBeforeSuperscript(out, start, at, kindMatra, to.Halant)
			}
			if afterSuperscript && keepsDigit {
				// (the context is kept for a Vedic svara typed after a superscript)
				prev.pushKind(scriptdata.ListKindNone, false)
			} else {
				prev.clear()
			}
			out, at = putText(out, at, text[pos:pos+chLen])
			pos += chLen
			continue
		}

		// join and the krama, for the items which are not special
		km := kramas[krama]
		kind := km.Kind()
		if typing && kind == kindAnya {
			prev.clearIfVyanjanaMatra()
		}
		if kind == kindSvara && prev.lastIsVyanjana() {
			krama = km.MatraIdx()
		} else if w.owesHalant(&prev, kind, isHalant) {
			at = putShortIf(out, at, halant, 1)
		}
		out, at = putKrama(out, at, to, kramas, krama)
		if typing && !hasNext && kind != kindVyanjana {
			prev.clear()
		} else {
			prev.pushKind(kind, false)
		}
	}

	// the halant of a last vyanjana
	if typing {
		prev.clearIfVyanjanaMatra()
	}
	if !includeInherentVowel && prev.lastIsVyanjana() {
		out = makeRoom(out, at, room)
		start := at
		at = putShortIf(out, at, halant, 1)
		if isToTamilExt {
			moveBeforeSuperscript(out, start, at, kindMatra, to.Halant)
		}
	}
	return out, at, prev.length(), checkpoint
}

// otherToOtherFast is a plain Other -> Other transliteration (not to Normal with the preserve
// specific chars option, no use typing chars): one-shot (no context) or typing into an `other` script
// (`typing`: only the clear of the context is used, there is no halant or inherent vowel).
//
// The checkpoints and the results are the ones of otherToBrahmicFast. ॐ inside a word is split after
// the longest match, which can change when the next key extends the match: the checkpoint is not
// moved past a match that got to the end of the text.
func otherToOtherFast(
	text string,
	checkpoint TypingCheckpoint,
	from, to *scriptdata.ScriptData,
	useNativeNumerals, omOnlyAtWordStart, typing bool,
	out []byte,
) (output []byte, length, contextLength int, next TypingCheckpoint) {
	n, pos, at := len(text), checkpoint.InPos, 0
	prev := checkpoint.prev
	checkpoint.OutLen = 0
	if size := (n-pos)*3/2 + room; len(out) < size {
		out = make([]byte, size)
	}
	kramas := &to.Fast().Kramas
	lookup := lookupMapOf(from, to, typing)
	chars, table := lookup.chars, lookup.table
	isSettled := typing
	// (typing reads one or two tokens per key)
	var usual *scriptdata.UsualItems
	if !typing {
		usual = &from.Fast().Usual
	}
	slow := slowBits(useNativeNumerals)

	for pos < n {
		if usual != nil {
			// the usual ASCII characters
			pos, at = usualToSame(text, pos, out, at, usual, 0, slow, kramas, false)
			if pos >= n {
				break
			}
		}
		if isSettled {
			checkpoint = TypingCheckpoint{InPos: pos, OutLen: at, prev: prev}
		}
		if len(out)-at < room {
			out = makeRoom(out, at, room)
		}
		ch, chLen := decodeRune(text, pos)
		raw := chars.GetRaw(ch)
		if !useNativeNumerals && isASCIIDigit(ch) {
			raw = scriptdata.SkipCharTag
		}
		if raw >= scriptdata.DirectKramaFlag {
			// a direct krama (Step 2 without a match), a character that is copied or an unknown one:
			// they end the context
			if raw < scriptdata.SkipCharTag {
				out, at = putKrama(out, at, to, kramas, int(raw&^scriptdata.DirectKramaFlag))
			} else {
				out, at = putText(out, at, text[pos:pos+chLen])
			}
			prev.clear()
			pos += chLen
			continue
		}

		index, end := lookup.longestMatch(text, pos, pos+chLen, int(raw), nil)
		if end == n {
			// the next key can extend this match, the ones after it (a split ॐ) are not settled
			isSettled = false
		}
		entry := &table.Compact[index]
		if omOnlyAtWordStart && int(entry.SingleKrama) == omKramaIndex {
			if part := lookup.splitOmInsideWord(text, pos, index); part >= 0 {
				index, end = part, pos+len(table.Text(part))
				entry = &table.Compact[index]
			}
		}
		matched := text[pos:end]
		pos = end

		kind := scriptdata.ListKindNone
		hasNext := entry.HasNext()
		if typing && entry.CustomBackRef >= 0 && int(entry.CustomBackRef) < len(to.CustomScriptCharsArr) {
			custom := &to.CustomScriptCharsArr[entry.CustomBackRef]
			kind = custom.Kind
			out, at = putText(out, at, custom.Text)
		} else if single := entry.KramaOfEntry(); single >= 0 {
			out, at = putKrama(out, at, to, kramas, single)
		} else if entry.KramaKind() == scriptdata.KramaKindHasOutput {
			out, at = putKramas(out, at, to, table.Krama(index))
		} else {
			// a text without a krama ends the context, a prefix of longer keys does not
			hasNext = hasNext && entry.KramaKind() == scriptdata.KramaKindPrefixOnly
			out, at = putText(out, at, matched)
		}
		if typing {
			if kind == kindAnya {
				prev.clearIfVyanjanaMatra()
			}
			if !hasNext && kind != kindVyanjana {
				prev.clear()
			} else {
				prev.pushKind(kind, false)
			}
		}
	}
	if !typing {
		return out, at, 0, checkpoint
	}
	prev.clearIfVyanjanaMatra()
	return out, at, prev.length(), checkpoint
}

// splitOmInsideWord: ॐ inside a word is read as the letters of its text, see
// transliterateCtx.splitOmInsideWord. `index` is the match at `pos`, a ॐ. It returns the index of
// the part to read, -1 if the match is kept.
func (m *lookupMap) splitOmInsideWord(text string, pos, index int) int {
	prev, size := utf8.DecodeLastRuneInString(text[:pos])
	if size == 0 || !isWordRune(prev) {
		return -1
	}
	for part := m.table.Text(index); ; {
		_, size := utf8.DecodeLastRuneInString(part)
		part = part[:len(part)-size]
		if part == "" {
			return -1
		}
		i := m.data.TextToKramaMapIndex(part, m.typing)
		if i >= 0 && isFullyReadKrama(m.table.Krama(i)) {
			return i
		}
	}
}

// isOmOnlyAtWordStart: between two romanizations, one of them a standard scheme, ॐ is read only at
// the start of a word (there is no vyanjana context to tell `logoṃ` लोगों from ॐ). Normal and
// Romanized are kept as they were.
func isOmOnlyAtWordStart(from, to *scriptdata.ScriptData) bool {
	return from.ScriptType == scriptdata.ScriptTypeOther && to.ScriptType == scriptdata.ScriptTypeOther &&
		(isStandardScheme(from.ScriptName) || isStandardScheme(to.ScriptName))
}

// ---------------------------------------------------------------------------------------------
// Their callers
// ---------------------------------------------------------------------------------------------

// transliteratePlainFast is a one-shot plain transliteration (see the top of the file)
func transliteratePlainFast(
	text string,
	from, to *scriptdata.ScriptData,
	useNativeNumerals, includeInherentVowel bool,
) string {
	if from.ScriptType == scriptdata.ScriptTypeBrahmic {
		return fromBrahmicFast(text, from, to, useNativeNumerals)
	}
	var out []byte
	var at int
	if to.ScriptType == scriptdata.ScriptTypeBrahmic {
		out, at, _, _ = otherToBrahmicFast(
			text, TypingCheckpoint{}, from, to, useNativeNumerals, includeInherentVowel, false, nil)
	} else {
		out, at, _, _ = otherToOtherFast(
			text, TypingCheckpoint{}, from, to, useNativeNumerals, isOmOnlyAtWordStart(from, to), false, nil)
	}
	return outputString(out, at)
}

// CanTypeFast reports that the keys for `to` can be transliterated with TransliterateKeysFast: every
// script but Normal, which has no typing map
func CanTypeFast(to *scriptdata.ScriptData) bool {
	return to.ScriptName != "Normal"
}

// TypingAlias is the character that `key` is typed as, for a script of CanTypeFast (one character
// each, see applyTypingInputAliases): the Vedic svaras of Tamil-Extended
func TypingAlias(key rune, to *scriptdata.ScriptData) rune {
	if (key == '_' || key == '\'') && isScriptTamilExt(to.ScriptName) {
		if key == '_' {
			return '↓'
		}
		return '↑'
	}
	return key
}

// TransliterateKeysFast is the typing transliteration of `keys` from `checkpoint` on (see
// otherToBrahmicFast), for a script of CanTypeFast. The output is written to `out`, which is made
// longer if needed.
//
// It returns the output of the keys from the checkpoint, the buffer, the length of the context and
// the next checkpoint.
func TransliterateKeysFast(
	keys string,
	checkpoint TypingCheckpoint,
	normal, to *scriptdata.ScriptData,
	useNativeNumerals, includeInherentVowel bool,
	out []byte,
) (output, buffer []byte, contextLength int, next TypingCheckpoint) {
	var at int
	if to.ScriptType == scriptdata.ScriptTypeBrahmic {
		out, at, contextLength, next = otherToBrahmicFast(
			keys, checkpoint, normal, to, useNativeNumerals, includeInherentVowel, true, out)
	} else {
		out, at, contextLength, next = otherToOtherFast(
			keys, checkpoint, normal, to, useNativeNumerals, isOmOnlyAtWordStart(normal, to), true, out)
	}
	return out[:at], out, contextLength, next
}
