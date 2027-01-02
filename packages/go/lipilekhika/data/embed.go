package data

import _ "embed"

// ScriptData is the script data, written by `bun run make-script-data`. (It is read by
// internal/scriptdata/decode.go.)
//
//go:embed script_data.txt
var ScriptData string
