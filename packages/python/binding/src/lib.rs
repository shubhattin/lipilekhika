use lipilekhika::ScriptListEnum;
use lipilekhika::scripts::Script;
use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyString};
use std::mem::MaybeUninit;
use std::str::FromStr;

mod typing;

/// A script/language name, exactly as JS and Rust read it (no trimming of spaces)
pub(crate) fn py_parse_script(name: &str, label: &str) -> PyResult<Script> {
    Script::from_str(name).map_err(|e| {
        pyo3::exceptions::PyValueError::new_err(format!("invalid {label} {name:?}: {e}"))
    })
}

/// Texts up to this length are read into buffers on the stack
const STACK_LEN: usize = 1024;
/// The GIL is only released for texts from this length on, where other Python threads benefit: a
/// shorter one is done before the GIL would be released and taken again
const GIL_DETACH_MIN_LEN: usize = 1024;

/// Calls `f` with the text of a Python `str` in UTF-16.
///
/// CPython has a `str` as code points of 1, 2 or 4 bytes. The stable ABI gives them quickly (and
/// makes a `str` from UTF-16 quickly, see [`py_string`]), while its UTF-8 is slower to make, stays
/// in the memory of the `str`, and is an error for a lone surrogate. Here that is one of UTF-16,
/// so it is read as U+FFFD like the JS package does.
pub(crate) fn with_utf16<R>(
    text: &Bound<'_, PyString>,
    f: impl FnOnce(&[u16]) -> R,
) -> PyResult<R> {
    let len = text.len()?;
    if len <= STACK_LEN {
        let mut chars = [MaybeUninit::uninit(); STACK_LEN];
        // (a character is at most 2 units)
        let mut units = [MaybeUninit::uninit(); 2 * STACK_LEN];
        return Ok(f(read_utf16(text, len, &mut chars, &mut units)?));
    }
    let mut chars = Vec::with_capacity(len);
    let chars = &mut chars.spare_capacity_mut()[..len];
    let mut units = Vec::with_capacity(2 * len);
    Ok(f(read_utf16(text, len, chars, units.spare_capacity_mut())?))
}

/// Reads the `len` code points of `text` into `chars` (at least as long) and writes them as UTF-16
/// into `units` (at least twice as long)
fn read_utf16<'a>(
    text: &Bound<'_, PyString>,
    len: usize,
    chars: &mut [MaybeUninit<u32>],
    units: &'a mut [MaybeUninit<u16>],
) -> PyResult<&'a [u16]> {
    assert!(chars.len() >= len && units.len() >= 2 * len);
    // SAFETY: the buffer has the given size, all `len` code points of the `str` fit there.
    let chars = unsafe {
        let buffer = chars.as_mut_ptr().cast::<u32>();
        if ffi::PyUnicode_AsUCS4(text.as_ptr(), buffer, chars.len() as ffi::Py_ssize_t, 0).is_null()
        {
            return Err(PyErr::fetch(text.py()));
        }
        std::slice::from_raw_parts(buffer, len)
    };
    let mut written = 0;
    if chars.iter().fold(0, |all, c| all | c) <= 0xFFFF {
        for (unit, &c) in units.iter_mut().zip(chars) {
            unit.write(c as u16);
        }
        written = len;
    } else {
        for &c in chars {
            if let Some(over) = c.checked_sub(0x10000) {
                units[written].write(0xD800 | (over >> 10) as u16);
                units[written + 1].write(0xDC00 | (over & 0x3FF) as u16);
                written += 2;
            } else {
                units[written].write(c as u16);
                written += 1;
            }
        }
    }
    // SAFETY: the first `written` units are initialized.
    Ok(unsafe { std::slice::from_raw_parts(units.as_ptr().cast::<u16>(), written) })
}

/// A Python `str` of UTF-16 `units` (without lone surrogates)
fn py_string<'py>(py: Python<'py>, units: &[u16]) -> PyResult<Bound<'py, PyString>> {
    // (given a byte order, a U+FEFF at the start is a part of the text)
    let mut byte_order = if cfg!(target_endian = "little") {
        -1
    } else {
        1
    };
    // SAFETY: the pointer and the size in bytes are the ones of `units`, the result is a new
    // reference to a `str`, or null with an exception.
    unsafe {
        let text = ffi::PyUnicode_DecodeUTF16(
            units.as_ptr().cast(),
            size_of_val(units) as ffi::Py_ssize_t,
            std::ptr::null(),
            &mut byte_order,
        );
        Ok(Bound::from_owned_ptr_or_err(py, text)?.cast_into_unchecked())
    }
}

#[pyfunction]
#[pyo3(signature = (text, from_script, to_script, trans_options=None))]
fn transliterate<'py>(
    py: Python<'py>,
    text: &Bound<'py, PyString>,
    from_script: &str,
    to_script: &str,
    trans_options: Option<&Bound<'_, PyDict>>,
) -> PyResult<Bound<'py, PyString>> {
    let options = match trans_options {
        Some(dict) if !dict.is_empty() => {
            let mut options = lipilekhika::CustomOptions::default();
            for (k, v) in dict.iter() {
                let key = k.extract::<String>()?;
                let value = v.extract::<bool>()?;
                options.try_set(&key, value).map_err(|_| {
                    pyo3::exceptions::PyValueError::new_err(format!(
                        "unknown trans_options key {key:?}"
                    ))
                })?;
            }
            Some(options)
        }
        _ => None,
    };

    let from = py_parse_script(from_script, "from_script")?;
    let to = py_parse_script(to_script, "to_script")?;

    // a same-script pair returns the text as it is (with a lone surrogate too, like the JS
    // package), nothing is transliterated
    if ScriptListEnum::from(from) == ScriptListEnum::from(to) {
        return Ok(text.clone());
    }

    let output = with_utf16(text, |units| {
        let transliterate =
            || lipilekhika::transliterate_utf16(units, from, to, options.as_ref()).into_owned();
        if units.len() >= GIL_DETACH_MIN_LEN {
            py.detach(transliterate)
        } else {
            transliterate()
        }
    })?;
    py_string(py, &output)
}

#[pyfunction]
#[pyo3(signature = (script_name))]
fn preload_script_data(script_name: &str) -> PyResult<()> {
    let script = py_parse_script(script_name, "script_name")?;
    lipilekhika::preload_script_data(script);
    Ok(())
}

#[pyfunction]
#[pyo3(signature = (script_name))]
fn get_schwa_status_for_script(script_name: &str) -> PyResult<Option<bool>> {
    let script = py_parse_script(script_name, "script_name")?;
    // None for Normal and Romanized, which have no schwa
    Ok(lipilekhika::get_schwa_status_for_script(script))
}

#[pyfunction]
#[pyo3(signature = (from_script, to_script))]
fn get_all_options(from_script: &str, to_script: &str) -> PyResult<Vec<String>> {
    let from = py_parse_script(from_script, "from_script")?;
    let to = py_parse_script(to_script, "to_script")?;
    Ok(lipilekhika::get_all_options(from, to))
}

#[pyfunction]
#[pyo3(signature = (script_name))]
fn get_normalized_script_name(script_name: &str) -> PyResult<String> {
    let script = py_parse_script(script_name, "script_name")?;
    let normalized: ScriptListEnum = script.into();
    Ok(normalized.to_string())
}

#[pyfunction]
#[pyo3(signature = ())]
fn get_script_list_data() -> PyScriptListData {
    PyScriptListData::from(lipilekhika::get_script_list_data())
}

#[pyclass(module = "lipilekhika")]
#[derive(Clone)]
struct PyScriptListData {
    #[pyo3(get)]
    scripts: Vec<String>,
    #[pyo3(get)]
    langs: Vec<String>,
    /// In the order of the Rust data (a `dict` keeps it)
    lang_script_map: Vec<(String, String)>,
    script_alternates_map: Vec<(String, String)>,
}

/// A `dict` with the pairs in their order (a Rust `HashMap` would give a random order)
fn ordered_dict<'py>(py: Python<'py>, pairs: &[(String, String)]) -> PyResult<Bound<'py, PyDict>> {
    let dict = PyDict::new(py);
    for (k, v) in pairs {
        dict.set_item(k, v)?;
    }
    Ok(dict)
}

#[pymethods]
impl PyScriptListData {
    #[getter]
    fn lang_script_map<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        ordered_dict(py, &self.lang_script_map)
    }

    #[getter]
    fn script_alternates_map<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        ordered_dict(py, &self.script_alternates_map)
    }

    fn __repr__(&self) -> String {
        format!(
            "PyScriptListData(scripts={}, langs={}, lang_script_map={}, script_alternates_map={})",
            self.scripts.len(),
            self.langs.len(),
            self.lang_script_map.len(),
            self.script_alternates_map.len()
        )
    }
}

impl From<&lipilekhika::ScriptListData> for PyScriptListData {
    fn from(data: &lipilekhika::ScriptListData) -> Self {
        Self {
            scripts: data.scripts.clone(),
            langs: data.langs.clone(),
            lang_script_map: data
                .lang_script_map
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            script_alternates_map: data
                .script_alternates_map
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        }
    }
}

/// Python bindings to be exported
///
/// `gil_used = false` (the PyO3 default, stated here): the module is safe on free-threaded Python,
/// so importing it does not turn the GIL back on. The script data is immutable `'static` data and
/// the mutable classes (`TypingContext`, `TypingContextOptions`) go through PyO3's runtime borrow
/// check: using one object from two threads at the same time raises `RuntimeError`.
#[pymodule(gil_used = false)]
fn _lipilekhika(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(transliterate, m)?)?;
    m.add_function(wrap_pyfunction!(preload_script_data, m)?)?;
    m.add_function(wrap_pyfunction!(get_schwa_status_for_script, m)?)?;
    m.add_function(wrap_pyfunction!(get_all_options, m)?)?;
    m.add_function(wrap_pyfunction!(get_normalized_script_name, m)?)?;
    m.add_function(wrap_pyfunction!(get_script_list_data, m)?)?;
    m.add_class::<PyScriptListData>()?;
    // typing module
    m.add_class::<typing::TypingContextOptions>()?;
    m.add_class::<typing::TypingDiff>()?;
    m.add_class::<typing::TypingContext>()?;
    m.add_function(wrap_pyfunction!(typing::create_typing_context, m)?)?;
    m.add_function(wrap_pyfunction!(
        typing::default_auto_context_clear_time_ms,
        m
    )?)?;
    m.add_function(wrap_pyfunction!(typing::default_use_native_numerals, m)?)?;
    m.add_function(wrap_pyfunction!(typing::default_include_inherent_vowel, m)?)?;
    m.add_class::<typing::ScriptTypingDataMap>()?;
    m.add_function(wrap_pyfunction!(typing::get_script_typing_data_map, m)?)?;
    m.add_function(wrap_pyfunction!(typing::get_script_krama_data, m)?)?;
    m.add_function(wrap_pyfunction!(typing::get_script_input_texts, m)?)?;
    Ok(())
}
