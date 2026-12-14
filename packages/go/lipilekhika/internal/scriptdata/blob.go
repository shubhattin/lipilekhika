package scriptdata

import (
	"fmt"
	"math/bits"
	"unicode/utf8"
)

const (
	lipiDataMagic   = "LIPIDATA"
	lipiDataVersion = 4
	sectionCount    = 21
	headerSize      = 16 + sectionCount*8

	noneRef       = 0xFF
	noneI16 int16 = -32768

	kramaFlagHalantBit uint32 = 1 << 29
	kramaFlagNuqtaBit  uint32 = 1 << 30

	noCharU16    uint16 = 0xD800
	mapKramaNone uint16 = 0xFFFF
	mapKramaRef  uint16 = 1 << 15

	overflowTableFlag uint32 = 1 << 31
)

const (
	secStrs = iota
	secI16s
	secU8s
	secU16s
	secExtraU16Chars
	secExtraU16Vals
	secExtraU8Chars
	secExtraU8Vals
	secRefs
	secKramaMeta
	secCompactMaps
	secMapTextOff
	secMapTextLen
	secMapKrama
	secOvRecs
	secOvChars
	secOvTargets
	secCustoms
	secScripts
	secOptions
	secRules
)

// singleKramaTable backs inline single-element krama slices (`[k]`) with zero allocations.
var singleKramaTable = func() [256]int16 {
	var t [256]int16
	for i := range t {
		t[i] = int16(i) - 1
	}
	return t
}()

type refVal uint32

func (r refVal) get() (off int, length int, ok bool) {
	l := r & 0xFF
	if l == noneRef {
		return 0, 0, false
	}
	return int(r >> 8), int(l), true
}

type overflowRec struct {
	a, b, c, d uint32
}

// Overflow resolves trie transitions after the first two inline entries of a CompactMapEntry.
type Overflow struct {
	recs  []overflowRec
	pools *blobPools
}

func (o Overflow) Get(idx int, r rune) int {
	rec := o.recs[idx]
	if (rec.d & overflowTableFlag) == 0 {
		off := int(rec.a)
		n := int(rec.b)
		chars := o.pools.ovChars[off : off+n]
		c := uint32(r)
		for i, x := range chars {
			if x == c {
				return int(o.pools.ovTargets[off+i])
			}
		}
		return -1
	}
	return o.getFromTable(rec, r)
}

func (o Overflow) getFromTable(rec overflowRec, r rune) int {
	tbl := o.pools.charTableU8(charTableRec{
		ascii:          rec.a,
		primaryBlockID: rec.b,
		primaryBlock:   rec.c,
		extra:          refVal(rec.d &^ overflowTableFlag),
	})
	return tbl.Get(r)
}

type charTableRec struct {
	ascii          uint32
	primaryBlockID uint32
	primaryBlock   uint32
	extra          refVal
}

type blobPools struct {
	strs          string
	i16s          []int16
	u8s           []uint8
	u16s          []uint16
	extraU16Chars []uint32
	extraU16Vals  []uint16
	extraU8Chars  []uint32
	extraU8Vals   []uint8
	refs          []refVal
	ovChars       []uint32
	ovTargets     []uint8
}

func validStrSlice(strs string, off, length int) bool {
	if off < 0 || length < 0 || off > len(strs) || length > len(strs)-off {
		return false
	}
	end := off + length
	if off < len(strs) && !utf8.RuneStart(strs[off]) {
		return false
	}
	if end < len(strs) && !utf8.RuneStart(strs[end]) {
		return false
	}
	return true
}

func (p *blobPools) optStr(r refVal) (string, bool, error) {
	off, length, ok := r.get()
	if !ok {
		return "", false, nil
	}
	if !validStrSlice(p.strs, off, length) {
		return "", false, fmt.Errorf("lipi_data.bin: string ref out of bounds (%d..%d)", off, off+length)
	}
	return p.strs[off : off+length], true, nil
}

func (p *blobPools) str(r refVal) (string, error) {
	s, _, err := p.optStr(r)
	return s, err
}

func (p *blobPools) i16sSlice(r refVal) ([]int16, error) {
	off, length, ok := r.get()
	if !ok {
		return nil, nil
	}
	if off+length > len(p.i16s) {
		return nil, fmt.Errorf("lipi_data.bin: i16 slice ref out of bounds")
	}
	return p.i16s[off : off+length], nil
}

func (p *blobPools) refsSlice(r refVal) ([]refVal, error) {
	off, length, ok := r.get()
	if !ok {
		return nil, nil
	}
	if off+length > len(p.refs) {
		return nil, fmt.Errorf("lipi_data.bin: refs slice out of bounds")
	}
	return p.refs[off : off+length], nil
}

func (p *blobPools) mapKrama(v uint16) []int16 {
	if v == mapKramaNone {
		return nil
	}
	if (v & mapKramaRef) == 0 {
		k := int(v)
		return singleKramaTable[k : k+1]
	}
	r := p.refs[v&^mapKramaRef]
	off, length, ok := r.get()
	if !ok {
		return nil
	}
	return p.i16s[off : off+length]
}

func (p *blobPools) charTableU16(t charTableRec) CharIndexTable {
	var extraChars []uint32
	var extraVals []uint16
	if off, length, ok := t.extra.get(); ok {
		extraChars = p.extraU16Chars[off : off+length]
		extraVals = p.extraU16Vals[off : off+length]
	}
	return CharIndexTable{
		ascii:          (*[charTableBlockSize]uint16)(p.u16s[t.ascii : t.ascii+charTableBlockSize]),
		primaryBlock:   (*[charTableBlockSize]uint16)(p.u16s[t.primaryBlock : t.primaryBlock+charTableBlockSize]),
		primaryBlockID: t.primaryBlockID,
		extraChars:     extraChars,
		extraVals:      extraVals,
	}
}

func (p *blobPools) charTableU8(t charTableRec) CharIndexTableU8 {
	var extraChars []uint32
	var extraVals []uint8
	if off, length, ok := t.extra.get(); ok {
		extraChars = p.extraU8Chars[off : off+length]
		extraVals = p.extraU8Vals[off : off+length]
	}
	return CharIndexTableU8{
		ascii:          (*[charTableBlockSize]uint8)(p.u8s[t.ascii : t.ascii+charTableBlockSize]),
		primaryBlock:   (*[charTableBlockSize]uint8)(p.u8s[t.primaryBlock : t.primaryBlock+charTableBlockSize]),
		primaryBlockID: t.primaryBlockID,
		extraChars:     extraChars,
		extraVals:      extraVals,
	}
}

func (p *blobPools) checkCharTableU16(t charTableRec, mapsLimit, kramasLimit int) error {
	if t.primaryBlockID == 0 {
		return fmt.Errorf("lipi_data.bin: char table uses ASCII as primary block")
	}
	if int(t.ascii)+charTableBlockSize > len(p.u16s) || int(t.primaryBlock)+charTableBlockSize > len(p.u16s) {
		return fmt.Errorf("lipi_data.bin: char table u16 block out of bounds")
	}
	if off, length, ok := t.extra.get(); ok && off+length > len(p.extraU16Chars) {
		return fmt.Errorf("lipi_data.bin: char table u16 extra out of bounds")
	}
	tbl := p.charTableU16(t)
	okVal := func(v uint16) bool {
		if v == EmptyChar || v == SkipCharTag {
			return true
		}
		if (v & DirectKramaFlag) != 0 {
			return int(v&^DirectKramaFlag) < kramasLimit
		}
		return int(v) < mapsLimit
	}
	for _, v := range tbl.ascii {
		if !okVal(v) {
			return fmt.Errorf("lipi_data.bin: malformed u16 ascii char table value %d", v)
		}
	}
	for _, v := range tbl.primaryBlock {
		if !okVal(v) {
			return fmt.Errorf("lipi_data.bin: malformed u16 primary char table value %d", v)
		}
	}
	for i, v := range tbl.extraVals {
		if !okVal(v) {
			return fmt.Errorf("lipi_data.bin: malformed u16 extra char table value %d", v)
		}
		if i > 0 && tbl.extraChars[i-1] >= tbl.extraChars[i] {
			return fmt.Errorf("lipi_data.bin: unsorted u16 extra char table")
		}
	}
	return nil
}

func (p *blobPools) checkCharTableU8(t charTableRec, limit int) error {
	if t.primaryBlockID == 0 {
		return fmt.Errorf("lipi_data.bin: char table uses ASCII as primary block")
	}
	if int(t.ascii)+charTableBlockSize > len(p.u8s) || int(t.primaryBlock)+charTableBlockSize > len(p.u8s) {
		return fmt.Errorf("lipi_data.bin: char table u8 block out of bounds")
	}
	if off, length, ok := t.extra.get(); ok && off+length > len(p.extraU8Chars) {
		return fmt.Errorf("lipi_data.bin: char table u8 extra out of bounds")
	}
	tbl := p.charTableU8(t)
	okVal := func(v uint8) bool {
		return v == EmptyU8 || int(v) < limit
	}
	for _, v := range tbl.ascii {
		if !okVal(v) {
			return fmt.Errorf("lipi_data.bin: malformed u8 ascii char table value %d", v)
		}
	}
	for _, v := range tbl.primaryBlock {
		if !okVal(v) {
			return fmt.Errorf("lipi_data.bin: malformed u8 primary char table value %d", v)
		}
	}
	for i, v := range tbl.extraVals {
		if !okVal(v) {
			return fmt.Errorf("lipi_data.bin: malformed u8 extra char table value %d", v)
		}
		if i > 0 && tbl.extraChars[i-1] >= tbl.extraChars[i] {
			return fmt.Errorf("lipi_data.bin: unsorted u8 extra char table")
		}
	}
	return nil
}

type loadedLipiData struct {
	scripts       map[string]*ScriptData
	customOptions map[string]CustomOption
}

func u32At(s string, at int) uint32 {
	return uint32(s[at]) | uint32(s[at+1])<<8 | uint32(s[at+2])<<16 | uint32(s[at+3])<<24
}

func u16At(s string, at int) uint16 {
	return uint16(s[at]) | uint16(s[at+1])<<8
}

func secBounds(raw string, idx int, elemSize int) (off int, count int, err error) {
	offU := uint64(u32At(raw, 16+idx*8))
	countU := uint64(u32At(raw, 20+idx*8))
	if offU%8 != 0 {
		return 0, 0, fmt.Errorf("lipi_data.bin: section %d not 8-byte aligned", idx)
	}
	if offU > uint64(len(raw)) || countU > (uint64(len(raw))-offU)/uint64(elemSize) {
		return 0, 0, fmt.Errorf("lipi_data.bin: section %d out of bounds", idx)
	}
	return int(offU), int(countU), nil
}

func tableRange(off, length uint32, limit int) (int, int, error) {
	s := int(off)
	e := s + int(length)
	if s < 0 || e < s || e > limit {
		return 0, 0, fmt.Errorf("lipi_data.bin: table range %d..%d out of bounds (len %d)", s, e, limit)
	}
	return s, e, nil
}

func loadLipiDataBin(raw string) (*loadedLipiData, error) {
	if len(raw) < headerSize || raw[:8] != lipiDataMagic {
		return nil, fmt.Errorf("lipi_data.bin: not a lipi data file")
	}
	if got := u32At(raw, 8); got != lipiDataVersion {
		return nil, fmt.Errorf("lipi_data.bin: wrong format version %d (expected %d): run `bun run make-script-data`", got, lipiDataVersion)
	}
	if int(u32At(raw, 12)) != len(raw) {
		return nil, fmt.Errorf("lipi_data.bin: wrong length")
	}

	strsOff, strsLen, err := secBounds(raw, secStrs, 1)
	if err != nil {
		return nil, err
	}
	strs := raw[strsOff : strsOff+strsLen]
	if !utf8.ValidString(strs) {
		return nil, fmt.Errorf("lipi_data.bin: texts are not valid UTF-8")
	}
	if len(strs) < 8 || strs[len(strs)-8:] != "\x00\x00\x00\x00\x00\x00\x00\x00" {
		return nil, fmt.Errorf("lipi_data.bin: texts do not end with 8 NUL bytes")
	}

	// Read shared pools into flat contiguous slices (one allocation per pool).
	readI16s := func(sec int) ([]int16, error) {
		off, n, err := secBounds(raw, sec, 2)
		if err != nil {
			return nil, err
		}
		out := make([]int16, n)
		for i := range n {
			out[i] = int16(u16At(raw, off+i*2))
		}
		return out, nil
	}
	readU8s := func(sec int) ([]uint8, error) {
		off, n, err := secBounds(raw, sec, 1)
		if err != nil {
			return nil, err
		}
		out := make([]uint8, n)
		copy(out, raw[off:off+n])
		return out, nil
	}
	readU16s := func(sec int) ([]uint16, error) {
		off, n, err := secBounds(raw, sec, 2)
		if err != nil {
			return nil, err
		}
		out := make([]uint16, n)
		for i := range n {
			out[i] = u16At(raw, off+i*2)
		}
		return out, nil
	}
	readU32s := func(sec int) ([]uint32, error) {
		off, n, err := secBounds(raw, sec, 4)
		if err != nil {
			return nil, err
		}
		out := make([]uint32, n)
		for i := range n {
			out[i] = u32At(raw, off+i*4)
		}
		return out, nil
	}

	i16s, err := readI16s(secI16s)
	if err != nil {
		return nil, err
	}
	u8s, err := readU8s(secU8s)
	if err != nil {
		return nil, err
	}
	u16s, err := readU16s(secU16s)
	if err != nil {
		return nil, err
	}
	extraU16Chars, err := readU32s(secExtraU16Chars)
	if err != nil {
		return nil, err
	}
	extraU16Vals, err := readU16s(secExtraU16Vals)
	if err != nil {
		return nil, err
	}
	extraU8Chars, err := readU32s(secExtraU8Chars)
	if err != nil {
		return nil, err
	}
	extraU8Vals, err := readU8s(secExtraU8Vals)
	if err != nil {
		return nil, err
	}
	if len(extraU16Chars) != len(extraU16Vals) || len(extraU8Chars) != len(extraU8Vals) {
		return nil, fmt.Errorf("lipi_data.bin: extra char tables are malformed")
	}

	refsOff, refsN, err := secBounds(raw, secRefs, 4)
	if err != nil {
		return nil, err
	}
	refs := make([]refVal, refsN)
	for i := range refsN {
		refs[i] = refVal(u32At(raw, refsOff+i*4))
	}

	ovChars, err := readU32s(secOvChars)
	if err != nil {
		return nil, err
	}
	ovTargets, err := readU8s(secOvTargets)
	if err != nil {
		return nil, err
	}
	if len(ovChars) != len(ovTargets) {
		return nil, fmt.Errorf("lipi_data.bin: overflow transitions are malformed")
	}

	pools := &blobPools{
		strs:          strs,
		i16s:          i16s,
		u8s:           u8s,
		u16s:          u16s,
		extraU16Chars: extraU16Chars,
		extraU16Vals:  extraU16Vals,
		extraU8Chars:  extraU8Chars,
		extraU8Vals:   extraU8Vals,
		refs:          refs,
		ovChars:       ovChars,
		ovTargets:     ovTargets,
	}

	// Decode krama_meta (packed u32 -> flat KramaMeta with zero-copy .rodata Text).
	kmOff, kmN, err := secBounds(raw, secKramaMeta, 4)
	if err != nil {
		return nil, err
	}
	kramaMeta := make([]KramaMeta, kmN)
	for i := range kmN {
		packed := u32At(raw, kmOff+i*4)
		tOff := int(packed & 0x3FFF)
		tLen := int((packed >> 14) & 0x1F)
		kind := (packed >> 19) & 0x7
		if kind > uint32(ListKindSvara) {
			return nil, fmt.Errorf("lipi_data.bin: invalid krama kind %d", kind)
		}
		if !validStrSlice(strs, tOff, tLen) || tOff > len(strs)-8 {
			return nil, fmt.Errorf("lipi_data.bin: krama text out of bounds")
		}
		matraIdx := int16((packed>>22)&0x7F) - 1
		var flags uint8
		if (packed & kramaFlagHalantBit) != 0 {
			flags |= KramaFlagHalant
		}
		if (packed & kramaFlagNuqtaBit) != 0 {
			flags |= KramaFlagNuqta
		}
		kramaMeta[i] = KramaMeta{
			Text:          strs[tOff : tOff+tLen],
			Kind:          ListKind(kind),
			Flags:         flags,
			MatraKramaIdx: matraIdx,
		}
	}

	// Decode compact_maps (12B records) and SoA map columns.
	cmOff, cmN, err := secBounds(raw, secCompactMaps, 12)
	if err != nil {
		return nil, err
	}
	compactMaps := make([]CompactMapEntry, cmN)
	for i := range cmN {
		at := cmOff + i*12
		t0 := u16At(raw, at)
		t1 := u16At(raw, at+2)
		fbKind := raw[at+10]
		flags := raw[at+11]
		if fbKind > uint8(ListKindSvara) || (flags&3) > uint8(KramaKindPrefixOnly) {
			return nil, fmt.Errorf("lipi_data.bin: invalid compact map entry")
		}
		t0Rune := CompactNoRune
		if t0 != noCharU16 {
			t0Rune = rune(t0)
		}
		t1Rune := CompactNoRune
		if t1 != noCharU16 {
			t1Rune = rune(t1)
		}
		compactMaps[i] = CompactMapEntry{
			T0Rune:           t0Rune,
			T1Rune:           t1Rune,
			T0Target:         raw[at+4],
			T1Target:         raw[at+5],
			OverflowIdx:      raw[at+6],
			SingleKrama:      int8(raw[at+7]),
			FallbackKramaIdx: int8(raw[at+8]),
			CustomBackRef:    int8(raw[at+9]),
			FallbackKind:     ListKind(fbKind),
			Flags:            flags,
		}
	}

	mapTextOff, err := readU16s(secMapTextOff)
	if err != nil {
		return nil, err
	}
	mapTextLen, err := readU8s(secMapTextLen)
	if err != nil {
		return nil, err
	}
	mapKrama, err := readU16s(secMapKrama)
	if err != nil {
		return nil, err
	}
	if len(mapTextOff) != cmN || len(mapTextLen) != cmN || len(mapKrama) != cmN {
		return nil, fmt.Errorf("lipi_data.bin: map columns differ in length")
	}
	for i := range cmN {
		off := int(mapTextOff[i])
		l := int(mapTextLen[i])
		if !validStrSlice(strs, off, l) {
			return nil, fmt.Errorf("lipi_data.bin: map key out of bounds")
		}
		mk := mapKrama[i]
		if mk != mapKramaNone {
			if (mk & mapKramaRef) == 0 {
				if int(mk) >= len(singleKramaTable) {
					return nil, fmt.Errorf("lipi_data.bin: inline map krama out of bounds")
				}
			} else {
				ri := int(mk &^ mapKramaRef)
				if ri >= len(refs) {
					return nil, fmt.Errorf("lipi_data.bin: map krama ref out of bounds")
				}
				if off2, l2, ok := refs[ri].get(); !ok || off2+l2 > len(i16s) {
					return nil, fmt.Errorf("lipi_data.bin: map krama list out of bounds")
				}
			}
		}
	}

	// Decode overflow records (16B).
	ovOff, ovN, err := secBounds(raw, secOvRecs, 16)
	if err != nil {
		return nil, err
	}
	ovRecs := make([]overflowRec, ovN)
	for i := range ovN {
		at := ovOff + i*16
		ovRecs[i] = overflowRec{
			a: u32At(raw, at),
			b: u32At(raw, at+4),
			c: u32At(raw, at+8),
			d: u32At(raw, at+12),
		}
	}

	// Decode custom script chars (8B: text Ref, kind u8, _pad u8, back_ref i16).
	cuOff, cuN, err := secBounds(raw, secCustoms, 8)
	if err != nil {
		return nil, err
	}
	customs := make([]CustomScriptCharItem, cuN)
	for i := range cuN {
		at := cuOff + i*8
		text, err := pools.str(refVal(u32At(raw, at)))
		if err != nil {
			return nil, err
		}
		kind := raw[at+4]
		if kind > uint8(ListKindSvara) {
			return nil, fmt.Errorf("lipi_data.bin: invalid custom script char kind %d", kind)
		}
		backRef := int16(u16At(raw, at+6))
		if backRef == noneI16 {
			backRef = -1
		}
		customs[i] = CustomScriptCharItem{
			Text:    text,
			BackRef: backRef,
			Kind:    ListKind(kind),
		}
	}

	// Decode scripts (148B records).
	scOff, scN, err := secBounds(raw, secScripts, 148)
	if err != nil {
		return nil, err
	}
	// Find Normal's krama count for typing_combined_chars validation.
	normalKramas := 0
	for i := range scN {
		at := scOff + i*148
		name, err := pools.str(refVal(u32At(raw, at)))
		if err != nil {
			return nil, err
		}
		if name == "Normal" {
			normalKramas = int(u32At(raw, at+24))
			break
		}
	}

	readCharTableRec := func(at int) charTableRec {
		return charTableRec{
			ascii:          u32At(raw, at),
			primaryBlockID: u32At(raw, at+4),
			primaryBlock:   u32At(raw, at+8),
			extra:          refVal(u32At(raw, at+12)),
		}
	}

	checkHash := func(off, length uint32, records int) ([]uint8, error) {
		s, e, err := tableRange(off, length, len(u8s))
		if err != nil {
			return nil, err
		}
		slots := u8s[s:e]
		if len(slots) == 0 {
			return slots, nil
		}
		if len(slots)&(len(slots)-1) != 0 {
			return nil, fmt.Errorf("lipi_data.bin: hash table length not power of two")
		}
		hasZero := false
		for _, v := range slots {
			if v == 0 {
				hasZero = true
			} else if int(v) > records {
				return nil, fmt.Errorf("lipi_data.bin: hash table slot out of bounds")
			}
		}
		if !hasZero {
			return nil, fmt.Errorf("lipi_data.bin: full hash table")
		}
		return slots, nil
	}

	checkTransitions := func(maps []CompactMapEntry, ov Overflow) error {
		limit := len(maps)
		for _, e := range maps {
			if e.T0Rune != CompactNoRune && int(e.T0Target) >= limit {
				return fmt.Errorf("lipi_data.bin: trie t0 target out of bounds")
			}
			if e.T1Rune != CompactNoRune && int(e.T1Target) >= limit {
				return fmt.Errorf("lipi_data.bin: trie t1 target out of bounds")
			}
			if e.OverflowIdx == CompactNoOverflow {
				continue
			}
			if int(e.OverflowIdx) >= len(ov.recs) {
				return fmt.Errorf("lipi_data.bin: overflow index out of bounds")
			}
			rec := ov.recs[e.OverflowIdx]
			if (rec.d & overflowTableFlag) == 0 {
				s, end, err := tableRange(rec.a, rec.b, len(ovTargets))
				if err != nil {
					return err
				}
				for _, t := range ovTargets[s:end] {
					if int(t) >= limit {
						return fmt.Errorf("lipi_data.bin: overflow transition target out of bounds")
					}
				}
			} else {
				ct := charTableRec{
					ascii:          rec.a,
					primaryBlockID: rec.b,
					primaryBlock:   rec.c,
					extra:          refVal(rec.d &^ overflowTableFlag),
				}
				if err := pools.checkCharTableU8(ct, limit); err != nil {
					return err
				}
			}
		}
		return nil
	}

	scripts := make(map[string]*ScriptData, scN)
	for i := range scN {
		at := scOff + i*148
		name, err := pools.str(refVal(u32At(raw, at)))
		if err != nil {
			return nil, err
		}
		id := raw[at+4]
		kindByte := raw[at+5]
		schwaProp := raw[at+6] != 0
		deadSign := int(int8(raw[at+7]))
		halant, err := pools.str(refVal(u32At(raw, at+8)))
		if err != nil {
			return nil, err
		}
		var nuqta *string
		if nq, ok, err := pools.optStr(refVal(u32At(raw, at+12))); err != nil {
			return nil, err
		} else if ok {
			nqCopy := nq
			nuqta = &nqCopy
		}
		schwaChar, err := pools.str(refVal(u32At(raw, at+16)))
		if err != nil {
			return nil, err
		}

		ks, ke, err := tableRange(u32At(raw, at+20), u32At(raw, at+24), len(kramaMeta))
		if err != nil {
			return nil, err
		}
		ms, me, err := tableRange(u32At(raw, at+28), u32At(raw, at+32), cmN)
		if err != nil {
			return nil, err
		}
		ts, te, err := tableRange(u32At(raw, at+36), u32At(raw, at+40), cmN)
		if err != nil {
			return nil, err
		}
		mos, moe, err := tableRange(u32At(raw, at+44), u32At(raw, at+48), len(ovRecs))
		if err != nil {
			return nil, err
		}
		tos, toe, err := tableRange(u32At(raw, at+52), u32At(raw, at+56), len(ovRecs))
		if err != nil {
			return nil, err
		}
		cs, ce, err := tableRange(u32At(raw, at+60), u32At(raw, at+64), len(customs))
		if err != nil {
			return nil, err
		}

		mapsOv := Overflow{recs: ovRecs[mos:moe], pools: pools}
		typingOv := Overflow{recs: ovRecs[tos:toe], pools: pools}
		if err := checkTransitions(compactMaps[ms:me], mapsOv); err != nil {
			return nil, err
		}
		if err := checkTransitions(compactMaps[ts:te], typingOv); err != nil {
			return nil, err
		}
		if deadSign < -1 || deadSign >= me-ms {
			return nil, fmt.Errorf("lipi_data.bin: dead consonant sign index %d out of bounds", deadSign)
		}
		kramaCount := ke - ks
		customCount := ce - cs
		for _, km := range kramaMeta[ks:ke] {
			if km.MatraKramaIdx < -1 || int(km.MatraKramaIdx) >= kramaCount {
				return nil, fmt.Errorf("lipi_data.bin: matra krama index %d out of bounds", km.MatraKramaIdx)
			}
		}
		for _, e := range compactMaps[ms:me] {
			if e.SingleKrama < -1 || int(e.SingleKrama) >= kramaCount {
				return nil, fmt.Errorf("lipi_data.bin: map single krama %d out of bounds", e.SingleKrama)
			}
			if e.FallbackKramaIdx < -1 || int(e.FallbackKramaIdx) >= kramaCount {
				return nil, fmt.Errorf("lipi_data.bin: map fallback krama %d out of bounds", e.FallbackKramaIdx)
			}
			if e.CustomBackRef < -1 || int(e.CustomBackRef) >= customCount {
				return nil, fmt.Errorf("lipi_data.bin: map custom back ref %d out of bounds", e.CustomBackRef)
			}
		}
		for _, e := range compactMaps[ts:te] {
			if e.SingleKrama < -1 || int(e.SingleKrama) >= kramaCount {
				return nil, fmt.Errorf("lipi_data.bin: typing single krama %d out of bounds", e.SingleKrama)
			}
			if e.FallbackKramaIdx < -1 || int(e.FallbackKramaIdx) >= normalKramas {
				return nil, fmt.Errorf("lipi_data.bin: typing fallback krama %d out of bounds", e.FallbackKramaIdx)
			}
			if e.CustomBackRef < -1 || int(e.CustomBackRef) >= customCount {
				return nil, fmt.Errorf("lipi_data.bin: typing custom back ref %d out of bounds", e.CustomBackRef)
			}
		}

		kramaHash, err := checkHash(u32At(raw, at+68), u32At(raw, at+72), ke-ks)
		if err != nil {
			return nil, err
		}
		mapHash, err := checkHash(u32At(raw, at+76), u32At(raw, at+80), me-ms)
		if err != nil {
			return nil, err
		}
		typingHash, err := checkHash(u32At(raw, at+84), u32At(raw, at+88), te-ts)
		if err != nil {
			return nil, err
		}
		customHash, err := checkHash(u32At(raw, at+92), u32At(raw, at+96), ce-cs)
		if err != nil {
			return nil, err
		}

		kramaCharsRec := readCharTableRec(at + 100)
		combinedCharsRec := readCharTableRec(at + 116)
		typingCombinedCharsRec := readCharTableRec(at + 132)
		if err := pools.checkCharTableU8(kramaCharsRec, ke-ks); err != nil {
			return nil, err
		}
		if err := pools.checkCharTableU16(combinedCharsRec, me-ms, ke-ks); err != nil {
			return nil, err
		}
		if err := pools.checkCharTableU16(typingCombinedCharsRec, te-ts, normalKramas); err != nil {
			return nil, err
		}

		var scriptType ScriptType
		switch kindByte {
		case 1:
			scriptType = ScriptTypeBrahmic
		case 2:
			scriptType = ScriptTypeOther
		default:
			return nil, fmt.Errorf("lipi_data.bin: invalid script type %d", kindByte)
		}

		scripts[name] = &ScriptData{
			ScriptName:           name,
			ScriptID:             id,
			ScriptType:           scriptType,
			KramaMeta:            kramaMeta[ks:ke],
			CustomScriptCharsArr: customs[cs:ce],
			TextToKramaMap: MapTable{
				Compact:  compactMaps[ms:me],
				textOff:  mapTextOff[ms:me],
				textLen:  mapTextLen[ms:me],
				krama:    mapKrama[ms:me],
				Overflow: mapsOv,
				pools:    pools,
			},
			TypingTextToKramaMap: MapTable{
				Compact:  compactMaps[ts:te],
				textOff:  mapTextOff[ts:te],
				textLen:  mapTextLen[ts:te],
				krama:    mapKrama[ts:te],
				Overflow: typingOv,
				pools:    pools,
			},
			KramaTextCharLookup:      pools.charTableU8(kramaCharsRec),
			CombinedCharLookup:       pools.charTableU16(combinedCharsRec),
			TypingCombinedCharLookup: pools.charTableU16(typingCombinedCharsRec),
			kramaHash:                kramaHash,
			mapHash:                  mapHash,
			typingHash:               typingHash,
			customHash:               customHash,
			DeadConsonantSignIndex:   deadSign,
			SchwaProperty:            schwaProp,
			Halant:                   halant,
			Nuqta:                    nuqta,
			SchwaCharacter:           schwaChar,
		}
	}

	expectedList := generatedScriptListData()
	if len(scripts) != len(expectedList.Scripts) {
		return nil, fmt.Errorf("lipi_data.bin: script count %d does not match script list (%d)", len(scripts), len(expectedList.Scripts))
	}
	for _, expectedName := range expectedList.Scripts {
		if _, ok := scripts[expectedName]; !ok {
			return nil, fmt.Errorf("lipi_data.bin: missing script %q", expectedName)
		}
	}

	// Decode rules (32B) and options (28B).
	rlOff, rlN, err := secBounds(raw, secRules, 32)
	if err != nil {
		return nil, err
	}
	allRules := make([]Rule, rlN)
	for i := range rlN {
		at := rlOff + i*32
		kind := u32At(raw, at)
		useRepRaw := u32At(raw, at+4)
		checkInRaw := u32At(raw, at+8)
		var useRep *bool
		switch useRepRaw {
		case 1:
			v := false
			useRep = &v
		case 2:
			v := true
			useRep = &v
		}
		var checkIn *CheckIn
		switch checkInRaw {
		case 1:
			v := CheckInInput
			checkIn = &v
		case 2:
			v := CheckInOutput
			checkIn = &v
		}
		replaceWith, err := pools.i16sSlice(refVal(u32At(raw, at+20)))
		if err != nil {
			return nil, err
		}
		if kind == 0 {
			prev, err := pools.i16sSlice(refVal(u32At(raw, at+12)))
			if err != nil {
				return nil, err
			}
			following, err := pools.i16sSlice(refVal(u32At(raw, at+16)))
			if err != nil {
				return nil, err
			}
			allRules[i] = Rule{
				Type:        "replace_prev_krama_keys",
				UseReplace:  useRep,
				CheckIn:     checkIn,
				Prev:        prev,
				Following:   following,
				ReplaceWith: replaceWith,
			}
		} else {
			groupRefs, err := pools.refsSlice(refVal(u32At(raw, at+24)))
			if err != nil {
				return nil, err
			}
			toReplace := make([][]int16, len(groupRefs))
			for g, gr := range groupRefs {
				sl, err := pools.i16sSlice(gr)
				if err != nil {
					return nil, err
				}
				toReplace[g] = sl
			}
			var replaceText *string
			if rt, ok, err := pools.optStr(refVal(u32At(raw, at+28))); err != nil {
				return nil, err
			} else if ok {
				rtCopy := rt
				replaceText = &rtCopy
			}
			allRules[i] = Rule{
				Type:        "direct_replace",
				UseReplace:  useRep,
				CheckIn:     checkIn,
				ToReplace:   toReplace,
				ReplaceWith: replaceWith,
				ReplaceText: replaceText,
			}
		}
	}

	optOff, optN, err := secBounds(raw, secOptions, 28)
	if err != nil {
		return nil, err
	}
	scriptTypeOf := func(v uint32) *ScriptType {
		var st ScriptType
		switch v {
		case 1:
			st = ScriptTypeBrahmic
		case 2:
			st = ScriptTypeOther
		case 3:
			st = ScriptTypeAll
		default:
			return nil
		}
		return &st
	}
	strList := func(r refVal) ([]string, error) {
		rSlice, err := pools.refsSlice(r)
		if err != nil || len(rSlice) == 0 {
			return nil, err
		}
		out := make([]string, len(rSlice))
		for j, sr := range rSlice {
			s, err := pools.str(sr)
			if err != nil {
				return nil, err
			}
			out[j] = s
		}
		return out, nil
	}
	customOptions := make(map[string]CustomOption, optN)
	for i := range optN {
		at := optOff + i*28
		key, err := pools.str(refVal(u32At(raw, at)))
		if err != nil {
			return nil, err
		}
		fromNames, err := strList(refVal(u32At(raw, at+4)))
		if err != nil {
			return nil, err
		}
		toNames, err := strList(refVal(u32At(raw, at+12)))
		if err != nil {
			return nil, err
		}
		checkIn := CheckInInput
		if u32At(raw, at+20) == 2 {
			checkIn = CheckInOutput
		}
		var optRules []Rule
		if roff, rlen, ok := refVal(u32At(raw, at+24)).get(); ok {
			if roff+rlen > len(allRules) {
				return nil, fmt.Errorf("lipi_data.bin: option rules out of bounds")
			}
			optRules = allRules[roff : roff+rlen]
		}
		customOptions[key] = CustomOption{
			FromScriptName: fromNames,
			FromScriptType: scriptTypeOf(u32At(raw, at+8)),
			ToScriptName:   toNames,
			ToScriptType:   scriptTypeOf(u32At(raw, at+16)),
			CheckIn:        checkIn,
			Rules:          optRules,
		}
	}

	return &loadedLipiData{
		scripts:       scripts,
		customOptions: customOptions,
	}, nil
}

// hashText computes the lookup hash matching `hashText` in lipi_data_bin.ts and Rust's `hash_text`.
func hashText(s string) uint32 {
	n := len(s)
	h := uint32(0x811c9dc5) ^ uint32(n)
	i := 0
	for ; i+4 <= n; i += 4 {
		chunk := uint32(s[i]) | uint32(s[i+1])<<8 | uint32(s[i+2])<<16 | uint32(s[i+3])<<24
		h = bits.RotateLeft32(h^chunk, 13) * 0x9e3779b1
	}
	if rem := n - i; rem > 0 {
		var last uint32
		switch rem {
		case 1:
			last = uint32(s[i])
		case 2:
			last = uint32(s[i]) | uint32(s[i+1])<<8
		case 3:
			last = uint32(s[i]) | uint32(s[i+1])<<8 | uint32(s[i+2])<<16
		}
		h = bits.RotateLeft32(h^last, 13) * 0x9e3779b1
	}
	h ^= h >> 16
	h *= 0x85ebca6b
	return h ^ (h >> 13)
}

func hashLookup(slots []uint8, text string, key func(i int) string) int {
	if len(slots) == 0 {
		return -1
	}
	mask := len(slots) - 1
	i := int(hashText(text)) & mask
	for {
		v := slots[i]
		if v == 0 {
			return -1
		}
		idx := int(v - 1)
		if key(idx) == text {
			return idx
		}
		i = (i + 1) & mask
	}
}
