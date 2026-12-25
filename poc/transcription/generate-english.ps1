$ErrorActionPreference = 'Stop'
$out = Join-Path $PSScriptRoot 'samples'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$sentences = @(
  'Today I am testing local transcription in FocusRecorder. The meeting begins at nine thirty and finishes at ten fifteen. I will review the project plan, the budget, and the next release. Please note that the final decision is due on Friday. This recording should stay on my computer.',
  'The project meeting starts at nine. We will review the plan and send notes on Friday. The recorder is running locally in my browser. I will check the transcript and its timestamps after the meeting.',
  'Please open the project file and review the latest changes. The team will discuss the release schedule tomorrow morning. After that, I will write a short report and share the final decision.'
)
$manifest = @()
for ($i = 0; $i -lt 3; $i++) {
  $name = 'english-' + ($i + 1)
  $text = (($sentences[$i] + ' ') * 3).Trim()
  $text | Set-Content -LiteralPath (Join-Path $out ($name + '.txt')) -Encoding ascii
  Push-Location $out
  try { & ffmpeg -hide_banner -loglevel error -y -f lavfi -i "flite=textfile=$name.txt:voice=slt" -ar 16000 -ac 1 ($name + '.wav'); if ($LASTEXITCODE -ne 0) { throw 'ffmpeg flite failed' } }
  finally { Pop-Location }
  $manifest += [pscustomobject]@{ language='english'; url=('samples/' + $name + '.wav'); reference=$text; voice='ffmpeg flite slt'; synthetic=$true }
}
$manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $out 'manifest.json') -Encoding utf8
Write-Host 'Generated three local English synthetic clips and manifest.'
