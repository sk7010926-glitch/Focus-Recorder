$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$server = Join-Path (Split-Path -Parent $root) 'ocr\server.mjs'
Write-Host 'Open http://127.0.0.1:8771/multimodal-notes/index.html in Chrome or Edge. Stop with Ctrl+C.'
node $server
