//! The Rust side of `../bench.blood`, with the same modes and output. And `random OUT`: writes
//! random texts for all script pairs, with what Rust makes of them as the expected output. `plain OUT`:
//! writes the cases that `packages/bend` has: no typing, no custom options, Rust's output as the expected one.

use lipilekhika::typing::{TypingContextOptions, emulate_typing};
use lipilekhika::{
    CustomOptions, Script, get_script_input_texts, get_script_krama_data,
    get_script_typing_data_map, transliterate, transliterate_utf16,
};
use std::hint::black_box;
use std::time::Instant;

const TYPING: u16 = 1;
const ASCII_NUMERALS: u16 = 2;
const INHERENT_VOWEL: u16 = 4;
const HAS_EXPECTED: u16 = 8;

struct Case {
    from: Script,
    to: Script,
    from_id: u8,
    to_id: u8,
    flags: u16,
    options: u32,
    input: String,
    input_utf16: Vec<u16>,
    expected: String,
}

fn take<'a>(data: &mut &'a [u8], len: usize) -> &'a [u8] {
    let (head, rest) = data.split_at(len);
    *data = rest;
    head
}

fn number(data: &mut &[u8]) -> u32 {
    u32::from_le_bytes(take(data, 4).try_into().unwrap())
}

fn text(data: &mut &[u8]) -> String {
    let len = number(data) as usize;
    String::from_utf8(take(data, len).to_vec()).unwrap()
}

fn read_cases(mut data: &[u8]) -> Vec<Case> {
    let count = number(&mut data);
    let case = |_| {
        let head = take(&mut data, 4);
        let options = number(&mut data);
        let input = text(&mut data);
        Case {
            from: Script::from_id(head[0]).unwrap(),
            to: Script::from_id(head[1]).unwrap(),
            from_id: head[0],
            to_id: head[1],
            flags: u16::from_le_bytes([head[2], head[3]]),
            options,
            input_utf16: input.encode_utf16().collect(),
            input,
            expected: text(&mut data),
        }
    };
    (0..count).map(case).collect()
}

fn options_of(mask: u32) -> Option<CustomOptions> {
    (mask != 0).then(|| CustomOptions::from_bitmask(mask))
}

fn type_case(case: &Case) -> String {
    let options = TypingContextOptions {
        use_native_numerals: case.flags & ASCII_NUMERALS == 0,
        include_inherent_vowel: case.flags & INHERENT_VOWEL != 0,
        ..TypingContextOptions::default()
    };
    emulate_typing(&case.input, case.to, Some(options))
}

fn run_case(case: &Case) -> String {
    if case.flags & TYPING != 0 {
        return type_case(case);
    }
    transliterate(
        &case.input,
        case.from,
        case.to,
        options_of(case.options).as_ref(),
    )
    .into_owned()
}

#[inline(never)]
fn pass_utf8(cases: &[Case]) -> usize {
    let one = |case: &Case| {
        let options = options_of(case.options);
        black_box(transliterate(
            &case.input,
            case.from,
            case.to,
            options.as_ref(),
        ))
        .len()
    };
    cases.iter().map(one).sum()
}

#[inline(never)]
fn pass_utf16(cases: &[Case]) -> usize {
    let one = |case: &Case| {
        let options = options_of(case.options);
        let output = transliterate_utf16(&case.input_utf16, case.from, case.to, options.as_ref());
        black_box(output).len()
    };
    cases.iter().map(one).sum()
}

#[inline(never)]
fn pass_typing(cases: &[Case]) -> usize {
    let normal = cases.iter().filter(|case| case.from == Script::Normal);
    normal.map(|case| black_box(type_case(case)).len()).sum()
}

fn hash_bytes(start: u64, bytes: &[u8]) -> u64 {
    let add = |hash: u64, byte: &u8| (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
    add(bytes.iter().fold(start, add), &0xff)
}

fn check(cases: &[Case]) -> bool {
    let mut hash = 0xcbf29ce484222325;
    let mut failed = 0;
    for case in cases {
        let output = run_case(case);
        hash = hash_bytes(hash, output.as_bytes());
        failed += usize::from(case.flags & HAS_EXPECTED != 0 && output != case.expected);
    }
    println!("{} cases, hash {hash:016x}", cases.len());
    if failed > 0 {
        eprintln!("{failed} are not as expected");
    }
    failed == 0
}

/// With the output of Rust as the expected one
fn write_cases(path: &str, cases: &[Case]) {
    let mut data = (cases.len() as u32).to_le_bytes().to_vec();
    for case in cases {
        data.extend([case.from_id, case.to_id]);
        data.extend((case.flags | HAS_EXPECTED).to_le_bytes());
        data.extend(case.options.to_le_bytes());
        for text in [&case.input, &run_case(case)] {
            data.extend((text.len() as u32).to_le_bytes());
            data.extend(text.as_bytes());
        }
    }
    std::fs::write(path, data).unwrap();
}

/// All script pairs with random options, and typing into every script
fn write_random(path: &str, mut seed: u64) {
    let mut random = |below: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % below as u64) as usize
    };
    let scripts: Vec<(u8, Script)> = (0..=255)
        .filter_map(|id| Script::from_id(id).ok_or(()).ok().map(|s| (id, s)))
        .collect();
    let signs = [
        " ", "\n", "~", ".", "-", "1", "0", "q", "\0", "\u{0304}", "\u{0323}", "\u{200D}",
        "\u{200C}", "\u{0951}", "\u{0952}", "é", "字", "😀", "्", "k", "A", "²", "³", "⁴",
    ];
    let mut cases: Vec<Case> = Vec::new();
    for &(from_id, from) in &scripts {
        let mut parts: Vec<String> = get_script_input_texts(from);
        let kramas: Vec<String> = get_script_krama_data(from)
            .into_iter()
            .map(|(t, _)| t)
            .collect();
        // the signs which change what is around them come up often
        for _ in 0..30 {
            parts.extend(kramas[49..51].iter().cloned());
        }
        parts.extend(kramas);
        let typing_data = get_script_typing_data_map(from).script_specific_krama_map;
        parts.extend(typing_data.into_iter().map(|(text, ..)| text));
        parts.extend(signs.repeat(4).into_iter().map(String::from));
        for &(to_id, to) in &scripts {
            if from_id == to_id {
                continue;
            }
            for i in 0..60 {
                let len = 1 + random(12);
                let input: String = (0..len)
                    .map(|_| parts[random(parts.len())].as_str())
                    .collect();
                let options = if i % 2 == 0 { 0 } else { random(1 << 9) as u32 };
                cases.push(Case {
                    from,
                    to,
                    from_id,
                    to_id,
                    flags: HAS_EXPECTED,
                    options,
                    input,
                    input_utf16: Vec::new(),
                    expected: String::new(),
                });
            }
        }
    }
    let (normal_id, normal) = (11, Script::Normal);
    for &(to_id, to) in &scripts {
        let data = get_script_typing_data_map(to);
        let lists = data
            .common_krama_map
            .into_iter()
            .chain(data.script_specific_krama_map);
        let mut keys: Vec<String> = lists.flat_map(|(.., keys)| keys).collect();
        keys.extend(signs.iter().take(16).map(|&s| String::from(s)));
        for i in 0..1500 {
            // (some long enough that the start of the context is committed)
            let len = 1 + random(if i % 10 == 0 { 120 } else { 12 });
            let input: String = (0..len)
                .map(|_| keys[random(keys.len())].as_str())
                .collect();
            let flags = TYPING | HAS_EXPECTED | (random(4) as u16) << 1;
            cases.push(Case {
                from: normal,
                to,
                from_id: normal_id,
                to_id,
                flags,
                options: 0,
                input,
                input_utf16: Vec::new(),
                expected: String::new(),
            });
        }
    }
    write_cases(path, &cases);
    println!("{} random cases", cases.len());
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [path, mode, ..] = args.as_slice() else {
        eprintln!(
            "usage: CORPUS check|utf8|utf16|typing [PASSES], CORPUS plain OUT, or OUT random [SEED]"
        );
        std::process::exit(2);
    };
    if mode == "random" {
        let seed = args.get(2).map(|seed| seed.parse().unwrap());
        return write_random(path, seed.unwrap_or(0xD1B5_4A32_D192_ED03));
    }
    let mut cases = read_cases(&std::fs::read(path).unwrap());
    if mode == "plain" {
        cases.retain(|c| c.flags & TYPING == 0 && c.options == 0 && c.from_id != c.to_id);
        return write_cases(&args[2], &cases);
    }
    if mode == "check" {
        std::process::exit(i32::from(!check(&cases)));
    }
    let passes: usize = args.get(2).map_or(20, |passes| passes.parse().unwrap());
    let pass = match mode.as_str() {
        "utf8" => pass_utf8,
        "utf16" => pass_utf16,
        "typing" => pass_typing,
        _ => panic!("unknown mode {mode}"),
    };
    // (one pass before that is not timed)
    let mut total = pass(&cases);
    let mut times: Vec<u128> = Vec::new();
    for _ in 0..passes {
        let start = Instant::now();
        total = black_box(pass(&cases));
        times.push(start.elapsed().as_nanos());
    }
    times.sort();
    println!("{mode} {} {} {total}", times[0], times[times.len() / 2]);
}
