$ErrorActionPreference = 'Stop'
$liveDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$pocRoot = Split-Path -Parent $liveDir
Write-Host 'Open http://localhost:8769/live-transcription/index.html in Chrome or Edge. Stop with Ctrl+C.'
python -c "
import http.server, functools
class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        self.send_header('Cross-Origin-Resource-Policy', 'cross-origin')
        super().end_headers()
http.server.ThreadingHTTPServer(('127.0.0.1', 8769), functools.partial(H, directory=r'$pocRoot')).serve_forever()
"