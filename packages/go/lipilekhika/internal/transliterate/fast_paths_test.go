package transliterate

import (
	"testing"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

func runGenericForTest(
	text string,
	fromName, toName string,
	fromData, toData *scriptdata.ScriptData,
	opts *Options,
) TransliterateOutput {
	if opts.TypingMode && fromName == "Normal" {
		text = applyTypingInputAliases(text, toName)
	}
	var ctx transliterateCtx
	ctx.init(text, fromName, toName, fromData, toData, nil, nil, opts, nil)
	cursor := &ctx.cursor
	charsLen := cursor.charCount()
	for cursor.pos < charsLen {
		textIndex := cursor.pos
		ch, ok := cursor.peek()
		if !ok {
			break
		}
		if ctx.skipConsumedTaExtSuperscript(textIndex) {
			continue
		}
		if ctx.mayBePassthroughChar(ch) && ctx.emitPassthroughChar(ch, textIndex) {
			continue
		}
		matchIndex, supIndex, supDetached := ctx.matchTextToKrama(ch, textIndex)
		if supIndex >= 0 {
			ctx.taExtSkipIndex = supIndex
		}
		if matchIndex >= 0 {
			if ctx.emitMatch(matchIndex, ch, supDetached) {
				continue
			}
		} else {
			cursor.advance(1)
		}
		ctx.emitKramaChar(ch, matchIndex)
	}
	ctx.flushPrevContext()
	return TransliterateOutput{
		Output:        string(ctx.result.buf),
		ContextLength: ctx.prevCtx.length(),
	}
}

func TestFastPathsMatchGenericPath(t *testing.T) {
	type pair struct {
		from, to string
		inputs   []string
	}
	pairs := []pair{
		{
			from: "Devanagari", to: "Telugu",
			inputs: []string{
				"नमस्कारः श्रीकृष्णः १२३ 0123",
				"क्‍ष क‍्ष र‍्य क़ ड़ ॐ ~ !@#",
				"क\u093cख\u094dग\u093e",
			},
		},
		{
			from: "Tamil", to: "Devanagari",
			inputs: []string{"ஸாத்ம்ய கம் கௌம் ம் ம்ஹ க॒ம்", "கொம் 123 ~"},
		},
		{
			from: "Devanagari", to: "Brahmi",
			inputs: []string{"नमस्कारः शङ्खः ०१२३"},
		},
		{
			from: "Brahmi", to: "Tamil",
			inputs: []string{"𑀰𑀗𑁆𑀔 𑀓𑀹 𑁇 𑁈"},
		},
		{
			from: "Devanagari", to: "Normal",
			inputs: []string{
				"नमस्कारः क्‍ष क‍्ष र‍्य क़ ड़ 123 ~",
				"क\u094d क\u093c क\u093cा क\u093c\u094d",
			},
		},
		{
			from: "Tamil", to: "IAST",
			inputs: []string{"ஸாத்ம்ய கம் கௌம் ம் க॒ம் 123"},
		},
		{
			from: "Normal", to: "Devanagari",
			inputs: []string{
				"namaskAraH kAUM k.h kqq kc k0 x #x",
				"k\u094d k\u093c ~ !@ 12345",
				"kai\u0304 kh\u0323 shhaShTha",
			},
		},
		{
			from: "IAST", to: "Devanagari",
			inputs: []string{"saṃskṛtam Kṛṣṇa kai\u0304 kh\u0323 oṃ 123"},
		},
		{
			from: "Harvard-Kyoto", to: "Devanagari",
			inputs: []string{"kRSNa ~a 123"},
		},
		{
			from: "Normal", to: "Brahmi",
			inputs: []string{"namaskAraH shaGkhaH k.A1 123"},
		},
	}

	for _, p := range pairs {
		fromData, err := scriptdata.GetScriptData(p.from)
		if err != nil {
			t.Fatal(err)
		}
		toData, err := scriptdata.GetScriptData(p.to)
		if err != nil {
			t.Fatal(err)
		}
		typingModes := []bool{false}
		if p.from == "Normal" {
			typingModes = []bool{false, true}
		}
		for _, input := range p.inputs {
			for _, useNative := range []bool{true, false} {
				for _, incInherent := range []bool{false, true} {
					for _, typingMode := range typingModes {
						opts := &Options{
							TypingMode:           typingMode,
							UseNativeNumerals:    useNative,
							IncludeInherentVowel: incInherent,
						}
						fast, err := TransliterateTextCoreWith(input, p.from, p.to, fromData, toData, nil, nil, opts, nil)
						if err != nil {
							t.Fatal(err)
						}
						generic := runGenericForTest(input, p.from, p.to, fromData, toData, opts)
						if fast != generic {
							t.Fatalf("mismatch %s->%s opts=%+v input=%q: fast=%+v generic=%+v",
								p.from, p.to, *opts, input, fast, generic)
						}
					}
				}
			}
		}
	}
}
