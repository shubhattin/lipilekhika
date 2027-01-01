# Lipi Parivartaka in Blood (experiment)

The Lipi Parivartaka window of [`desktop-client`](../../../desktop-client/src/ui/parivartaka) with Blood's UI library (`ui`, drawn on the GPU) and the engine of [`../core`](../core). Same layout, colours, fonts and icons as the GPUI one. Only this window: not the system-wide typing, the tray, the typing help, About or updates.

![Dark](docs/dark.png)

## Compared with the released GPUI app (1.1.2, Linux)

Same text and window size, Intel GPU, in MB. Lower is better.

| | Blood | Rust, GPUI |
|---|---:|---:|
| Program | **3.0** (+ 9.3 `libwgpu_native.so`, + 3.4 fonts) | 48.7 (all in one) |
| Memory, resident | **132** | 146 |
| Memory, only its own | **97** | 112 |
| Window shown after | 1.8-5 s | **0.3-0.5 s** |

The GPUI program also has the update check and the other windows, so its size is not only for the same things. The wait is inside `ui.Window.open` (1.6 s of it), our own part of the start takes 0.05 s. Without a screen all of it is done in 0.2 s.

## Limits of `ui` 0.0.29 on Linux

- A line is shaped as one script: in one that starts in another script the conjuncts are wrong.
- There is no font for a letter that the chosen font does not have, except one fixed fallback.
- The caret cannot be inside a syllable like `क्ष`, `TextBox` works around that.
- No file dialogs (`dialog.blood` asks the desktop portal with a shell script), no dropped files, no input method under Wayland, no screen reader.

## Running it

Needs Blood 0.0.29 and `wgpu-native` v29 (see the README of `ui`).

```sh
cd packages/blood
export BLOOD_CC=~/.local/wgpu-native/bin/wgpu-clang
blood build parivartaka.main -o out/parivartaka && out/parivartaka
blood test parivartaka
```

Its settings are in `~/.local/share/lipilekhika-blood`, apart from the ones of the GPUI app.
