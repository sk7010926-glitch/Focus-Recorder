$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Write-Host 'Open http://localhost:8765 in Chrome or Edge. Stop with Ctrl+C.'
python -m http.server 8765 --bind 127.0.0.1 --directory $root
