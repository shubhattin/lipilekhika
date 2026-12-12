//! JNI bindings of the lipilekhika crate for Kotlin: the native methods of `NativeLib` and
//! `TypingContext` (package `com.shubhattin.lipilekhika.core` of `packages/kotlin/lipilekhika`),
//! which wraps them in the public Kotlin API.
//!
//! Strings cross as UTF-16 (`GetStringRegion` / `NewString`), the encoding of a Java `String`:
//! no modified UTF-8, and a lone surrogate reads as U+FFFD. Errors are thrown as the Kotlin
//! `LipiException`s, a panic as an `IllegalStateException`.

use jni::JNIEnv;
use jni::objects::{JBooleanArray, JClass, JObject, JObjectArray, JString};
use jni::sys::{self, jboolean, jint, jobjectArray, jsize, jstring};
use lipilekhika::ScriptListEnum;
use lipilekhika::scripts::Script;
use std::mem::MaybeUninit;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::str::FromStr;

mod typing;

/// An error of a call: a Kotlin `LipiException`, or a JNI failure
pub(crate) enum Error {
    /// A script or language name that is not known (`LipiException.InvalidScript`)
    InvalidScript(String),
    /// A transliteration option key that is not known (`LipiException.UnknownOption`)
    UnknownOption(String),
    /// An argument outside its range (`LipiException.InvalidArgument`)
    InvalidArgument(String),
    /// A JNI call failed (a Java exception is pending, eg. an `OutOfMemoryError`)
    Jni(jni::errors::Error),
}

impl From<jni::errors::Error> for Error {
    fn from(e: jni::errors::Error) -> Self {
        Self::Jni(e)
    }
}

pub(crate) type Result<T> = std::result::Result<T, Error>;

const EXCEPTION_CLASS: &str = "com/shubhattin/lipilekhika/core/LipiException";

/// Runs the body of a native method: an error or a panic is thrown as a Java exception, and
/// `default` (ignored by Java) is returned.
pub(crate) fn run<'local, T>(
    env: &mut JNIEnv<'local>,
    default: T,
    body: impl FnOnce(&mut JNIEnv<'local>) -> Result<T>,
) -> T {
    let (class, msg) = match catch_unwind(AssertUnwindSafe(|| body(env))) {
        Ok(Ok(value)) => return value,
        Ok(Err(Error::InvalidScript(msg))) => (format!("{EXCEPTION_CLASS}$InvalidScript"), msg),
        Ok(Err(Error::UnknownOption(msg))) => (format!("{EXCEPTION_CLASS}$UnknownOption"), msg),
        Ok(Err(Error::InvalidArgument(msg))) => (format!("{EXCEPTION_CLASS}$InvalidArgument"), msg),
        Ok(Err(Error::Jni(e))) => {
            if env.exception_check().unwrap_or(true) {
                // the exception of the failed call is thrown
                return default;
            }
            (
                "java/lang/IllegalStateException".into(),
                format!("JNI error: {e}"),
            )
        }
        Err(panic) => {
            let msg = panic
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_default();
            (
                "java/lang/IllegalStateException".into(),
                format!("lipilekhika panicked: {msg}"),
            )
        }
    };
    // when it fails, a Java exception (eg. NoClassDefFoundError) is pending anyway
    let _ = env.throw_new(class, msg);
    default
}

const STACK_UTF16_LEN: usize = 512;
const STACK_UTF8_LEN: usize = STACK_UTF16_LEN * 3;
const STACK_SCRIPT_UTF16_LEN: usize = 64;

/// Encodes UTF-16 `units` into `out` (`out.len() >= units.len() * 3`), replacing lone surrogates
/// with U+FFFD. Returns the number of valid UTF-8 bytes written.
#[inline]
fn utf16_to_utf8_uninit(units: &[u16], out: &mut [MaybeUninit<u8>]) -> usize {
    assert!(out.len() >= units.len() * 3);
    let mut o = 0usize;
    let mut i = 0usize;
    let len = units.len();
    let dst = out.as_mut_ptr().cast::<u8>();
    // SAFETY: `o` advances by at most 3 bytes per UTF-16 unit (4 bytes per 2-unit surrogate pair),
    // so `dst.add(o)` always stays within `out.len() >= len * 3`.
    unsafe {
        while i < len {
            let u = *units.get_unchecked(i);
            if u < 0x80 {
                *dst.add(o) = u as u8;
                o += 1;
                i += 1;
            } else if u < 0x800 {
                *dst.add(o) = (0xC0 | (u >> 6)) as u8;
                *dst.add(o + 1) = (0x80 | (u & 0x3F)) as u8;
                o += 2;
                i += 1;
            } else if (u & 0xF800) != 0xD800 {
                *dst.add(o) = (0xE0 | (u >> 12)) as u8;
                *dst.add(o + 1) = (0x80 | ((u >> 6) & 0x3F)) as u8;
                *dst.add(o + 2) = (0x80 | (u & 0x3F)) as u8;
                o += 3;
                i += 1;
            } else if u <= 0xDBFF && i + 1 < len && (*units.get_unchecked(i + 1) & 0xFC00) == 0xDC00
            {
                let cp = 0x10000
                    + ((((u as u32) - 0xD800) << 10)
                        | ((*units.get_unchecked(i + 1) as u32) - 0xDC00));
                *dst.add(o) = (0xF0 | (cp >> 18)) as u8;
                *dst.add(o + 1) = (0x80 | ((cp >> 12) & 0x3F)) as u8;
                *dst.add(o + 2) = (0x80 | ((cp >> 6) & 0x3F)) as u8;
                *dst.add(o + 3) = (0x80 | (cp & 0x3F)) as u8;
                o += 4;
                i += 2;
            } else {
                *dst.add(o) = 0xEF;
                *dst.add(o + 1) = 0xBF;
                *dst.add(o + 2) = 0xBD;
                o += 3;
                i += 1;
            }
        }
    }
    o
}

/// Reads a Java `String` into stack buffers (heap fallback for > `STACK_UTF16_LEN` UTF-16 units)
/// and passes it as `&str` to `f`, replacing lone surrogates with U+FFFD.
pub(crate) fn with_jstring<R>(
    env: &JNIEnv,
    s: &JString,
    f: impl FnOnce(&str) -> Result<R>,
) -> Result<R> {
    let raw = env.get_raw();
    let s = s.as_raw();
    if s.is_null() {
        return Err(Error::InvalidArgument("a string argument is null".into()));
    }
    // SAFETY: `s` is a non-null local reference to a `String`, and the region read is its length.
    let len = unsafe { ((**raw).GetStringLength.unwrap())(raw, s) as usize };
    if len == 0 {
        return f("");
    }
    if len <= STACK_UTF16_LEN {
        let mut u16_stack = [MaybeUninit::<u16>::uninit(); STACK_UTF16_LEN];
        unsafe {
            ((**raw).GetStringRegion.unwrap())(
                raw,
                s,
                0,
                len as jsize,
                u16_stack.as_mut_ptr().cast(),
            );
        }
        let units = unsafe { std::slice::from_raw_parts(u16_stack.as_ptr().cast::<u16>(), len) };
        let mut u8_stack = [MaybeUninit::<u8>::uninit(); STACK_UTF8_LEN];
        let u8_len = utf16_to_utf8_uninit(units, &mut u8_stack);
        let bytes = unsafe { std::slice::from_raw_parts(u8_stack.as_ptr().cast::<u8>(), u8_len) };
        let text = unsafe { std::str::from_utf8_unchecked(bytes) };
        return f(text);
    }
    let mut u16_heap = Vec::<u16>::with_capacity(len);
    unsafe {
        ((**raw).GetStringRegion.unwrap())(raw, s, 0, len as jsize, u16_heap.as_mut_ptr());
        u16_heap.set_len(len);
    }
    let mut u8_heap = Vec::<u8>::with_capacity(len * 3);
    let u8_len = utf16_to_utf8_uninit(&u16_heap, u8_heap.spare_capacity_mut());
    unsafe { u8_heap.set_len(u8_len) };
    let text = unsafe { std::str::from_utf8_unchecked(&u8_heap) };
    f(text)
}

/// The text of a Java `String` (a lone surrogate reads as U+FFFD)
pub(crate) fn read_string(env: &JNIEnv, s: &JString) -> Result<String> {
    with_jstring(env, s, |text| Ok(text.to_owned()))
}

/// A new Java `String` of `text`
pub(crate) fn new_string(env: &JNIEnv, text: &str) -> Result<jstring> {
    let raw = env.get_raw();
    if text.is_empty() {
        let empty: [u16; 1] = [0];
        // SAFETY: `empty` is non-null and length is 0.
        let s = unsafe { ((**raw).NewString.unwrap())(raw, empty.as_ptr(), 0) };
        if s.is_null() {
            return Err(Error::Jni(jni::errors::Error::JavaException));
        }
        return Ok(s);
    }
    let mut stack = [MaybeUninit::<u16>::uninit(); STACK_UTF16_LEN];
    let mut len = 0usize;
    let mut iter = text.encode_utf16();
    for unit in iter.by_ref() {
        if len == STACK_UTF16_LEN {
            let mut units = Vec::with_capacity(STACK_UTF16_LEN + text.len() / 2);
            // SAFETY: `stack[..STACK_UTF16_LEN]` was initialized in the loop above.
            units.extend_from_slice(unsafe {
                std::slice::from_raw_parts(stack.as_ptr().cast::<u16>(), STACK_UTF16_LEN)
            });
            units.push(unit);
            units.extend(iter);
            // SAFETY: `units` holds `units.len()` UTF-16 units.
            let s =
                unsafe { ((**raw).NewString.unwrap())(raw, units.as_ptr(), units.len() as jsize) };
            if s.is_null() {
                // an OutOfMemoryError is pending
                return Err(Error::Jni(jni::errors::Error::JavaException));
            }
            return Ok(s);
        }
        stack[len].write(unit);
        len += 1;
    }
    // SAFETY: `stack[..len]` was initialized in the loop above.
    let s =
        unsafe { ((**raw).NewString.unwrap())(raw, stack.as_ptr().cast::<u16>(), len as jsize) };
    if s.is_null() {
        // an OutOfMemoryError is pending
        return Err(Error::Jni(jni::errors::Error::JavaException));
    }
    Ok(s)
}

/// A new Java `String[]` of `items`
pub(crate) fn new_string_array<'local, S: AsRef<str>>(
    env: &mut JNIEnv<'local>,
    items: impl ExactSizeIterator<Item = S>,
) -> Result<JObjectArray<'local>> {
    let array = env.new_object_array(items.len() as jsize, "java/lang/String", JObject::null())?;
    for (i, item) in items.enumerate() {
        // SAFETY: a new local reference, deleted after it is stored in the array
        let s = unsafe { JObject::from_raw(new_string(env, item.as_ref())?) };
        env.set_object_array_element(&array, i as jsize, &s)?;
        env.delete_local_ref(s)?;
    }
    Ok(array)
}

/// A new Java array of `items` (arrays themselves), `class` naming their type (eg.
/// `[Ljava/lang/String;`)
pub(crate) fn new_nested_array<'local>(
    env: &mut JNIEnv<'local>,
    class: &str,
    items: Vec<JObjectArray<'local>>,
) -> Result<JObjectArray<'local>> {
    let array = env.new_object_array(items.len() as jsize, class, JObject::null())?;
    for (i, item) in items.into_iter().enumerate() {
        env.set_object_array_element(&array, i as jsize, &item)?;
        env.delete_local_ref(item)?;
    }
    Ok(array)
}

/// A script/language name, exactly as JS and Rust read it (no trimming of spaces)
pub(crate) fn parse_script(env: &JNIEnv, name: &JString, label: &str) -> Result<Script> {
    let raw = env.get_raw();
    let raw_s = name.as_raw();
    if raw_s.is_null() {
        return Err(Error::InvalidArgument("a string argument is null".into()));
    }
    // Fast path: all valid script/language/alias names are short ASCII strings.
    let len = unsafe { ((**raw).GetStringLength.unwrap())(raw, raw_s) as usize };
    if len <= STACK_SCRIPT_UTF16_LEN {
        let mut u16_buf = [MaybeUninit::<u16>::uninit(); STACK_SCRIPT_UTF16_LEN];
        if len > 0 {
            // SAFETY: `raw_s` is a non-null `String` of length `len <= STACK_SCRIPT_UTF16_LEN`.
            unsafe {
                ((**raw).GetStringRegion.unwrap())(
                    raw,
                    raw_s,
                    0,
                    len as jsize,
                    u16_buf.as_mut_ptr().cast(),
                );
            }
        }
        let units = unsafe { std::slice::from_raw_parts(u16_buf.as_ptr().cast::<u16>(), len) };
        let mut ascii = [0u8; STACK_SCRIPT_UTF16_LEN];
        let mut all_ascii = true;
        for (i, &u) in units.iter().enumerate() {
            if u < 0x80 {
                ascii[i] = u as u8;
            } else {
                all_ascii = false;
                break;
            }
        }
        if all_ascii {
            // SAFETY: every byte in `ascii[..len]` is < 0x80 (valid UTF-8).
            let s = unsafe { std::str::from_utf8_unchecked(&ascii[..len]) };
            return Script::from_str(s)
                .map_err(|e| Error::InvalidScript(format!("invalid {label} {s:?}: {e}")));
        }
    }
    let name = read_string(env, name)?;
    Script::from_str(&name)
        .map_err(|e| Error::InvalidScript(format!("invalid {label} {name:?}: {e}")))
}

pub(crate) fn to_jboolean(value: bool) -> jboolean {
    if value { sys::JNI_TRUE } else { sys::JNI_FALSE }
}

fn read_options<'local>(
    env: &mut JNIEnv<'local>,
    option_keys: &JObjectArray<'local>,
    option_values: &JBooleanArray<'local>,
) -> Result<Option<lipilekhika::CustomOptions>> {
    if option_keys.is_null() {
        return Ok(None);
    }
    let len = env.get_array_length(option_keys)?;
    if len == 0 {
        return Ok(None);
    }
    let mut values = vec![sys::JNI_FALSE; len as usize];
    env.get_boolean_array_region(option_values, 0, &mut values)?;
    let mut options = lipilekhika::CustomOptions::default();
    for (i, value) in values.into_iter().enumerate() {
        let key = JString::from(env.get_object_array_element(option_keys, i as jsize)?);
        let res = with_jstring(env, &key, |key_text| {
            options
                .try_set(key_text, value != sys::JNI_FALSE)
                .map_err(|_| {
                    Error::UnknownOption(format!("unknown transliteration option {key_text:?}"))
                })
        });
        env.delete_local_ref(key)?;
        res?;
    }
    Ok(Some(options))
}

fn script_from_id(id: jint, label: &str) -> Result<Script> {
    u8::try_from(id)
        .ok()
        .and_then(Script::from_id)
        .ok_or_else(|| Error::InvalidScript(format!("invalid {label} id {id}")))
}

/// `NativeLib.transliterate`: [text] from one script to another; `optionKeys` and
/// `optionValues` (both null for no options) are the custom options and their values.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_shubhattin_lipilekhika_core_NativeLib_transliterate<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    text: JString<'local>,
    from_script: JString<'local>,
    to_script: JString<'local>,
    option_keys: JObjectArray<'local>,
    option_values: JBooleanArray<'local>,
) -> jstring {
    run(&mut env, std::ptr::null_mut(), |env| {
        let options = read_options(env, &option_keys, &option_values)?;
        let from = parse_script(env, &from_script, "from_script")?;
        let to = parse_script(env, &to_script, "to_script")?;
        if ScriptListEnum::from(from) == ScriptListEnum::from(to) {
            // a same-script pair gives the text as it is
            return Ok(text.into_raw());
        }
        with_jstring(env, &text, |s| {
            new_string(
                env,
                &lipilekhika::transliterate(s, from, to, options.as_ref()),
            )
        })
    })
}

/// `NativeLib.transliterateByIdPlain`: fast path without options using canonical script IDs.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_shubhattin_lipilekhika_core_NativeLib_transliterateByIdPlain<
    'local,
>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    text: JString<'local>,
    from_id: jint,
    to_id: jint,
) -> jstring {
    run(&mut env, std::ptr::null_mut(), |env| {
        let from = script_from_id(from_id, "from_script")?;
        let to = script_from_id(to_id, "to_script")?;
        if ScriptListEnum::from(from) == ScriptListEnum::from(to) {
            return Ok(text.into_raw());
        }
        with_jstring(env, &text, |s| {
            new_string(env, &lipilekhika::transliterate(s, from, to, None))
        })
    })
}

/// `NativeLib.transliterateById`: fast path with custom options using canonical script IDs.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_shubhattin_lipilekhika_core_NativeLib_transliterateById<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    text: JString<'local>,
    from_id: jint,
    to_id: jint,
    option_keys: JObjectArray<'local>,
    option_values: JBooleanArray<'local>,
) -> jstring {
    run(&mut env, std::ptr::null_mut(), |env| {
        let options = read_options(env, &option_keys, &option_values)?;
        let from = script_from_id(from_id, "from_script")?;
        let to = script_from_id(to_id, "to_script")?;
        if ScriptListEnum::from(from) == ScriptListEnum::from(to) {
            return Ok(text.into_raw());
        }
        with_jstring(env, &text, |s| {
            new_string(
                env,
                &lipilekhika::transliterate(s, from, to, options.as_ref()),
            )
        })
    })
}

/// `NativeLib.getScriptIds`: `[scriptName, idString, ...]` for every canonical script.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_shubhattin_lipilekhika_core_NativeLib_getScriptIds<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
) -> jobjectArray {
    run(&mut env, std::ptr::null_mut(), |env| {
        let mut flat = Vec::new();
        for id in 1u8..=u8::MAX {
            if let Some(script) = Script::from_id(id) {
                flat.push(ScriptListEnum::from(script).as_ref().to_owned());
                flat.push(id.to_string());
            }
        }
        Ok(new_string_array(env, flat.iter())?.into_raw())
    })
}

/// `NativeLib.preloadScriptData`: loads the data of a script ahead of its first use.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_shubhattin_lipilekhika_core_NativeLib_preloadScriptData<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    script_name: JString<'local>,
) {
    run(&mut env, (), |env| {
        lipilekhika::preload_script_data(parse_script(env, &script_name, "script_name")?);
        Ok(())
    })
}

/// `NativeLib.getSchwaStatusForScript`: the schwa deletion property of a Brahmic script, `1`
/// (true), `0` (false), `-1` for the other scripts.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_shubhattin_lipilekhika_core_NativeLib_getSchwaStatusForScript<
    'local,
>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    script_name: JString<'local>,
) -> jint {
    run(&mut env, -1, |env| {
        let script = parse_script(env, &script_name, "script_name")?;
        Ok(match lipilekhika::get_schwa_status_for_script(script) {
            Some(status) => status as jint,
            None => -1,
        })
    })
}

/// `NativeLib.getAllOptions`: the transliteration option keys from one script to another.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_shubhattin_lipilekhika_core_NativeLib_getAllOptions<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    from_script: JString<'local>,
    to_script: JString<'local>,
) -> jobjectArray {
    run(&mut env, std::ptr::null_mut(), |env| {
        let from = parse_script(env, &from_script, "from_script")?;
        let to = parse_script(env, &to_script, "to_script")?;
        let options = lipilekhika::get_all_options(from, to);
        Ok(new_string_array(env, options.iter())?.into_raw())
    })
}

/// `NativeLib.getNormalizedScriptName`: the script name of a script, language or alias name.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_shubhattin_lipilekhika_core_NativeLib_getNormalizedScriptName<
    'local,
>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    script_name: JString<'local>,
) -> jstring {
    run(&mut env, std::ptr::null_mut(), |env| {
        let script = parse_script(env, &script_name, "script_name")?;
        new_string(env, ScriptListEnum::from(script).as_ref())
    })
}

/// `NativeLib.getScriptListData`: `[scripts, langs, langScriptMap, scriptAlternatesMap]`, the
/// maps as `[key, value, key, value, ...]` (in the order of the data).
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_shubhattin_lipilekhika_core_NativeLib_getScriptListData<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
) -> jobjectArray {
    run(&mut env, std::ptr::null_mut(), |env| {
        let data = lipilekhika::get_script_list_data();
        let flat = |map: &[(&String, &String)]| -> Vec<String> {
            map.iter()
                .flat_map(|(k, v)| [(*k).clone(), (*v).clone()])
                .collect()
        };
        let lang_script: Vec<_> = data.lang_script_map.iter().collect();
        let alternates: Vec<_> = data.script_alternates_map.iter().collect();
        let lists = vec![
            new_string_array(env, data.scripts.iter())?,
            new_string_array(env, data.langs.iter())?,
            new_string_array(env, flat(&lang_script).iter())?,
            new_string_array(env, flat(&alternates).iter())?,
        ];
        Ok(new_nested_array(env, "[Ljava/lang/String;", lists)?.into_raw())
    })
}
