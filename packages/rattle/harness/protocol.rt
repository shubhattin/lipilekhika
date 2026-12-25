// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

//! What a harness and `run_tests.sh` agree on.

/// The exit status after a test returns. It isn't 0, so a test that exits early doesn't pass.
const PASSED: u8 = 50;
const RETURNED_AN_ERROR: u8 = 51;
pub const NO_SUCH_TEST: u8 = 52;

/// Takes the id and the path of each test, and gives the exit status.
macro_rules! run_requested {
    ($($id:literal => $test:path,)*) => {
        match protocol::requested() {
            $(Some($id) => protocol::Outcome::status($test()),)*
            _ => protocol::NO_SUCH_TEST,
        }
    };
}

/// The argument is the id of the one test to run, in hexadecimal.
pub fn requested() -> Option<u64> {
    let argument = std::env::args().nth(1)?;
    u64::from_str_radix(&argument, 16).ok()
}

pub trait Outcome {
    fn status(self) -> u8;
}

impl Outcome for () {
    fn status(self) -> u8 {
        PASSED
    }
}

/// A test that has a result turns it into an exit status, as `main` does.
impl Outcome for u8 {
    fn status(self) -> u8 {
        if self == 0 { PASSED } else { RETURNED_AN_ERROR }
    }
}
