//! A reader of the part of YAML that the test data uses, an error on anything else: a list of
//! records, whose values are one line (plain or in double quotes), a block (`|`) or a record of flags.

/// `key: value` lines, and those of a nested record
#[derive(Debug, Default)]
pub struct Record {
    values: Vec<(String, String)>,
    nested: Vec<(String, Vec<(String, bool)>)>,
}

impl Record {
    /// Panics if there is none
    pub fn text(&self, key: &str) -> String {
        let found = self.values.iter().find(|(name, _)| name == key);
        match found {
            Some((_, value)) => value.clone(),
            None => panic!("a record has no {key}: {self:?}"),
        }
    }

    pub fn flag(&self, key: &str) -> bool {
        self.values.iter().any(|(name, value)| name == key && value == "true")
    }

    pub fn flags(&self, key: &str) -> Vec<(String, bool)> {
        let found = self.nested.iter().find(|(name, _)| name == key);
        found.map(|(_, flags)| flags.clone()).unwrap_or_default()
    }
}

fn is_blank(line: &str) -> bool {
    let text = line.trim_start();
    text.is_empty() || text.starts_with('#')
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

pub fn parse(text: &str) -> Result<Vec<Record>, String> {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut records: Vec<Record> = Vec::new();
    let mut at = 0;
    while at < lines.len() {
        let line = lines[at];
        at += 1;
        if is_blank(line) {
            continue;
        }
        let entry = match line.strip_prefix("- ") {
            Some(first) => {
                records.push(Record::default());
                first
            }
            None if indent_of(line) == 2 => &line[2..],
            None => return Err(format!("line {at} is not read: {line:?}")),
        };
        let record = records.last_mut().ok_or("a list has to be first")?;
        let (key, value) = key_and_value(entry).ok_or_else(|| format!("line {at} has no key"))?;
        if value == "|" {
            let mut block = String::new();
            while at < lines.len() && (indent_of(lines[at]) >= 4 || lines[at].trim().is_empty()) {
                block.push_str(lines[at].get(4..).unwrap_or(""));
                block.push('\n');
                at += 1;
            }
            // (one line break at the end is kept)
            let kept = block.trim_end_matches('\n').len();
            block.truncate(kept);
            block.push('\n');
            record.values.push((key, block));
        } else if value.is_empty() {
            let mut flags = Vec::new();
            while at < lines.len() && (indent_of(lines[at]) >= 4 || is_blank(lines[at])) {
                if !is_blank(lines[at]) {
                    let flag = key_and_value(lines[at].trim_start());
                    let (name, value) = flag.ok_or_else(|| format!("line {} has no key", at + 1))?;
                    match value.as_str() {
                        "true" => flags.push((name, true)),
                        "false" => flags.push((name, false)),
                        _ => return Err(format!("line {} is no flag", at + 1)),
                    }
                }
                at += 1;
            }
            record.nested.push((key, flags));
        } else {
            record.values.push((key, value));
        }
    }
    Ok(records)
}

/// A `|` stands for a block, and an empty value for a nested record or none
fn key_and_value(entry: &str) -> Option<(String, String)> {
    let (key, rest) = if entry.starts_with('"') {
        quoted(entry)?
    } else {
        let end = entry.find(':')?;
        (entry[..end].to_string(), &entry[end..])
    };
    let rest = rest.strip_prefix(':')?.trim();
    if !rest.starts_with('"') {
        // (a comment has a space before it)
        let end = if rest.starts_with('#') { 0 } else { rest.find(" #").unwrap_or(rest.len()) };
        return Some((key, rest[..end].trim_end().to_string()));
    }
    let (value, after) = quoted(rest)?;
    is_blank(after).then_some((key, value))
}

/// The text in the double quotes at the start, and what is after them
fn quoted(text: &str) -> Option<(String, &str)> {
    let mut value = String::new();
    let mut chars = text.strip_prefix('"')?.chars();
    loop {
        let c = match chars.next()? {
            '"' => return Some((value, chars.as_str())),
            '\\' => match chars.next()? {
                'n' => '\n',
                't' => '\t',
                '_' => '\u{a0}',
                'L' => '\u{2028}',
                'x' => code_point(&mut chars, 2)?,
                'u' => code_point(&mut chars, 4)?,
                'U' => code_point(&mut chars, 8)?,
                c @ ('"' | '\\' | '/' | ' ') => c,
                _ => return None,
            },
            c => c,
        };
        value.push(c);
    }
}

fn code_point(chars: &mut std::str::Chars<'_>, digits: usize) -> Option<char> {
    let mut code = 0;
    for _ in 0..digits {
        code = code * 16 + chars.next()?.to_digit(16)?;
    }
    char::from_u32(code)
}
