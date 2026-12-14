package scriptdata

import (
	"encoding/binary"
	"testing"

	embedded "github.com/shubhattin/lipilekhika/packages/go/lipilekhika/data"
)

func TestHashTextMatchesGenerator(t *testing.T) {
	// Exact vectors from lipi_data_bin.ts and Rust blob.rs.
	cases := []struct {
		in   string
		want uint32
	}{
		{"", 0x5db4a501},
		{"a", 0xa6ee99dd},
		{"kSh", 0x562b8cf1},
		{"क", 0x2d2012ca},
		{"क्ष", 0xfce5db01},
		{"abcdefgh", 0xac454285},
		{"𑀓", 0x9ed3c981},
	}
	for _, tc := range cases {
		if got := hashText(tc.in); got != tc.want {
			t.Errorf("hashText(%q) = 0x%08x, want 0x%08x", tc.in, got, tc.want)
		}
	}
}

func TestEmbeddedLipiDataBinLoadsAndLookupsMatch(t *testing.T) {
	loaded, err := loadLipiDataBin(embedded.LipiDataBin)
	if err != nil {
		t.Fatalf("loadLipiDataBin failed: %v", err)
	}
	scripts := loaded.scripts
	customOpts := loaded.customOptions

	listData, err := GetScriptListData()
	if err != nil {
		t.Fatalf("GetScriptListData failed: %v", err)
	}
	if len(scripts) != len(listData.Scripts) {
		t.Fatalf("script count mismatch: got %d, want %d", len(scripts), len(listData.Scripts))
	}
	if len(customOpts) == 0 {
		t.Fatalf("expected non-empty custom options map")
	}

	for _, name := range listData.Scripts {
		s, ok := scripts[name]
		if !ok {
			t.Fatalf("missing script %q in lipi_data.bin", name)
		}

		// Every non-empty krama text must resolve to its first occurrence.
		firstKrama := map[string]int{}
		for i, km := range s.KramaMeta {
			if km.Text == "" {
				continue
			}
			if _, seen := firstKrama[km.Text]; !seen {
				firstKrama[km.Text] = i
			}
		}
		for text, want := range firstKrama {
			if got := s.KramaIndexOfText(text); got != want {
				t.Errorf("%s: KramaIndexOfText(%q) = %d, want %d", name, text, got, want)
			}
		}

		// Every text_to_krama_map entry must resolve to its index.
		for i := 0; i < s.TextToKramaMap.Len(); i++ {
			text := s.TextToKramaMap.Text(i)
			if got := s.TextToKramaMapIndex(text, false); got != i {
				t.Errorf("%s: TextToKramaMapIndex(%q, false) = %d, want %d", name, text, got, i)
			}
		}

		// Every typing_text_to_krama_map entry must resolve to its index.
		for i := 0; i < s.TypingTextToKramaMap.Len(); i++ {
			text := s.TypingTextToKramaMap.Text(i)
			if got := s.TextToKramaMapIndex(text, true); got != i {
				t.Errorf("%s: TextToKramaMapIndex(%q, true) = %d, want %d", name, text, got, i)
			}
		}

		// Every custom_script_chars_arr entry must resolve to its first occurrence.
		firstCustom := map[string]int{}
		for i, item := range s.CustomScriptCharsArr {
			if _, seen := firstCustom[item.Text]; !seen {
				firstCustom[item.Text] = i
			}
		}
		for text, want := range firstCustom {
			if got := s.CustomScriptCharIndex(text); got != want {
				t.Errorf("%s: CustomScriptCharIndex(%q) = %d, want %d", name, text, got, want)
			}
		}
	}
}

func TestLoadLipiDataBinRejectsCorruptedInput(t *testing.T) {
	raw := []byte(embedded.LipiDataBin)
	clone := func() []byte {
		b := make([]byte, len(raw))
		copy(b, raw)
		return b
	}

	t.Run("truncated header", func(t *testing.T) {
		if _, err := loadLipiDataBin(string(raw[:32])); err == nil {
			t.Fatal("expected error for truncated header")
		}
	})

	t.Run("bad magic", func(t *testing.T) {
		b := clone()
		b[0] = 'X'
		if _, err := loadLipiDataBin(string(b)); err == nil {
			t.Fatal("expected error for bad magic")
		}
	})

	t.Run("bad version", func(t *testing.T) {
		b := clone()
		binary.LittleEndian.PutUint32(b[8:12], lipiDataVersion+1)
		if _, err := loadLipiDataBin(string(b)); err == nil {
			t.Fatal("expected error for bad version")
		}
	})

	t.Run("section out of bounds", func(t *testing.T) {
		b := clone()
		binary.LittleEndian.PutUint32(b[16+secScripts*8+4:16+secScripts*8+8], 999999)
		if _, err := loadLipiDataBin(string(b)); err == nil {
			t.Fatal("expected error for out-of-bounds section")
		}
	})

	t.Run("invalid utf8 in string pool", func(t *testing.T) {
		b := clone()
		strsOff := binary.LittleEndian.Uint32(b[16+secStrs*8 : 16+secStrs*8+4])
		b[strsOff] = 0xFF
		if _, err := loadLipiDataBin(string(b)); err == nil {
			t.Fatal("expected error for invalid UTF-8 string pool")
		}
	})

	t.Run("truncated payload", func(t *testing.T) {
		if _, err := loadLipiDataBin(string(raw[:len(raw)-16])); err == nil {
			t.Fatal("expected error for truncated payload")
		}
	})

	t.Run("bad script type", func(t *testing.T) {
		b := clone()
		scriptsOff := binary.LittleEndian.Uint32(b[16+secScripts*8 : 16+secScripts*8+4])
		b[scriptsOff+5] = 99 // ScriptRec.script_type offset is 5
		if _, err := loadLipiDataBin(string(b)); err == nil {
			t.Fatal("expected error for invalid script type")
		}
	})

	t.Run("bad trie target", func(t *testing.T) {
		b := clone()
		compactOff := binary.LittleEndian.Uint32(b[16+secCompactMaps*8 : 16+secCompactMaps*8+4])
		scriptsOff := binary.LittleEndian.Uint32(b[16+secScripts*8 : 16+secScripts*8+4])
		mapOff := binary.LittleEndian.Uint32(b[scriptsOff+28 : scriptsOff+32])
		mapLen := binary.LittleEndian.Uint32(b[scriptsOff+32 : scriptsOff+36])
		if mapLen < 254 {
			at := compactOff + mapOff*12
			binary.LittleEndian.PutUint16(b[at:at+2], 'a')
			b[at+4] = 254
			if _, err := loadLipiDataBin(string(b)); err == nil {
				t.Fatal("expected error for out-of-bounds trie target")
			}
		}
	})

	t.Run("zero-length ref at end of string pool does not panic", func(t *testing.T) {
		strsCount := binary.LittleEndian.Uint32(raw[16+secStrs*8+4 : 16+secStrs*8+8])
		p := &blobPools{strs: "abc"}
		if s, ok, err := p.optStr(refVal(3 << 8)); err != nil || !ok || s != "" {
			t.Fatalf("expected empty string without panic at off==len(strs), got (%q, %v, %v)", s, ok, err)
		}
		if _, _, err := p.optStr(refVal(4 << 8)); err == nil {
			t.Fatal("expected error for off > len(strs)")
		}
		_ = strsCount
	})

	t.Run("bad single krama index", func(t *testing.T) {
		b := clone()
		compactOff := binary.LittleEndian.Uint32(b[16+secCompactMaps*8 : 16+secCompactMaps*8+4])
		scriptsOff := binary.LittleEndian.Uint32(b[16+secScripts*8 : 16+secScripts*8+4])
		mapOff := binary.LittleEndian.Uint32(b[scriptsOff+28 : scriptsOff+32])
		at := compactOff + mapOff*12
		b[at+7] = 127 // SingleKrama > kramaCount (117)
		if _, err := loadLipiDataBin(string(b)); err == nil {
			t.Fatal("expected error for out-of-bounds SingleKrama")
		}
	})

	t.Run("bad dead consonant sign index", func(t *testing.T) {
		b := clone()
		scriptsOff := binary.LittleEndian.Uint32(b[16+secScripts*8 : 16+secScripts*8+4])
		b[scriptsOff+7] = 127 // DeadConsonantSignIndex out of range (or negative < -1 via 0xFE)
		b[scriptsOff+7] = 0xFE
		if _, err := loadLipiDataBin(string(b)); err == nil {
			t.Fatal("expected error for invalid DeadConsonantSignIndex")
		}
	})
}
