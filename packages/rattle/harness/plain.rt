// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

//! The program that runs the tests with no `io` clause. It is unconfined, since they may be.
//!
//! It is an ordinary program, which depends on a crate that was built with `--tests`.

#![dialect(Rust)]

#[macro_use]
mod protocol;

/// Calls a macro with each of those tests.
macro_rules! with_tests {
    ($callback:ident) => { builtin # with_tests };
}

fn main() -> u8 {
    with_tests!(run_requested)
}
