$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Write-Host 'Open http://127.0.0.1:8771/ocr/index.html in Chrome or Edge. Stop with Ctrl+C.'
node "$root\server.mjs"
