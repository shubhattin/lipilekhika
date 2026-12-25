//! The cases of the repo's `test_data`, for the tests and the benchmark. Rattle and `rustc` both
//! compile this crate, so that the benchmarks of the two packages are the same program.

mod yaml;

use std::fs;
use std::path::{Path, PathBuf};

use yaml::Record;

/// A case of `test_data/transliteration`
#[derive(Debug, Clone)]
pub struct Case {
    /// The path of its file, below `test_data`
    pub file: String,
    pub index: String,
    pub from: String,
    pub to: String,
    pub input: String,
    pub output: String,
    pub options: Vec<(String, bool)>,
    pub reversible: bool,
    pub todo: bool,
}

/// A case of `test_data/typing`
#[derive(Debug, Clone)]
pub struct TypingCase {
    pub file: String,
    pub index: String,
    pub script: String,
    pub text: String,
    pub output: String,
    pub use_native_numerals: Option<bool>,
    pub include_inherent_vowel: Option<bool>,
    pub preserve_check: bool,
    pub todo: bool,
}

/// `test_data` of the repo: `$LIPI_TEST_DATA`, or where it is from this package
fn root() -> PathBuf {
    match std::env::var("LIPI_TEST_DATA") {
        Ok(path) => PathBuf::from(path),
        Err(_) => PathBuf::from("../../test_data"),
    }
}

fn list(folder: &Path, files: &mut Vec<String>) {
    let entries = fs::read_dir(folder)
        .unwrap_or_else(|e| panic!("can't list {}: {e}", folder.display()));
    for entry in entries {
        let path = entry.expect("an entry of the folder").path();
        let name = path.display().to_string();
        if path.is_dir() {
            // (its cases have another form, no package's tests of typing read them)
            if !name.ends_with("typing/context") {
                list(&path, files);
            }
        } else if name.ends_with(".yaml") {
            files.push(name);
        }
    }
}

/// The records of every file below `folder` of `test_data`, by the files' paths
fn records(folder: &str) -> Vec<(String, Record)> {
    let root = root();
    let mut files = Vec::new();
    list(&root.join(folder), &mut files);
    files.sort();
    assert!(!files.is_empty(), "no test data in {folder}");
    let start = root.display().to_string().len() + 1;
    let mut all = Vec::new();
    for file in files {
        let text = fs::read_to_string(&file).unwrap_or_else(|e| panic!("can't read {file}: {e}"));
        let records = yaml::parse(&text).unwrap_or_else(|e| panic!("{file}: {e}"));
        for record in records {
            all.push((file[start..].to_string(), record));
        }
    }
    all
}

pub fn transliteration() -> Vec<Case> {
    let mut cases = Vec::new();
    for (file, record) in records("transliteration") {
        cases.push(Case {
            index: record.text("index"),
            from: record.text("from"),
            to: record.text("to"),
            input: record.text("input"),
            output: record.text("output"),
            options: record.flags("options"),
            reversible: record.flag("reversible"),
            todo: record.flag("todo"),
            file,
        });
    }
    cases
}

pub fn typing() -> Vec<TypingCase> {
    let mut cases = Vec::new();
    for (file, record) in records("typing") {
        let options = record.flags("options");
        let option = |name: &str| {
            let found = options.iter().find(|(key, _)| key == name);
            found.map(|(_, value)| *value)
        };
        cases.push(TypingCase {
            index: record.text("index"),
            script: record.text("script"),
            text: record.text("text"),
            output: record.text("output"),
            use_native_numerals: option("useNativeNumerals"),
            include_inherent_vowel: option("includeInherentVowel"),
            preserve_check: record.flag("preserve_check"),
            todo: record.flag("todo"),
            file,
        });
    }
    cases
}
