"""Standalone smoke check for an installed `lipilekhika` wheel.

Run from outside `packages/python` (or with `uv run --no-project --no-index --find-links ...`)
so Python imports the installed wheel rather than the source tree.
"""

from __future__ import annotations

import platform
import sys

import lipilekhika
from lipilekhika import SCRIPT_LIST, transliterate
from lipilekhika.typing import create_typing_context


def check(label: str, actual: object, expected: object) -> None:
    if actual != expected:
        raise AssertionError(f"{label}: expected {expected!r}, got {actual!r}")


def main() -> None:
    check("SCRIPT_LIST", "Devanagari" in SCRIPT_LIST, True)

    # ASCII -> Indic, Indic -> ASCII, and supplementary-plane Brahmi
    check(
        "Normal -> Devanagari",
        transliterate("namaskAra", "Normal", "Devanagari"),
        "नमस्कार",
    )
    check(
        "Devanagari -> Normal",
        transliterate("नमस्कार", "Devanagari", "Normal"),
        "namaskAra",
    )
    check("Devanagari -> Brahmi", transliterate("गङ्गा", "Devanagari", "Brahmi"), "𑀕𑀗𑁆𑀕𑀸")
    check("Brahmi -> Gujarati", transliterate("𑀕𑀗𑁆𑀕𑀸", "Brahmi", "Gujarati"), "ગઙ્ગા")

    # Custom options + empty options
    check(
        "custom options",
        transliterate(
            "गङ्गा",
            "Devanagari",
            "Gujarati",
            {"brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra": True},
        ),
        "ગંગા",
    )
    check("empty options", transliterate("namaste", "Normal", "Devanagari", {}), "नमस्ते")

    # Lone surrogates + same-script passthrough
    check(
        "lone surrogate",
        transliterate("ka\ud800kha", "Normal", "Devanagari"),
        "क\ufffdख",
    )
    check(
        "same-script passthrough",
        transliterate("ka\ud800", "Hindi", "Sanskrit"),
        "ka\ud800",
    )

    # Long string (>= 2048 bytes, exercises GIL-detach path)
    long_in = "namaste " * 400
    check("long input", transliterate(long_in, "Normal", "Devanagari"), "नमस्ते " * 400)

    # Typing context (normal keys, empty key, lone surrogate, frozen TypingDiff)
    ctx = create_typing_context("Devanagari")
    out = ""
    for ch in "namaskAra":
        diff = ctx.take_key_input(ch)
        if diff.to_delete_chars_count:
            out = out[: -diff.to_delete_chars_count]
        out += diff.diff_add_text
    check("typing", out, "नमस्कार")

    empty_diff = ctx.take_key_input("")
    check("empty key del", empty_diff.to_delete_chars_count, 0)
    check("empty key add", empty_diff.diff_add_text, "")

    surr_diff = ctx.take_key_input("\ud801")
    check("surrogate key add", surr_diff.diff_add_text, "\ufffd")
    check("surrogate key ctx", surr_diff.context_length, 0)

    try:
        empty_diff.diff_add_text = "x"  # ty:ignore[invalid-assignment]
    except AttributeError:
        pass
    else:
        raise AssertionError("TypingDiff should be frozen")

    print(
        f"Python wheel smoke check passed ({platform.system()} {platform.machine()}, "
        f"Python {sys.version.split()[0]}, from {lipilekhika.__file__})"
    )


if __name__ == "__main__":
    main()
