//! The workloads of `packages/rust/src/benches/benchmark.rs`. Rattle and `rustc` both compile this
//! file (`bench/run.sh`), so the two packages run the same program. The hash is of every output.

use std::hint::black_box;
use std::str::FromStr;
use std::time::Instant;

use lipilekhika::typing::{TypingContextOptions, emulate_typing};
use lipilekhika::{CustomOptions, Script, transliterate, transliterate_utf16};

const THREADS: usize = 10;

struct Case {
    from: Script,
    to: Script,
    input: String,
    utf16: Vec<u16>,
    options: Option<CustomOptions>,
    is_auto: bool,
}

struct TypingCase {
    script: Script,
    text: String,
    options: TypingContextOptions,
}

/// FNV-1a
fn add(hash: &mut u64, bytes: &[u8]) {
    for &byte in bytes {
        *hash = (*hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3);
    }
}

/// The time of `pass` in ms, after a few that aren't counted
fn measure(name: &str, samples: usize, mut pass: impl FnMut()) {
    // (the workloads can be chosen by a part of their names)
    let chosen = std::env::args().nth(1).filter(|argument| !argument.starts_with("--"));
    if chosen.is_some_and(|part| !name.contains(part.as_str())) {
        return;
    }
    for _ in 0..samples / 3 {
        pass();
    }
    let mut times: Vec<f64> = Vec::new();
    for _ in 0..samples {
        let start = Instant::now();
        pass();
        times.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    times.sort_by(|a, b| a.total_cmp(b));
    let mean = times.iter().sum::<f64>() / samples as f64;
    println!("{name}\t{:.4}\t{:.4}\t{mean:.4}", times[0], times[samples / 2]);
}

fn main() {
    let script = |name: &str| Script::from_str(name).expect("a script");
    let mut cases = Vec::new();
    for case in test_data::transliteration() {
        if !case.todo {
            cases.push(Case {
                from: script(&case.from),
                to: script(&case.to),
                utf16: case.input.encode_utf16().collect(),
                input: case.input,
                options: (!case.options.is_empty())
                    .then(|| CustomOptions::try_from_pairs(case.options).expect("known options")),
                is_auto: case.file.contains("/auto"),
            });
        }
    }
    let mut typing = Vec::new();
    for case in test_data::typing() {
        if !case.todo {
            let mut options = TypingContextOptions::default();
            options.use_native_numerals = case.use_native_numerals.unwrap_or(true);
            options.include_inherent_vowel = case.include_inherent_vowel.unwrap_or(false);
            typing.push(TypingCase { script: script(&case.script), text: case.text, options });
        }
    }

    let mut hash = 0xcbf2_9ce4_8422_2325;
    for case in &cases {
        let output = transliterate(&case.input, case.from, case.to, case.options.as_ref());
        add(&mut hash, output.as_bytes());
        let output = transliterate_utf16(&case.utf16, case.from, case.to, case.options.as_ref());
        for unit in output.iter() {
            add(&mut hash, &unit.to_le_bytes());
        }
        if case.from == Script::Normal {
            add(&mut hash, emulate_typing(&case.input, case.to, None).as_bytes());
        }
    }
    for case in &typing {
        let output = emulate_typing(&case.text, case.script, Some(case.options.clone()));
        add(&mut hash, output.as_bytes());
    }
    println!("hash\t{hash:016x}");

    let run = |case: &Case| {
        black_box(transliterate(&case.input, case.from, case.to, case.options.as_ref()));
    };
    let is_brahmic = |script: Script| {
        lipilekhika::get_schwa_status_for_script(script).is_some()
    };
    measure("transliterate", 200, || cases.iter().for_each(run));
    for (name, from, to) in [
        ("  brahmic to brahmic", true, true),
        ("  other to brahmic", false, true),
        ("  brahmic to other", true, false),
        ("  other to other", false, false),
    ] {
        let of_kind = cases.iter().filter(|case| {
            case.is_auto && is_brahmic(case.from) == from && is_brahmic(case.to) == to
        });
        let of_kind: Vec<&Case> = of_kind.collect();
        measure(name, 200, || of_kind.iter().for_each(|case| run(case)));
    }
    measure("transliterate, UTF-16", 200, || {
        for case in &cases {
            let options = case.options.as_ref();
            black_box(transliterate_utf16(&case.utf16, case.from, case.to, options));
        }
    });
    measure("type Normal to others", 60, || {
        for case in &cases {
            if case.from == Script::Normal {
                black_box(emulate_typing(&case.input, case.to, None));
            }
        }
    });
    measure("type the typing cases", 1000, || {
        for case in &typing {
            black_box(emulate_typing(&case.text, case.script, Some(case.options.clone())));
        }
    });
    if std::env::args().any(|argument| argument == "--threads") {
        let cases = &cases;
        measure("transliterate, 10 threads", 200, || {
            std::thread::scope(|scope| {
                for chunk in cases.chunks(cases.len().div_ceil(THREADS)) {
                    scope.spawn(move || chunk.iter().for_each(run));
                }
            });
        });
    }
}
