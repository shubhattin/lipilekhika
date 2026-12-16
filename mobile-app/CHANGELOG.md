# Changelog

## Unreleased

- **Download the typing help as a chart**: the letters of a script with their keys (or side by side with the compared script), as an image or a PDF, with a preview. By default the letters a learner needs, on one A4 page; _More options_ has black & white, Letter paper and the other sections. The PDF keeps its text as text.
- The Compare tab of the typing help shows the other spellings of the compared script under each letter (_Alternates_ toggle), mostly useful for ITRANS: `R^i` for `RRi`, `aa` for `A`, `chh` for `Ch`, `x` for `kSh`, and a few for IAST and Romanized (`r̥` for `ṛ`).

## mobile-app@v0.3.0+11

- **A native app** (Kotlin, Jetpack Compose) replaces the Flutter app. It installs as an update and keeps your scripts, preset and theme.
- New look, the same as the web app: denser layout, smaller corners, the Geist font, and the script fonts built in (they work offline).
- **Select text in any app → "Lipi Lekhika"** converts it in a small sheet: Replace or Copy.
- **Share → Lipi Lekhika** opens the shared text in the app.
- **Quick Settings tile** "Convert clipboard".
- Searchable script picker, with Modern / Latin / Ancient sections and aliases (`hi`, `tam`, `hk`, ...).
- Open and save `.txt` files, Undo / Redo, Clear with "Undo clear", and the text kept between launches (turn off _Remember text_ in the text box's ⋮ menu to not keep it).
- Quick toggles for the inherent vowel (`k → क`) and native numerals (`1 → १`) in the text box, and live examples in the typing options. Both options are now remembered.
- The preset is always visible above the options.
- New _Standard Schemes_ group with IAST, ITRANS, Harvard-Kyoto and SLP1

## mobile-app@v0.2.7+10

- Performance Improvement

## mobile-app@v0.2.5+8

- Performance Improvement (in rust-lib)

## mobile-app@v0.2.4+7

- Add **Major Performance Improvements** for `transliterate`

## mobile-app@v0.2.3+6

- Added normal capital letters for Romanized to allow capital letter typing

## mobile-app@v0.2.2+5

- Use update `lipilekhika` core package
  - Added support for more Capitalized romanized letters

## mobile-app@v0.2.1+4

- Disabled autocomplete, autocapitalize and spell check on typing textarea

## mobile-app@v0.2.0+3

- Add preset feature
