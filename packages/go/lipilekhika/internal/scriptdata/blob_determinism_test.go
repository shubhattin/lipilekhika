package scriptdata

import (
	"bytes"
	"encoding/gob"
	"testing"
)

func TestScriptDataBlobEncodingDeterministic(t *testing.T) {
	typingMaps1 := map[string][]TextMapEntry{
		"B": {
			{Text: "q", Value: TextToKramaMap{Krama: []int16{7}}},
			{Text: "m", Value: TextToKramaMap{Krama: []int16{5}}},
		},
		"A": {
			{Text: "y", Value: TextToKramaMap{Krama: []int16{4}}},
		},
	}
	first, err := encodeBlobForTest(NewScriptDataBlob(map[string]ScriptData{
		"B": {
			ScriptName:   "B",
			ScriptID:     2,
			ScriptType:   ScriptTypeOther,
			TypingMapRef: "B",
			TextMap: map[string]TextToKramaMap{
				"z": {Krama: []int16{9}},
				"a": {Krama: []int16{1}},
			},
		},
		"A": {
			ScriptName:   "A",
			ScriptID:     1,
			ScriptType:   ScriptTypeBrahmic,
			TypingMapRef: "A",
			TextMap: map[string]TextToKramaMap{
				"x": {Krama: []int16{3}},
			},
		},
	}, typingMaps1))
	if err != nil {
		t.Fatalf("first encode failed: %v", err)
	}

	typingMaps2 := map[string][]TextMapEntry{
		"A": {
			{Text: "y", Value: TextToKramaMap{Krama: []int16{4}}},
		},
		"B": {
			{Text: "q", Value: TextToKramaMap{Krama: []int16{7}}},
			{Text: "m", Value: TextToKramaMap{Krama: []int16{5}}},
		},
	}
	second, err := encodeBlobForTest(NewScriptDataBlob(map[string]ScriptData{
		"A": {
			ScriptName:   "A",
			ScriptID:     1,
			ScriptType:   ScriptTypeBrahmic,
			TypingMapRef: "A",
			TextMap: map[string]TextToKramaMap{
				"x": {Krama: []int16{3}},
			},
		},
		"B": {
			ScriptName:   "B",
			ScriptID:     2,
			ScriptType:   ScriptTypeOther,
			TypingMapRef: "B",
			TextMap: map[string]TextToKramaMap{
				"a": {Krama: []int16{1}},
				"z": {Krama: []int16{9}},
			},
		},
	}, typingMaps2))
	if err != nil {
		t.Fatalf("second encode failed: %v", err)
	}

	if !bytes.Equal(first, second) {
		t.Fatalf("expected deterministic gob bytes for ScriptDataBlob")
	}
}

func encodeBlobForTest(blob ScriptDataBlob) ([]byte, error) {
	var buf bytes.Buffer
	if err := gob.NewEncoder(&buf).Encode(blob); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
