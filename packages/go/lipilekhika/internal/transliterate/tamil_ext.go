package transliterate

// From Tamil-Extended: an aspirated / voiced consonant is the Tamil consonant + a superscript number (க²
// is ख), and the writer puts the halant, the mAtrA and the Vedic svaras **before** the superscript (க்² is
// ख्, கி⁴ is घि). So the superscript is read with the consonant before these. (Going to it these are
// written before the superscript, see moveBeforeSuperscript.)

import (
	"strings"
	"unicode/utf8"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

// skipChar moves `pos` after the character there if it is one that `is` tells
func (r *Run) skipChar(pos *int, is func(rune) bool) bool {
	ch, size := decodeRune(r.text, *pos)
	if size == 0 || !is(ch) {
		return false
	}
	*pos += size
	return true
}

// superscriptAfterSvaras is the superscript at `pos` or after the Vedic svaras there, -1 if there is
// none. `pos` is moved to it.
func (r *Run) superscriptAfterSvaras(pos *int) rune {
	for r.skipChar(pos, isVedicSvara) {
	}
	if ch, _ := decodeRune(r.text, *pos); scriptdata.IsSuperscript(ch) {
		return ch
	}
	return -1
}

// matchWithLaterSuperscript: the match `entry`, which ends at `pos`, followed by a superscript that comes
// after a halant or a mAtrA and Vedic svaras, as the writer puts them before it:
//
//	[halant | mAtrA | mAtrA mAtrA]? svara* superscript
//
// eg. க்² (ख्), கி⁴ (घि), கொ⁴ (घो as ெ + ா), க॒॑⁴ (घ॒॑), க்॒² (ख्॒), கி॒⁴ (घि॒), ரு॒॑² (ऋ॒॑).
//
// In the match the superscript takes the place of these, which are read next. It is then skipped
// (skippedSuperscript).
//
// It returns the entry of the match with the superscript, nil if it is not so.
func (r *Run) matchWithLaterSuperscript(entry *scriptdata.Entry) *scriptdata.Entry {
	from, pos := r.Config.from, r.pos
	isHalant := func(ch rune) bool { return from.KramaOfChar(ch) == scriptdata.KramaHalant }
	isMatra := func(ch rune) bool { return scriptdata.KindOfKrama(from.KramaOfChar(ch)) == kindMatra }
	// Up to 2 mAtrA runes for split/two-part vowel signs (e.g. கொ⁴ = க + ெ + ா + ⁴)
	if !r.skipChar(&pos, isHalant) && r.skipChar(&pos, isMatra) {
		r.skipChar(&pos, isMatra)
	}
	hasSign := pos > r.pos
	superscript := r.superscriptAfterSvaras(&pos)
	// no superscript is being skipped, or (with only svaras in between) the skipped one is inside this
	// match: the ² of க்² in க்²ரு॑² (खृ॑)
	canSkip := r.skippedSuperscript < 0 || (!hasSign && r.skippedSuperscript < r.pos)
	if superscript < 0 || pos == r.pos || !canSkip {
		return nil
	}
	next := entry.Next(superscript)
	if next < 0 {
		return nil
	}
	r.skippedSuperscript = pos
	return &from.Map.Entries[next]
}

// splitBeforeHalantMatra: the match `entry` ends with a halant, or a halant + a letter, that cannot be
// continued (ல் and ல்ர are the start of ல்ரி² ல்ரீ² (ऌ ॡ)), but the halant starts a mAtrA ending in a
// superscript (்ரு² ்ரூ² ்ல்ரி² ்ல்ரீ²): stop the match before the halant, so ல்ரு² is read as ல + ்ரு² (लृ)
// and ல்ல்ரி² as ல + ்ல்ரி² (लॢ, like க்ல்ரி² कॢ)
//
// It returns the entry of the text before the halant, `pos` is then moved there. nil if it is not so.
func (r *Run) splitBeforeHalantMatra(entry *scriptdata.Entry) *scriptdata.Entry {
	from := r.Config.from
	// the halant is the last char of the match, or the one before it
	at := strings.LastIndex(entry.Text, from.Halant)
	if at <= 0 || utf8.RuneCountInString(entry.Text[at:]) > 2 {
		return nil
	}
	head, tail := entry.Text[:at], entry.Text[at:]
	// Ensure `tail` sits verbatim right before `r.pos` (no skipped superscript in between)
	if !strings.HasSuffix(r.text[:r.pos], tail) {
		return nil
	}
	// Walk from the halant through the trie to the superscript (past any Vedic svaras)
	matra := entryOf(&from.Map, tail)
	pos := r.pos
	for matra != nil {
		ch, size := decodeRune(r.text, pos)
		next := -1
		if size > 0 && !scriptdata.IsSuperscript(ch) {
			next = matra.Next(ch)
		}
		if next < 0 {
			break
		}
		matra = &from.Map.Entries[next]
		pos += size
	}
	if matra == nil {
		return nil
	}
	next := matra.Next(r.superscriptAfterSvaras(&pos))
	headEntry := entryOf(&from.Map, head)
	if next < 0 || headEntry == nil || scriptdata.KindOfKrama(from.Map.Entries[next].SingleKrama()) != kindMatra {
		return nil
	}
	r.pos -= len(tail)
	return headEntry
}

// taExtWalk follows the map from its text `entry` to the longest text, and moves `pos` with it.
//
// A superscript which was read with the match before (skippedSuperscript) is left out of the text:
// க்⁴ரு² -> ghR
func (r *Run) taExtWalk(entry *scriptdata.Entry) *scriptdata.Entry {
	entries := r.Config.readMap.Entries
	for {
		ch, size := decodeRune(r.text, r.pos)
		if r.skippedSuperscript >= 0 && scriptdata.IsSuperscript(ch) {
			if r.skippedSuperscript != r.pos {
				next := entry.Next(ch)
				if next < 0 {
					return nil
				}
				entry = &entries[next]
			}
			r.pos += size
			ch, size = decodeRune(r.text, r.pos)
		}
		if !entry.HasNext() {
			return entry
		}
		if withSuperscript := r.matchWithLaterSuperscript(entry); withSuperscript != nil {
			return withSuperscript
		}
		if size == 0 {
			return entry
		}
		next := entry.Next(ch)
		if next < 0 {
			if head := r.splitBeforeHalantMatra(entry); head != nil {
				return head
			}
			return entry
		}
		entry = &entries[next]
		r.pos += size
	}
}
