package transliterate

import (
	"unicode/utf8"
	"unsafe"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

var asciiDigitStrs = [10]string{"0", "1", "2", "3", "4", "5", "6", "7", "8", "9"}

// decodeNextRune decodes the UTF-8 rune starting at text[pos] with an inline ASCII fast path.
func decodeNextRune(text string, pos int) (rune, int) {
	b := text[pos]
	if b < utf8.RuneSelf {
		return rune(b), 1
	}
	return utf8.DecodeRuneInString(text[pos:])
}

func takeOutBuf(scratch *TransliterateScratch, capHint int) []byte {
	if scratch != nil && cap(scratch.out) >= capHint {
		return scratch.out[:0]
	}
	return make([]byte, 0, capHint)
}

func finishFastOut(out []byte, scratch *TransliterateScratch, contextLen int) TransliterateOutput {
	if scratch != nil {
		output := string(out)
		scratch.out = out
		return TransliterateOutput{Output: output, ContextLength: contextLen}
	}
	if len(out) == 0 {
		return TransliterateOutput{Output: "", ContextLength: contextLen}
	}
	// `out` was freshly allocated for this call and is never mutated again
	// (same zero-copy conversion used by stdlib `strings.Builder.String`).
	return TransliterateOutput{
		Output:        unsafe.String(unsafe.SliceData(out), len(out)),
		ContextLength: contextLen,
	}
}

// signHasBaseStr checks whether text[:bytePos] ends with a syllable base for a dead-consonant
// sign (Tamil anusvAra ம்) directly over UTF-8 without a cursor buffer.
func signHasBaseStr(s *scriptdata.ScriptData, text string, bytePos int) bool {
	end := bytePos
	for end > 0 {
		r, size := utf8.DecodeLastRuneInString(text[:end])
		if !isVedicSvaraTail(r, size > 0) {
			break
		}
		end -= size
	}
	if end == 0 {
		return false
	}
	prev, prevSize := utf8.DecodeLastRuneInString(text[:end])
	if prevSize == 0 {
		return false
	}
	kramaIndex := kramaIndexOfChar(s, prev)
	if kramaIndex < 0 {
		prevStart := end - prevSize
		if prevStart > 0 {
			_, prev2Size := utf8.DecodeLastRuneInString(text[:prevStart])
			if prev2Size > 0 {
				if mapIndex := s.TextToKramaMapIndex(text[prevStart-prev2Size:end], false); mapIndex >= 0 {
					if krama := s.TextToKramaMapArr[mapIndex].Value.Krama; len(krama) > 0 {
						kramaIndex = int(krama[len(krama)-1])
					}
				}
			}
		}
	}
	if kramaIndex < 0 || kramaIndex >= len(s.KramaMeta) {
		return false
	}
	switch s.KramaMeta[kramaIndex].Kind {
	case scriptdata.ListKindVyanjana, scriptdata.ListKindSvara, scriptdata.ListKindMatra:
		return true
	}
	return false
}

// nfdSplitBeforeMarkedLetterStr handles decomposed Latin (NFD) splitting directly on `text`.
func nfdSplitBeforeMarkedLetterStr(
	lookupData *scriptdata.ScriptData,
	textToKramaMap []scriptdata.TextMapEntry,
	useTypingMap bool,
	matchIndex int,
	matchedText string,
	mark rune,
) int {
	if !isLatinCombiningMark(mark) || containsRune(textToKramaMap[matchIndex].Value.NextChars, mark) {
		return -1
	}
	last, lastSize := utf8.DecodeLastRuneInString(matchedText)
	if lastSize == 0 {
		return -1
	}
	head := matchedText[:len(matchedText)-lastSize]
	headIndex := lookupData.TextToKramaMapIndex(head, useTypingMap)
	if headIndex < 0 || !isFullyReadKrama(textToKramaMap[headIndex].Value.Krama) {
		return -1
	}
	if lookupData.TextToKramaMapIndex(string(last)+string(mark), useTypingMap) < 0 {
		return -1
	}
	return headIndex
}

// transliterateBrahmicToBrahmicFast is the zero-cursor streaming fast path for plain
// Brahmic -> Brahmic transliteration (no custom rules, not Tamil-Extended, no Sinhala ZWJ).
func transliterateBrahmicToBrahmicFast(
	text string,
	fromData, toData *scriptdata.ScriptData,
	useNativeNumerals bool,
	scratch *TransliterateScratch,
) TransliterateOutput {
	capHint := len(text) + len(text)>>1 + 8
	out := takeOutBuf(scratch, capHint)

	fromCombined := &fromData.CombinedCharLookup
	fromMap := fromData.TextToKramaMapArr
	fromCompact := fromData.CompactMap
	fromOverflow := fromData.OverflowTransitions
	deadConsonantSignIndex := fromData.DeadConsonantSignIndex
	toMeta := toData.KramaMeta

	n := len(text)
	bytePos := 0
	for bytePos < n {
		ch, chLen := decodeNextRune(text, bytePos)

		if !useNativeNumerals && ch >= '0' && ch <= '9' {
			out = append(out, byte(ch))
			bytePos++
			continue
		}

		raw := fromCombined.GetRaw(ch)
		if raw >= scriptdata.DirectKramaFlag {
			if raw < scriptdata.SkipCharTag {
				kramaIdx := int(raw &^ scriptdata.DirectKramaFlag)
				if kramaIdx < len(toMeta) {
					out = append(out, toMeta[kramaIdx].Text...)
				}
			} else {
				out = append(out, byte(ch))
			}
			bytePos += chLen
			continue
		}
		if raw == 0 {
			out = append(out, text[bytePos:bytePos+chLen]...)
			bytePos += chLen
			continue
		}

		// Step 1 longest-match trie walk using CompactMap.
		matchIndex := int(raw - 1)
		scanPos := bytePos + chLen
		entry := fromCompact[matchIndex]
		for (entry.Flags&scriptdata.CompactFlagHasTran) != 0 && scanPos < n {
			nextCh, nextLen := decodeNextRune(text, scanPos)
			if nextIdx := entry.NextTarget(nextCh, fromOverflow); nextIdx >= 0 {
				matchIndex = nextIdx
				scanPos += nextLen
				entry = fromCompact[matchIndex]
			} else {
				break
			}
		}

		if deadConsonantSignIndex == matchIndex && !signHasBaseStr(fromData, text, bytePos) {
			if kramaIdx := kramaIndexOfChar(fromData, ch); kramaIdx >= 0 && kramaIdx < len(toMeta) {
				out = append(out, toMeta[kramaIdx].Text...)
			} else {
				out = append(out, text[bytePos:bytePos+chLen]...)
			}
			bytePos += chLen
			continue
		}

		bytePos = scanPos
		if entry.SingleKrama >= 0 {
			if int(entry.SingleKrama) < len(toMeta) {
				out = append(out, toMeta[entry.SingleKrama].Text...)
			}
		} else {
			matchedText := fromMap[matchIndex].Text
			switch entry.Kind {
			case scriptdata.KramaKindHasOutput:
				for _, k := range fromMap[matchIndex].Value.Krama {
					if k >= 0 && int(k) < len(toMeta) {
						out = append(out, toMeta[k].Text...)
					}
				}
			case scriptdata.KramaKindPrefixOnly:
				out = append(out, matchedText...)
			case scriptdata.KramaKindNone:
				if entry.FallbackKramaIdx >= 0 && int(entry.FallbackKramaIdx) < len(toMeta) {
					out = append(out, toMeta[entry.FallbackKramaIdx].Text...)
				} else {
					out = append(out, matchedText...)
				}
			}
		}
	}

	return finishFastOut(out, scratch, 0)
}

func cleanupOtherToBrahmic(
	prevCtx *prevContextBuilder,
	out []byte,
	toMeta []scriptdata.KramaMeta,
	halant string,
	includeInherentVowel bool,
	typingMode bool,
	itemText string,
	itemKind scriptdata.ListKind,
	itemMatraIdx int16,
	itemIsHalant bool,
	itemIsNuqta bool,
	hasNext bool,
) ([]byte, bool) {
	if itemKind == scriptdata.ListKindAnya {
		prevCtx.clearIfVyanjanaMatra()
	}
	prevIsVyanjana := prevCtx.lastIsVyanjana()
	written := false
	if prevIsVyanjana && (itemKind == scriptdata.ListKindMatra || itemKind == scriptdata.ListKindSvara) {
		if itemKind == scriptdata.ListKindSvara {
			if itemMatraIdx >= 0 && int(itemMatraIdx) < len(toMeta) {
				out = append(out, toMeta[itemMatraIdx].Text...)
			}
		} else {
			out = append(out, itemText...)
		}
		written = true
	} else if (!includeInherentVowel && prevIsVyanjana && itemKind != scriptdata.ListKindMatra && !itemIsHalant) ||
		(includeInherentVowel && itemKind == scriptdata.ListKindVyanjana && prevCtx.endsWithVyanjana()) {
		out = append(out, halant...)
	}

	if typingMode {
		if !hasNext && itemKind != scriptdata.ListKindVyanjana {
			prevCtx.clear()
		} else {
			prevCtx.push(itemText, itemKind, itemIsNuqta)
		}
	} else {
		prevCtx.push(itemText, itemKind, itemIsNuqta)
	}
	return out, written
}

// TransliterateTypingOtherToBrahmicFast is the direct zero-cursor streaming fast path for
// TypingContext targeting a plain Brahmic script (no custom rules, not Tamil-Extended).
func TransliterateTypingOtherToBrahmicFast(
	text string,
	fromData, toData *scriptdata.ScriptData,
	useNativeNumerals, includeInherentVowel bool,
	scratch *TransliterateScratch,
) TransliterateOutput {
	return transliterateOtherToBrahmicFast(text, fromData, toData, useNativeNumerals, includeInherentVowel, true, scratch)
}

// transliterateOtherToBrahmicFast is the zero-cursor streaming fast path for plain
// Other -> Brahmic transliteration (both one-shot and typing mode).
func transliterateOtherToBrahmicFast(
	text string,
	fromData, toData *scriptdata.ScriptData,
	useNativeNumerals, includeInherentVowel, typingMode bool,
	scratch *TransliterateScratch,
) TransliterateOutput {
	capHint := len(text)*3 + 8
	if typingMode && capHint < 64 {
		capHint = 64
	}
	out := takeOutBuf(scratch, capHint)

	lookupData := fromData
	combined := &fromData.CombinedCharLookup
	compactMap := fromData.CompactMap
	textToKramaMap := fromData.TextToKramaMapArr
	if typingMode {
		lookupData = toData
		combined = &toData.TypingCombinedCharLookup
		compactMap = toData.CompactTypingMap
		textToKramaMap = toData.TypingTextToKramaMapArr
	}
	overflow := lookupData.OverflowTransitions
	toMeta := toData.KramaMeta
	toListMeta := toData.ListMeta
	halant := toData.Halant
	hasNuqta := toData.Nuqta != nil
	nuqta := ""
	if hasNuqta {
		nuqta = *toData.Nuqta
	}

	var prevCtx prevContextBuilder
	n := len(text)
	bytePos := 0

	for bytePos < n {
		ch, chLen := decodeNextRune(text, bytePos)

		if !useNativeNumerals && ch >= '0' && ch <= '9' {
			out, _ = cleanupOtherToBrahmic(
				&prevCtx, out, toMeta, halant, includeInherentVowel, typingMode,
				asciiDigitStrs[ch-'0'], scriptdata.ListKindNone, -1, false, false, false,
			)
			out = append(out, byte(ch))
			bytePos++
			continue
		}

		raw := combined.GetRaw(ch)
		if raw >= scriptdata.DirectKramaFlag {
			if raw < scriptdata.SkipCharTag {
				chSlice := text[bytePos : bytePos+chLen]
				bytePos += chLen
				kramaIdx := int(raw &^ scriptdata.DirectKramaFlag)
				var km scriptdata.KramaMeta
				if kramaIdx < len(toMeta) {
					km = toMeta[kramaIdx]
				} else {
					km.MatraKramaIdx = -1
				}
				isHalant := chLen > 1 && chSlice == halant
				isNuqta := chLen > 1 && hasNuqta && chSlice == nuqta
				var written bool
				out, written = cleanupOtherToBrahmic(
					&prevCtx, out, toMeta, halant, includeInherentVowel, typingMode,
					chSlice, km.Kind, km.MatraKramaIdx, isHalant, isNuqta, false,
				)
				if !written {
					out = append(out, km.Text...)
				}
			} else {
				out, _ = cleanupOtherToBrahmic(
					&prevCtx, out, toMeta, halant, includeInherentVowel, typingMode,
					" ", scriptdata.ListKindNone, -1, false, false, false,
				)
				prevCtx.clear()
				out = append(out, byte(ch))
				bytePos++
			}
			continue
		}
		if raw == 0 {
			chSlice := text[bytePos : bytePos+chLen]
			bytePos += chLen
			isHalant := chLen > 1 && chSlice == halant
			isNuqta := chLen > 1 && hasNuqta && chSlice == nuqta
			out, _ = cleanupOtherToBrahmic(
				&prevCtx, out, toMeta, halant, includeInherentVowel, typingMode,
				chSlice, scriptdata.ListKindNone, -1, isHalant, isNuqta, false,
			)
			prevCtx.clear()
			out = append(out, chSlice...)
			continue
		}

		// Step 1 longest-match trie walk using CompactMap.
		matchIndex := int(raw - 1)
		entry := compactMap[matchIndex]
		scanPos := bytePos + chLen
		if (entry.Flags&scriptdata.CompactFlagHasTran) != 0 && scanPos < n {
			checkVowelRetraction := prevCtx.endsWithVyanjana()
			lastValidVowelIdx := -1
			lastValidVowelEnd := 0

			for {
				hasTrans := (entry.Flags & scriptdata.CompactFlagHasTran) != 0
				if checkVowelRetraction && (lastValidVowelIdx >= 0 || hasTrans) {
					if entry.SingleKrama >= 0 {
						k := int(entry.SingleKrama)
						isSingleVowel := k < len(toMeta) &&
							(toMeta[k].Kind == scriptdata.ListKindSvara || toMeta[k].Kind == scriptdata.ListKindMatra)
						if isSingleVowel {
							lastValidVowelIdx = matchIndex
							lastValidVowelEnd = scanPos
						} else if lastValidVowelIdx >= 0 {
							matchIndex = lastValidVowelIdx
							scanPos = lastValidVowelEnd
							entry = compactMap[matchIndex]
							break
						}
					} else if lastValidVowelIdx >= 0 {
						krama := textToKramaMap[matchIndex].Value.Krama
						if len(krama) > 0 && krama[0] >= 0 {
							matchIndex = lastValidVowelIdx
							scanPos = lastValidVowelEnd
							entry = compactMap[matchIndex]
							break
						}
					}
				}

				if scanPos < n {
					isMulti := scanPos > bytePos+chLen
					if hasTrans || isMulti {
						nextCh, nextLen := decodeNextRune(text, scanPos)
						if hasTrans {
							if nextIdx := entry.NextTarget(nextCh, overflow); nextIdx >= 0 {
								matchIndex = nextIdx
								scanPos += nextLen
								entry = compactMap[matchIndex]
								continue
							}
						}
						if isMulti && isLatinCombiningMark(nextCh) {
							if headIdx := nfdSplitBeforeMarkedLetterStr(
								lookupData, textToKramaMap, typingMode,
								matchIndex, text[bytePos:scanPos], nextCh,
							); headIdx >= 0 {
								matchIndex = headIdx
								scanPos = bytePos + len(textToKramaMap[headIdx].Text)
								entry = compactMap[matchIndex]
							}
						}
					}
				}
				break
			}
		}

		matchSlice := text[bytePos:scanPos]
		bytePos = scanPos
		hasNext := (entry.Flags & scriptdata.CompactFlagHasNext) != 0

		if typingMode && entry.CustomBackRef >= 0 && int(entry.CustomBackRef) < len(toData.CustomScriptCharsArr) {
			customItem := &toData.CustomScriptCharsArr[entry.CustomBackRef]
			itemKind := scriptdata.ListKindNone
			itemMatraIdx := int16(-1)
			if customItem.FirstRef != nil {
				if ref := int(*customItem.FirstRef); ref >= 0 && ref < len(toListMeta) {
					itemKind = toListMeta[ref].Kind
					itemMatraIdx = toListMeta[ref].MatraKramaIdx
				}
			}
			isHalant := matchSlice == halant
			isNuqta := hasNuqta && matchSlice == nuqta
			out, _ = cleanupOtherToBrahmic(
				&prevCtx, out, toMeta, halant, includeInherentVowel, true,
				matchSlice, itemKind, itemMatraIdx, isHalant, isNuqta, hasNext,
			)
			out = append(out, customItem.Text...)
			continue
		}

		if entry.SingleKrama >= 0 {
			k := int(entry.SingleKrama)
			var km scriptdata.KramaMeta
			if k < len(toMeta) {
				km = toMeta[k]
			} else {
				km.MatraKramaIdx = -1
			}
			itemKind := km.Kind
			itemMatraIdx := km.MatraKramaIdx
			if entry.FallbackListRef >= 0 && int(entry.FallbackListRef) < len(toListMeta) {
				lm := toListMeta[entry.FallbackListRef]
				itemKind = lm.Kind
				itemMatraIdx = lm.MatraKramaIdx
			}
			isHalant := (km.Flags & scriptdata.KramaFlagHalant) != 0
			itemText := matchSlice
			if isHalant {
				itemText = halant
			}
			var written bool
			out, written = cleanupOtherToBrahmic(
				&prevCtx, out, toMeta, halant, includeInherentVowel, typingMode,
				itemText, itemKind, itemMatraIdx, isHalant, false, hasNext,
			)
			if !written {
				out = append(out, km.Text...)
			}
			continue
		}

		switch entry.Kind {
		case scriptdata.KramaKindHasOutput:
			krama := textToKramaMap[matchIndex].Value.Krama
			itemKind := scriptdata.ListKindNone
			itemMatraIdx := int16(-1)
			if entry.FallbackListRef >= 0 && int(entry.FallbackListRef) < len(toListMeta) {
				lm := toListMeta[entry.FallbackListRef]
				itemKind = lm.Kind
				itemMatraIdx = lm.MatraKramaIdx
			} else if len(krama) > 0 && krama[0] >= 0 && int(krama[0]) < len(toMeta) {
				km := toMeta[krama[0]]
				itemKind = km.Kind
				itemMatraIdx = km.MatraKramaIdx
			}
			isHalant := len(krama) == 1 && krama[0] >= 0 && int(krama[0]) < len(toMeta) &&
				(toMeta[krama[0]].Flags&scriptdata.KramaFlagHalant) != 0
			itemText := matchSlice
			if isHalant {
				itemText = halant
			}
			var written bool
			out, written = cleanupOtherToBrahmic(
				&prevCtx, out, toMeta, halant, includeInherentVowel, typingMode,
				itemText, itemKind, itemMatraIdx, isHalant, false, hasNext,
			)
			if !written {
				for _, k := range krama {
					if k >= 0 && int(k) < len(toMeta) {
						out = append(out, toMeta[k].Text...)
					}
				}
			}
		case scriptdata.KramaKindPrefixOnly:
			if typingMode {
				out, _ = cleanupOtherToBrahmic(
					&prevCtx, out, toMeta, halant, includeInherentVowel, true,
					matchSlice, scriptdata.ListKindNone, -1, false, false, hasNext,
				)
			} else {
				out, _ = cleanupOtherToBrahmic(
					&prevCtx, out, toMeta, halant, includeInherentVowel, false,
					matchSlice, scriptdata.ListKindNone, -1, false, false, false,
				)
				prevCtx.clear()
			}
			out = append(out, matchSlice...)
		case scriptdata.KramaKindNone:
			if entry.FallbackKramaIdx >= 0 && int(entry.FallbackKramaIdx) < len(toMeta) {
				km := toMeta[entry.FallbackKramaIdx]
				var written bool
				out, written = cleanupOtherToBrahmic(
					&prevCtx, out, toMeta, halant, includeInherentVowel, typingMode,
					matchSlice, km.Kind, km.MatraKramaIdx, false, false, false,
				)
				if !written {
					out = append(out, km.Text...)
				}
			} else {
				out, _ = cleanupOtherToBrahmic(
					&prevCtx, out, toMeta, halant, includeInherentVowel, typingMode,
					matchSlice, scriptdata.ListKindNone, -1, false, false, false,
				)
				prevCtx.clear()
				out = append(out, matchSlice...)
			}
		}
	}

	// Flush pending halant for a trailing vyanjana.
	prevCtx.clearIfVyanjanaMatra()
	if !includeInherentVowel && prevCtx.lastIsVyanjana() {
		out = append(out, halant...)
	}

	return finishFastOut(out, scratch, prevCtx.length())
}

func cleanupBrahmicToOther(
	prevCtx *prevContextBuilder,
	out []byte,
	schwaCharacter string,
	itemText string,
	itemKind scriptdata.ListKind,
	itemIsHalant bool,
	itemIsNuqta bool,
) []byte {
	if itemKind == scriptdata.ListKindAnya {
		prevCtx.clearIfVyanjanaMatra()
	}
	if itemKind != scriptdata.ListKindMatra &&
		prevCtx.endsWithVyanjana() &&
		!itemIsHalant &&
		!itemIsNuqta {
		out = append(out, schwaCharacter...)
	}
	prevCtx.push(itemText, itemKind, itemIsNuqta)
	return out
}

// transliterateBrahmicToOtherFast is the zero-cursor streaming fast path for plain
// Brahmic -> Other transliteration (no custom rules, not Tamil-Extended, no preserve_specific_chars).
func transliterateBrahmicToOtherFast(
	text string,
	fromData, toData *scriptdata.ScriptData,
	useNativeNumerals bool,
	scratch *TransliterateScratch,
) TransliterateOutput {
	capHint := len(text) + 8
	out := takeOutBuf(scratch, capHint)

	fromCombined := &fromData.CombinedCharLookup
	fromMap := fromData.TextToKramaMapArr
	fromCompact := fromData.CompactMap
	fromOverflow := fromData.OverflowTransitions
	fromMeta := fromData.KramaMeta
	fromListMeta := fromData.ListMeta
	toMeta := toData.KramaMeta
	deadConsonantSignIndex := fromData.DeadConsonantSignIndex
	halant := fromData.Halant
	hasNuqta := fromData.Nuqta != nil
	nuqta := ""
	if hasNuqta {
		nuqta = *fromData.Nuqta
	}
	schwaCharacter := toData.SchwaCharacter

	var prevCtx prevContextBuilder
	n := len(text)
	bytePos := 0

	for bytePos < n {
		ch, chLen := decodeNextRune(text, bytePos)

		if !useNativeNumerals && ch >= '0' && ch <= '9' {
			out = cleanupBrahmicToOther(&prevCtx, out, schwaCharacter, asciiDigitStrs[ch-'0'], scriptdata.ListKindNone, false, false)
			out = append(out, byte(ch))
			bytePos++
			continue
		}

		raw := fromCombined.GetRaw(ch)
		if raw >= scriptdata.DirectKramaFlag {
			if raw < scriptdata.SkipCharTag {
				chSlice := text[bytePos : bytePos+chLen]
				bytePos += chLen
				kramaIdx := int(raw &^ scriptdata.DirectKramaFlag)
				var fm scriptdata.KramaMeta
				if kramaIdx < len(fromMeta) {
					fm = fromMeta[kramaIdx]
				}
				out = cleanupBrahmicToOther(
					&prevCtx, out, schwaCharacter, chSlice, fm.Kind,
					(fm.Flags&scriptdata.KramaFlagHalant) != 0,
					(fm.Flags&scriptdata.KramaFlagNuqta) != 0,
				)
				if kramaIdx < len(toMeta) {
					out = append(out, toMeta[kramaIdx].Text...)
				}
			} else {
				out = cleanupBrahmicToOther(&prevCtx, out, schwaCharacter, " ", scriptdata.ListKindNone, false, false)
				prevCtx.clear()
				out = append(out, byte(ch))
				bytePos++
			}
			continue
		}
		if raw == 0 {
			chSlice := text[bytePos : bytePos+chLen]
			bytePos += chLen
			if ch != zwjRune && ch != zwnjRune {
				out = cleanupBrahmicToOther(
					&prevCtx, out, schwaCharacter, chSlice, scriptdata.ListKindNone,
					chSlice == halant,
					hasNuqta && chSlice == nuqta,
				)
				prevCtx.clear()
				out = append(out, chSlice...)
			}
			continue
		}

		// Longest-match compact trie walk.
		matchIndex := int(raw - 1)
		scanPos := bytePos + chLen
		entry := fromCompact[matchIndex]
		for (entry.Flags&scriptdata.CompactFlagHasTran) != 0 && scanPos < n {
			nextCh, nextLen := decodeNextRune(text, scanPos)
			if nextIdx := entry.NextTarget(nextCh, fromOverflow); nextIdx >= 0 {
				matchIndex = nextIdx
				scanPos += nextLen
				entry = fromCompact[matchIndex]
			} else {
				break
			}
		}

		if deadConsonantSignIndex == matchIndex && !signHasBaseStr(fromData, text, bytePos) {
			chSlice := text[bytePos : bytePos+chLen]
			bytePos += chLen
			if kramaIdx := kramaIndexOfChar(fromData, ch); kramaIdx >= 0 {
				var fm scriptdata.KramaMeta
				if kramaIdx < len(fromMeta) {
					fm = fromMeta[kramaIdx]
				}
				out = cleanupBrahmicToOther(
					&prevCtx, out, schwaCharacter, chSlice, fm.Kind,
					(fm.Flags&scriptdata.KramaFlagHalant) != 0,
					(fm.Flags&scriptdata.KramaFlagNuqta) != 0,
				)
				if kramaIdx < len(toMeta) {
					out = append(out, toMeta[kramaIdx].Text...)
				}
			} else if ch != zwjRune && ch != zwnjRune {
				out = cleanupBrahmicToOther(
					&prevCtx, out, schwaCharacter, chSlice, scriptdata.ListKindNone,
					chSlice == halant,
					hasNuqta && chSlice == nuqta,
				)
				prevCtx.clear()
				out = append(out, chSlice...)
			}
			continue
		}

		bytePos = scanPos
		matchedText := fromMap[matchIndex].Text
		if entry.SingleKrama >= 0 {
			k := int(entry.SingleKrama)
			var fm scriptdata.KramaMeta
			if k < len(fromMeta) {
				fm = fromMeta[k]
			}
			kind := fm.Kind
			if entry.FallbackListRef >= 0 && int(entry.FallbackListRef) < len(fromListMeta) {
				kind = fromListMeta[entry.FallbackListRef].Kind
			}
			isHalant := (fm.Flags&scriptdata.KramaFlagHalant) != 0 || matchedText == halant
			isNuqta := (fm.Flags&scriptdata.KramaFlagNuqta) != 0 || (hasNuqta && matchedText == nuqta)
			itemText := matchedText
			if isHalant {
				itemText = halant
			}
			out = cleanupBrahmicToOther(&prevCtx, out, schwaCharacter, itemText, kind, isHalant, isNuqta)
			if k < len(toMeta) {
				out = append(out, toMeta[k].Text...)
			}
			continue
		}

		switch entry.Kind {
		case scriptdata.KramaKindHasOutput:
			krama := fromMap[matchIndex].Value.Krama
			kind := scriptdata.ListKindNone
			if entry.FallbackListRef >= 0 && int(entry.FallbackListRef) < len(fromListMeta) {
				kind = fromListMeta[entry.FallbackListRef].Kind
			} else if len(krama) > 0 && krama[0] >= 0 && int(krama[0]) < len(fromMeta) {
				kind = fromMeta[krama[0]].Kind
			}
			isHalant := (len(krama) == 1 && krama[0] >= 0 && int(krama[0]) < len(fromMeta) &&
				(fromMeta[krama[0]].Flags&scriptdata.KramaFlagHalant) != 0) || matchedText == halant
			isNuqta := hasNuqta && matchedText == nuqta
			itemText := matchedText
			if isHalant {
				itemText = halant
			}
			out = cleanupBrahmicToOther(&prevCtx, out, schwaCharacter, itemText, kind, isHalant, isNuqta)
			for _, k := range krama {
				if k >= 0 && int(k) < len(toMeta) {
					out = append(out, toMeta[k].Text...)
				}
			}
		case scriptdata.KramaKindPrefixOnly:
			out = cleanupBrahmicToOther(
				&prevCtx, out, schwaCharacter, matchedText, scriptdata.ListKindNone,
				matchedText == halant,
				hasNuqta && matchedText == nuqta,
			)
			prevCtx.clear()
			out = append(out, matchedText...)
		case scriptdata.KramaKindNone:
			if entry.FallbackKramaIdx >= 0 {
				kramaIdx := int(entry.FallbackKramaIdx)
				var fm scriptdata.KramaMeta
				if kramaIdx < len(fromMeta) {
					fm = fromMeta[kramaIdx]
				}
				out = cleanupBrahmicToOther(
					&prevCtx, out, schwaCharacter, matchedText, fm.Kind,
					(fm.Flags&scriptdata.KramaFlagHalant) != 0,
					(fm.Flags&scriptdata.KramaFlagNuqta) != 0,
				)
				if kramaIdx < len(toMeta) {
					out = append(out, toMeta[kramaIdx].Text...)
				}
			} else if !runeIsStr(zwjRune, matchedText) && !runeIsStr(zwnjRune, matchedText) {
				out = cleanupBrahmicToOther(
					&prevCtx, out, schwaCharacter, matchedText, scriptdata.ListKindNone,
					matchedText == halant,
					hasNuqta && matchedText == nuqta,
				)
				prevCtx.clear()
				out = append(out, matchedText...)
			}
		}
	}

	// Flush pending schwa for a trailing vyanjana.
	prevCtx.clearIfVyanjanaMatra()
	if prevCtx.endsWithVyanjana() {
		out = append(out, schwaCharacter...)
	}

	return finishFastOut(out, scratch, prevCtx.length())
}
