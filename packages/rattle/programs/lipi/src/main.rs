//! Transliterates standard input: `lipi FROM TO`, such as `echo namaste | lipi Normal Devanagari`.

use std::io::Read;
use std::str::FromStr;

use lipilekhika::{Script, transliterate};

fn main() -> u8 {
    let script = |index| std::env::args().nth(index).and_then(|name| Script::from_str(&name).ok());
    let (Some(from), Some(to)) = (script(1), script(2)) else {
        eprintln!("usage: lipi FROM TO, with two scripts or languages");
        return 2;
    };
    let mut text = String::new();
    if let Err(error) = std::io::stdin().read_to_string(&mut text) {
        eprintln!("can't read the text: {error}");
        return 1;
    }
    print!("{}", transliterate(&text, from, to, None));
    0
}
