package transliterate

// The transliteration engine (the one of engine.rs of the Rust package). The input is read once, from
// the start to the end, by two functions:
//
//   - step reads the text at a position, whatever it is:
//     1. A character that is copied as it is (space, punctuation, an ASCII digit when native numerals
//     are off) or a preserved custom character.
//     2. Step 1 (matcher.go): the longest text of the text to krama map at this position.
//     3. Step 2: a character without a match (or a match without a krama of its own) is the krama with
//     the same text. An unknown character is copied.
//
//     Before an item is written `join` looks at the last ones: between a brahmic and an `other` script
//     the inherent vowel, the halant and the mAtrA form of a vowel depend on what came before. After it
//     the custom rules of the enabled options are applied (custom_rules.go).
//   - readUsual is a loop for the usual characters, the ones that are read on their own and written as
//     one krama. What to do with one is a number of the action table of the script
//     (scriptdata/usual_chars.go), and one check tells if the next character could make a longer text
//     with it. Everything else is left to step: the loop only makes the usual case fast.
//
// Tamil-Extended has its own handling in Step 1 (tamil_ext.go) and when writing.

import (
	"encoding/binary"
	"slices"
	"strings"
	"unicode/utf8"
	"unsafe"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

const (
	kindNone     = scriptdata.ListKindNone
	kindAnya     = scriptdata.ListKindAnya
	kindVyanjana = scriptdata.ListKindVyanjana
	kindMatra    = scriptdata.ListKindMatra
	kindSvara    = scriptdata.ListKindSvara
)

// mode is how the items read before are used, from the types of the two scripts
type mode uint8

const (
	// brahmic -> brahmic, or other -> other without typing: not at all
	modeNone mode = iota
	// the inherent vowel (schwa) is written after a vyanjana
	modeBrahmicToOther
	// a vowel after a vyanjana is its mAtrA, a vyanjana without a vowel takes the halant
	modeOtherToBrahmic
	// typing (Normal) into an `other` script: only the length of the context is used
	modeTypingToOther
)

// Config is what a transliteration works with: the data of the two scripts, and the options resolved
// once
type Config struct {
	from, to *scriptdata.ScriptData
	// the brahmic script of the two (`to` if there is none)
	brahmic *scriptdata.ScriptData
	mode    mode
	// The map that is read: the keys of the target script (in typing mode, or with the
	// `normal_to_all:use_typing_chars` option), else the one of the source script
	readMap *scriptdata.Map
	// the custom characters of the target script, if its keys are read
	customs []scriptdata.CustomChar
	// what joins the items: the halant (to a brahmic script), else the inherent vowel
	joiner     *scriptdata.Krama
	typingMode bool

	UseNativeNumerals    bool
	IncludeInherentVowel bool

	// the rules of the enabled custom options
	customRules []scriptdata.Rule
	// the `all_to_normal:preserve_specific_chars` option: the typing map of the source script, whose
	// keys are written for its custom characters
	preservedChars *scriptdata.TypingMap
}

// Init sets an empty Config to the one of two scripts, without custom options
func (c *Config) Init(from, to *scriptdata.ScriptData, typingMode bool) {
	c.from, c.to, c.brahmic, c.readMap = from, to, to, &from.Map
	c.UseNativeNumerals = true
	c.joiner = &to.Kramas[scriptdata.KramaSchwa]
	if to.IsBrahmic {
		c.joiner = &to.Kramas[scriptdata.KramaHalant]
	}
	switch {
	case from.IsBrahmic && !to.IsBrahmic:
		c.mode, c.brahmic = modeBrahmicToOther, from
	case !from.IsBrahmic && to.IsBrahmic:
		c.mode = modeOtherToBrahmic
	case typingMode:
		c.mode = modeTypingToOther
	}
	if typingMode {
		c.typingMode = true
		c.readTypingChars()
	}
}

// readTypingChars: the keys of the target script are read
func (c *Config) readTypingChars() {
	typingMap := c.to.TypingMap()
	c.readMap, c.customs = &typingMap.Map, typingMap.Customs
}

// hasUsualLoop reports that readUsual can read the text
func (c *Config) hasUsualLoop() bool {
	return len(c.customRules) == 0 && c.preservedChars == nil && c.customs == nil && !c.from.IsTamilExt &&
		!(c.mode == modeOtherToBrahmic && c.IncludeInherentVowel)
}

// item is what is read at a position: a krama, or a text that is copied
type item struct {
	// the text read
	text string
	// its kind in the brahmic script of the pair
	kind     scriptdata.ListKind
	isHalant bool
	// typing: longer keys start with this one, the context is kept while they can follow
	hasNext bool
	// nothing before it matters for what comes after it
	endsContext bool
	// what is written for it: the text, if it has no kramas
	output string
	kramas []int16
}

// checkpoint is where typing can resume: a place between two tokens of the input
type checkpoint struct {
	// position in the input
	inPos int
	// length of the output for the input before it, which is settled
	outLen int
	// the context there
	prev prevItems
}

// Checkpoints are the two places where the next key can resume
type Checkpoints struct {
	// before the last token
	beforeLast checkpoint
	// after it, or the same as beforeLast if every key can change it
	end checkpoint
	// the entry of the map of the last token, nil for a character without one
	lastEntry *scriptdata.Entry
}

// forText is the one for `text`, which goes on after `end`. The last token is only read again if the
// next character continues it, or is a combining mark (which can split it, see splitBeforeMark).
func (c *Checkpoints) forText(text string) checkpoint {
	key, _ := decodeRune(text, c.end.inPos)
	if isLatinCombiningMark(key) || (c.lastEntry != nil && c.lastEntry.Next(key) >= 0) {
		return c.beforeLast
	}
	return c.end
}

// Run is a pass over an input. (It can be used again for the next one, for typing.)
type Run struct {
	Config Config
	text   string
	// the byte of `text` that is read next
	pos int
	out []byte
	// Where each text written starts, only kept when there are custom rules (which replace the last ones)
	pieces []int
	// The last items read. The kinds are the ones of the brahmic script of the pair (in both directions),
	// the texts were the ones of the input.
	prev prevItems
	// the entry of the map that was read last, nil for a character without one
	lastEntry *scriptdata.Entry
	// typing: the text starts inside a word, whose start is not in the context any more
	startsInWord bool
	// typing: ॐ at the end of the text was split (splitOm)
	isOmSplitAtEnd bool
	// what readUsual uses: the action table of the source script (nil if it can not read the text), and
	// the bits of the items that are left to step
	usual     *scriptdata.UsualChars
	usualSlow uint32
	// From Tamil-Extended: the superscript that was read with the match before it (the halant, mAtrA or
	// Vedic svaras in between are read next), it is skipped. -1 if there is none.
	skippedSuperscript int
}

func (r *Run) transliterate(text string) string {
	config, size := &r.Config, len(text)
	if config.to.IsBrahmic {
		// enough also for 3-byte -> 4-byte scripts (Devanagari -> Brahmi), and ASCII -> 3 bytes
		size += size / 2
		if !config.from.IsBrahmic {
			size *= 2
		}
	}
	r.start(text, 0, 0, make([]byte, 0, size+room))
	if config.hasUsualLoop() {
		r.usual, r.usualSlow = config.from.UsualChars(), scriptdata.UsualSlow
		if !config.UseNativeNumerals {
			r.usualSlow |= scriptdata.UsualIsASCIIDigit
		}
	}
	for r.pos < len(text) {
		if r.usual != nil && !r.isAfterSuperscript() {
			if config.mode == modeNone {
				r.readUsual()
			} else {
				r.readUsualJoined()
			}
			if r.pos == len(text) {
				break
			}
		}
		r.step()
	}
	r.finish()
	// (the bytes are not used any more, the conversion of strings.Builder)
	return unsafe.String(unsafe.SliceData(r.out), len(r.out))
}

// start sets the state at the start of an input
func (r *Run) start(text string, pos int, prev prevItems, out []byte) {
	r.text, r.pos, r.prev, r.out = text, pos, prev, out
	r.lastEntry, r.startsInWord, r.isOmSplitAtEnd, r.skippedSuperscript = nil, false, false, -1
}

// EndsInWord reports whether what is typed after `text` goes on in a word (false if ॐ is read anywhere)
func (r *Run) EndsInWord(text string) bool {
	return isOmOnlyAtWordStart(r.Config.from, r.Config.to) && endsInWord(text)
}

// TypeText is the typing transliteration of all of `text` (Normal), which goes on after the text of
// `checkpoints`. They are set to where the next key can resume. Only what is new is written.
// startsInWord: the character typed before `text` belongs to the same word.
//
// It returns the length of the output before that, which did not change, the new output (until the next
// call), and the length of the context (0 if it can be cleared).
func (r *Run) TypeText(text string, startsInWord bool, checkpoints *Checkpoints) (int, []byte, int) {
	start := checkpoints.forText(text)
	r.start(text, start.inPos, start.prev, r.out[:0])
	r.startsInWord = startsInWord
	checkpoints.beforeLast = start
	for r.pos < len(text) {
		if r.canResume() {
			checkpoints.beforeLast = checkpoint{r.pos, start.outLen + len(r.out), r.prev}
		}
		r.step()
	}
	checkpoints.end, checkpoints.lastEntry = checkpoints.beforeLast, r.lastEntry
	if r.canResume() {
		checkpoints.end = checkpoint{r.pos, start.outLen + len(r.out), r.prev}
	}
	r.prev.clearIfSyllable()
	r.finish()
	return start.outLen, r.out, r.prev.count()
}

// canResume reports that there can be a checkpoint at `pos`. A token is read only from the text from its
// start, so the next key changes only the last one. That is not so:
//   - after ॐ inside a word at the end of the text: it is split after the longest match, which can
//     change when the next key extends it
//   - to Tamil-Extended after a superscript: a mAtrA goes before one that is already written
func (r *Run) canResume() bool { return !r.isOmSplitAtEnd && !r.isAfterSuperscript() }

func (r *Run) startPiece() {
	if len(r.Config.customRules) > 0 {
		r.pieces = append(r.pieces, len(r.out))
	}
}

func (r *Run) putText(text string) {
	if text != "" {
		r.startPiece()
		r.out = append(r.out, text...)
	}
}

// put writes a krama whose text is all in its Word
func (r *Run) put(krama *scriptdata.Krama) {
	if krama.Len > 0 {
		r.startPiece()
	}
	end := len(r.out) + int(krama.Len)
	r.out = binary.LittleEndian.AppendUint64(r.out, krama.Word)[:end]
}

// putKrama writes the text of a krama of the target script, nothing if there is none (-1)
func (r *Run) putKrama(index int16) {
	krama := &r.Config.to.Kramas[uint16(index)%scriptdata.KramasLen]
	if krama.Len <= scriptdata.WordLen {
		r.put(krama)
	} else {
		r.putText(r.Config.to.KramaTexts[index])
	}
}

// isAfterSuperscript reports that the output ends with a Tamil-Extended superscript: a mAtrA, halant or
// Vedic svara written next goes before it
func (r *Run) isAfterSuperscript() bool {
	return r.Config.to.IsTamilExt && endsWithSuperscript(r.out)
}

func endsWithSuperscript(out []byte) bool {
	// (the last byte tells it for most characters)
	if n := len(out); n == 0 || out[n-1] < 0xB2 || out[n-1] > 0xB4 {
		return false
	}
	last, _ := utf8.DecodeLastRune(out)
	return scriptdata.IsSuperscript(last)
}

// moveBeforeSuperscript (to Tamil-Extended, after an item was written from `start` on): if a superscript
// is before it, a mAtrA / halant or a Vedic svara goes before the superscript, and of a mAtrA which
// starts with the halant (்ரு²) only that.
func (r *Run) moveBeforeSuperscript(start int, kind scriptdata.ListKind) {
	if !endsWithSuperscript(r.out[:start]) {
		return
	}
	item, halant, moved := r.out[start:], r.Config.to.Halant, 0
	last, _ := utf8.DecodeLastRune(item)
	if strings.HasPrefix(string(item), halant) && (kind == kindMatra || len(item) == len(halant)) {
		moved = len(halant)
	} else if kind == kindMatra || isVedicSvara(last) {
		moved = len(item)
	}
	_, size := utf8.DecodeLastRune(r.out[:start])
	superscript := string(r.out[start-size : start])
	copy(r.out[start-size:], item[:moved])
	copy(r.out[start-size+moved:], superscript)
}

// needsJoiner reports that the last item is a vyanjana that still needs the inherent vowel or halant
func (r *Run) needsJoiner() bool {
	switch r.Config.mode {
	case modeBrahmicToOther:
		return r.prev.endsWithVyanjana()
	case modeOtherToBrahmic:
		return r.prev.lastIsVyanjana()
	}
	return false
}

// join is called before an item is written: it writes what the vyanjana before it still needs (the
// inherent vowel, the halant, or the item itself as its mAtrA), then adds the item to the context.
//
// It returns true when the item was written here.
func (r *Run) join(item *item) (isWritten bool) {
	config, kind := &r.Config, item.kind
	switch config.mode {
	case modeNone:
		return false
	case modeTypingToOther:
		kind = kindNone
	}
	// the syllable is complete, an `anya` after it starts with an empty context
	if kind == kindAnya {
		r.prev.clearIfSyllable()
	}
	isNuqta := item.text == config.brahmic.Nuqta
	if config.mode == modeBrahmicToOther {
		if kind != kindMatra && !item.isHalant && !isNuqta && r.needsJoiner() {
			r.put(config.joiner)
		}
	} else if config.mode == modeOtherToBrahmic {
		start, afterVyanjana := len(r.out), r.prev.lastIsVyanjana()
		// default transliteration behavior (without schwa deletion)
		owesHalant := afterVyanjana && !item.isHalant
		if config.IncludeInherentVowel {
			// the skipped halant is added when a vyanjana follows
			owesHalant = kind == kindVyanjana && r.prev.endsWithVyanjana()
		}
		isWritten = afterVyanjana && (kind == kindSvara || kind == kindMatra)
		switch {
		case isWritten && kind == kindSvara:
			svara := int16(-1)
			if len(item.kramas) > 0 {
				svara = item.kramas[0]
			}
			r.putKrama(int16(config.to.Kramas[uint16(svara)%scriptdata.KramasLen].AfterVyanjana))
		case isWritten:
			r.putText(item.text)
		case owesHalant:
			r.put(config.joiner)
		}
		if config.to.IsTamilExt {
			r.moveBeforeSuperscript(start, kindMatra)
		}
	}
	if config.typingMode && !item.hasNext && kind != kindVyanjana && !r.isAfterSuperscript() &&
		!(config.to.IsTamilExt && item.endsWithSuperscript(config.to)) {
		r.prev.clear()
	} else {
		// (Typing: the context is also kept after a superscript, so that a Vedic svara typed next goes
		// before it, eg `RR` -> `ரூ²`)
		r.prev.push(kind, isNuqta)
	}
	return isWritten
}

func (i *item) endsWithSuperscript(to *scriptdata.ScriptData) bool {
	return len(i.kramas) > 0 && to.Kramas[uint16(i.kramas[len(i.kramas)-1])%scriptdata.KramasLen].EndsWithSuperscript
}

// write writes an item, which was read from `start` on
func (r *Run) write(item *item, start int) {
	config := &r.Config
	hasRules := len(config.customRules) > 0
	if !r.join(item) {
		itemStart := len(r.out)
		r.putText(item.output)
		for i, krama := range item.kramas {
			r.putKrama(krama)
			// The rules see every piece of a match, not only the last: Romanized sh (स्ह) -> ස්‍හ with the
			// Sinhala conjunct ZWJ, Sinhala ඟ (ङ्ग) -> nga, or -> ंग with the anusvAra option
			if hasRules && i+1 < len(item.kramas) {
				r.applyCustomRules(start, item.kramas[:i+1], item.kramas[i+1])
			}
		}
		if config.to.IsTamilExt && len(item.kramas) > 0 {
			r.moveBeforeSuperscript(itemStart, config.to.KramaKind(item.kramas[len(item.kramas)-1]))
		}
	}
	if item.endsContext {
		r.prev.clear()
	}
	if hasRules && len(item.kramas) > 0 {
		r.applyCustomRules(start, item.kramas, afterMatch)
	}
}

// readPreservedChar gives the key of `ch`, if that is a custom character of the source script whose key
// is written (unless it starts a longer text, the Sinhala ZWJ + al-lakuna `‍්` is a halant)
func (r *Run) readPreservedChar(ch rune, item *item) bool {
	typingMap := r.Config.preservedChars
	for i := len(typingMap.Customs) - 1; i >= 0; i-- {
		custom := &typingMap.Customs[i]
		if custom.Text != string(ch) || r.isOnlyReadInLongerText(ch) {
			continue
		}
		item.text, item.kind = custom.Text, custom.Kind
		if custom.Key >= 0 {
			item.output = typingMap.Map.Entries[custom.Key].Text
		}
		return true
	}
	return false
}

// step reads the text at `pos` and writes it: one character or the longest text of the map there
func (r *Run) step() {
	start := r.pos
	var item item
	if r.read(&item) {
		r.write(&item, start)
	}
}

// read sets `item` (which is empty) to the one at `pos`, it returns false if nothing is written for it
func (r *Run) read(item *item) bool {
	config, start := &r.Config, r.pos
	from := config.from
	ch, size := decodeRune(r.text, start)
	r.pos += size
	if r.skippedSuperscript >= 0 && start >= r.skippedSuperscript {
		// a Tamil-Extended superscript that was read with a match before it (and is not inside another)
		isSkipped := start == r.skippedSuperscript
		r.skippedSuperscript = -1
		if isSkipped {
			return false
		}
	}
	if config.preservedChars != nil && r.readPreservedChar(ch, item) {
		return true
	}

	// Step 1: Search for the character in the text to krama map
	first := config.readMap.Chars.Get(ch)
	isKeptDigit := !config.UseNativeNumerals && ch >= '0' && ch <= '9'
	r.lastEntry = nil
	if first < scriptdata.DirectKramaFlag && !isKeptDigit {
		r.lastEntry = r.matchTextToKrama(&config.readMap.Entries[first], start)
	}
	if entry := r.lastEntry; entry != nil {
		item.text, item.hasNext = entry.Text, entry.HasNext()
		if config.customs != nil && entry.Custom >= 0 {
			// A key that is a custom script character of the target script
			custom := &config.customs[entry.Custom]
			item.kind, item.output = custom.Kind, custom.Text
			return true
		}
		item.kind, item.kramas = entry.Kind, entry.Krama
		// (a Tamil-Extended mAtrA can start with the halant: ்ரு²)
		item.isHalant = entry.SingleKrama() == scriptdata.KramaHalant ||
			(from.IsTamilExt && strings.HasPrefix(entry.Text, from.Halant))
		if config.mode == modeOtherToBrahmic {
			// only the start of longer keys with a krama of its own keeps the context
			item.hasNext = item.hasNext && entry.HasKrama
		}
	} else {
		// Step 2: Search for it in the krama texts
		krama := int16(-1)
		if !isKeptDigit {
			krama = from.KramaOfChar(ch)
		}
		item.text = r.text[start : start+size]
		if krama >= 0 {
			item.kind, item.isHalant = scriptdata.KindOfKrama(krama), krama == scriptdata.KramaHalant
			item.kramas = oneKrama[krama : krama+1]
		}
	}
	if len(item.kramas) > 0 && item.kramas[0] != -1 || len(item.kramas) > 1 {
		return true
	}

	// Not read as any krama: written as it is. A ZWJ / ZWNJ only changes how a Brahmic text is shown (a
	// conjunct, half form or the eyelash ra र‍्), it is not written in Normal / Romanized and does not end
	// the syllable: क्‍ष and क‍्ष are kSha (were k‍Sha and ka‍Sha)
	if config.mode == modeBrahmicToOther && (ch == zwj || ch == zwnj) {
		return false
	}
	// (the start of longer keys keeps the context in typing, like `c` of `ch`)
	isPrefix := len(item.kramas) > 0
	item.kind, item.kramas, item.output = kindNone, nil, item.text
	item.isHalant = item.text == config.brahmic.Halant
	item.hasNext = item.hasNext && isPrefix
	item.endsContext = !isKeptDigit && !(isPrefix && config.typingMode)
	return true
}

// oneKrama[i:i+1] is the list of one krama
var oneKrama = func() (kramas [scriptdata.KramasLen]int16) {
	for i := range kramas {
		kramas[i] = int16(i)
	}
	return kramas
}()

// finish writes the inherent vowel / halant that a last vyanjana still needs
func (r *Run) finish() {
	config := &r.Config
	if r.needsJoiner() && !(config.mode == modeOtherToBrahmic && config.IncludeInherentVowel) {
		start := len(r.out)
		r.put(config.joiner)
		if config.to.IsTamilExt {
			r.moveBeforeSuperscript(start, kindMatra)
		}
	}
}

// room is the free bytes in the output at the start of a step of readUsual, which writes at most two
// texts of 8 bytes
const room = 32

// readUsual reads the usual characters from `pos` on, up to one that is left to step (or to the end of
// the output, which is made longer in the next call). No item depends on the one before.
//
// The text is read and the output is written with pointers: with the slices and their bounds checks there
// are not enough registers for the loop.
func (r *Run) readUsual() {
	r.out = slices.Grow(r.out, room)
	text, pos, at, lastAt := r.text, r.pos, len(r.out), cap(r.out)-room
	in, out := unsafe.Pointer(unsafe.StringData(text)), unsafe.Pointer(unsafe.SliceData(r.out))
	table, kramas, slow := r.usual, r.Config.to.Kramas, r.usualSlow
	index, size := usualChar(load(text, in, pos), table.Block)
	for at <= lastAt {
		item, end := table.Items[index%scriptdata.UsualItemsLen], pos+size
		next, nextSize := usualChar(load(text, in, end), table.Block)
		if isUnusual(item, next, slow) {
			break
		}
		krama := &kramas[item>>scriptdata.UsualKramaShift%scriptdata.KramasLen]
		if krama.Len > scriptdata.WordLen {
			break
		}
		pos = end
		if item&scriptdata.UsualCopy != 0 {
			storeAt(out, at, uint64(index))
			at++
		} else {
			storeAt(out, at, krama.Word)
			at += int(krama.Len)
			if krama.EndsWithSuperscript {
				break
			}
		}
		index, size = next, nextSize
	}
	r.pos, r.out = pos, r.out[:at]
}

// readUsualJoined is readUsual with the joiner after a vyanjana (the inherent vowel or the halant, see
// join)
func (r *Run) readUsualJoined() {
	r.out = slices.Grow(r.out, room)
	text, pos, at, lastAt := r.text, r.pos, len(r.out), cap(r.out)-room
	in, out := unsafe.Pointer(unsafe.StringData(text)), unsafe.Pointer(unsafe.SliceData(r.out))
	table, kramas, slow := r.usual, r.Config.to.Kramas, r.usualSlow
	toBrahmic := r.Config.to.IsBrahmic
	joiner, joinerLen, afterVyanjana := r.Config.joiner.Word, int(r.Config.joiner.Len), uint32(0)
	if r.needsJoiner() {
		afterVyanjana = 1
	}
	index, size := usualChar(load(text, in, pos), table.Block)
	for at <= lastAt {
		item, end := table.Items[index%scriptdata.UsualItemsLen], pos+size
		next, nextSize := usualChar(load(text, in, end), table.Block)
		if isUnusual(item, next, slow) {
			if item, end = r.followUsual(pos); item&slow != 0 {
				break
			}
			next, nextSize = usualChar(load(text, in, end), table.Block)
		}
		// (there is no branch to mispredict on what depends on the item before: a svara after a vyanjana is
		// its mAtrA, and the joiner is always stored, only its length depends on the condition)
		i := item >> scriptdata.UsualKramaShift & 0xff
		if toBrahmic {
			i ^= (i ^ uint32(kramas[i%scriptdata.KramasLen].AfterVyanjana)) & -(afterVyanjana & (item >> 29))
		}
		krama := &kramas[i%scriptdata.KramasLen]
		if krama.Len > scriptdata.WordLen {
			break
		}
		storeAt(out, at, joiner)
		at += joinerLen & -int(afterVyanjana&(item>>24))
		afterVyanjana = item >> 25 & 1
		pos = end
		if item&scriptdata.UsualCopy != 0 {
			storeAt(out, at, uint64(index))
			at++
		} else {
			storeAt(out, at, krama.Word)
			at += int(krama.Len)
			if krama.EndsWithSuperscript {
				break
			}
		}
		index, size = next, nextSize
	}
	if pos != r.pos {
		r.pos, r.out = pos, r.out[:at]
		r.prev.clear()
		if afterVyanjana != 0 {
			r.prev.push(kindVyanjana, false)
		}
	}
}

// followUsual reads the longest text of the map at `pos`, it returns its item and its end. The item is a slow
// one if the text is left to step.
func (r *Run) followUsual(pos int) (uint32, int) {
	m := &r.Config.from.Map
	ch, size := decodeRune(r.text, pos)
	index := m.Chars.Get(ch)
	if index >= scriptdata.DirectKramaFlag {
		return scriptdata.UsualSlow, pos
	}
	entry := &m.Entries[index]
	for next := int(index); next >= 0; next = entry.Next(ch) {
		entry = &m.Entries[next]
		pos += size
		ch, size = decodeRune(r.text, pos)
	}
	// (a combining mark can split the text, see splitBeforeMark)
	if isLatinCombiningMark(ch) {
		return scriptdata.UsualSlow, pos
	}
	return entry.Usual, pos
}

// isUnusual reports that the character with the index `next` can make a longer text with the one of
// `item`, or that `item` is one for step (`slow`)
func isUnusual(item, next, slow uint32) bool {
	return next == item&scriptdata.UsualNext0Mask ||
		next == item>>scriptdata.UsualNext1Shift&0xff ||
		item&(slow|next<<18&scriptdata.UsualNextNoIndex) != 0
}

// usualChar is the index in scriptdata.UsualChars.Items of the character which starts with the bytes `c`,
// and its length (not used without an index)
func usualChar(c, block uint32) (index uint32, size int) {
	if c&scriptdata.UsualBlockMask == block {
		return 0x80 | c>>2&0x40 | c>>16&0x3f, 3
	}
	if c&0x80 == 0 {
		return c & 0x7f, 1
	}
	return scriptdata.UsualNoIndex, 1
}

// load reads the 4 bytes at `pos` of `text` (whose data is at `in`) as a little-endian number, there can be
// less at its end
func load(text string, in unsafe.Pointer, pos int) uint32 {
	if pos+4 <= len(text) {
		return binary.LittleEndian.Uint32((*[4]byte)(unsafe.Add(in, pos))[:])
	}
	return loadEnd(text, pos)
}

// loadEnd is load without the pointer. At the end of the text it is 0x80, which is no character.
//
//go:noinline
func loadEnd(text string, pos int) uint32 {
	if pos >= len(text) {
		return 0x80
	}
	c := uint32(0)
	for i := min(pos+4, len(text)) - 1; i >= pos; i-- {
		c = c<<8 | uint32(text[i])
	}
	return c
}

// storeAt writes the 8 bytes of a little-endian number at `at`
func storeAt(p unsafe.Pointer, at int, word uint64) {
	binary.LittleEndian.PutUint64((*[8]byte)(unsafe.Add(p, at))[:], word)
}
