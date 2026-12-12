"""Threads: many threads using the module at once, and free-threaded Python (no GIL)."""

import subprocess
import sys
import sysconfig
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from lipilekhika import transliterate
from lipilekhika.typing import create_typing_context

FREE_THREADED = bool(sysconfig.get_config_var("Py_GIL_DISABLED"))

# short texts and one over the 2 KB GIL-detach threshold of the binding
TEXTS = ["namaste", "kRShNa", "gaNgA 2025", "na jAyatE mriyatE vA " * 120]


def _type(keys: str) -> str:
    ctx = create_typing_context("Devanagari")
    out = ""
    for key in keys:
        diff = ctx.take_key_input(key)
        if diff.to_delete_chars_count:
            out = out[: -diff.to_delete_chars_count]
        out += diff.diff_add_text
    return out


@pytest.mark.skipif(not FREE_THREADED, reason="free-threaded Python only")
def test_import_keeps_the_gil_disabled():
    # a fresh interpreter: another extension module loaded by the tests could turn the GIL on
    result = subprocess.run(
        [
            sys.executable,
            "-W",
            "error::RuntimeWarning",
            "-c",
            "import sys, lipilekhika, lipilekhika.typing; print(sys._is_gil_enabled())",
        ],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout.strip() == "False"


def test_threads_transliterate_and_type():
    expected = [
        (transliterate(text, "Normal", "Devanagari"), _type(text[:40]))
        for text in TEXTS
    ]

    def work(i: int) -> tuple[str, str]:
        text = TEXTS[i % len(TEXTS)]
        # each thread its own typing context
        return transliterate(text, "Normal", "Devanagari"), _type(text[:40])

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(work, range(200)))

    for i, result in enumerate(results):
        assert result == expected[i % len(TEXTS)]
