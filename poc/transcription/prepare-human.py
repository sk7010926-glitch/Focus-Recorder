"""Download a small, attributed CC BY 4.0 human-speech test subset."""
import json
import subprocess
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "samples" / "human"
OUT.mkdir(parents=True, exist_ok=True)
SETS = {
    "tamil": ("deepdml/openslr65-tamil", "default", "train", "transcription"),
    "english": ("openslr/librispeech_asr", "clean", "test", "text"),
}


def fetch(url):
    with urllib.request.urlopen(url, timeout=45) as response:
        return response.read()


def rows_for(dataset, config, split):
    query = urllib.parse.urlencode({"dataset": dataset, "config": config, "split": split})
    return json.loads(fetch("https://datasets-server.huggingface.co/first-rows?" + query))["rows"]


def duration(path):
    output = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(path)], text=True)
    return float(output.strip())


def render(parts, output):
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as listing:
        for part in parts:
            listing.write("file '" + str(part).replace("'", "'\\''") + "'\n")
        list_path = Path(listing.name)
    try:
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(list_path), "-ar", "16000", "-ac", "1", str(output)], check=True)
    finally:
        list_path.unlink(missing_ok=True)


source = {}
for language, (dataset, config, split, field) in SETS.items():
    source[language] = []
    for row in rows_for(dataset, config, split)[:36]:
        item = row["row"]
        transcript = item.get(field, "").strip()
        audio = item.get("audio")
        if not transcript or not audio or isinstance(audio, str):
            continue
        url = audio[0]["src"] if isinstance(audio, list) else audio.get("src")
        raw = OUT / f"{language}-source-{row['row_idx']}.wav"
        if not raw.exists():
            raw.write_bytes(fetch(url) if url else bytes(audio["bytes"]))
        fmt = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name,sample_rate,channels", "-of", "default=nw=1:nk=1", str(raw)], text=True).splitlines()
        if fmt != ["pcm_s16le", "16000", "1"]:
            converted = raw.with_suffix(".pcm.wav")
            subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(raw), "-ar", "16000", "-ac", "1", str(converted)], check=True)
            converted.replace(raw)
        seconds = duration(raw)
        if 2 <= seconds <= 20:
            source[language].append({"path": raw, "transcript": transcript, "row": row["row_idx"], "seconds": seconds})
        if len(source[language]) >= 30:
            break

manifest = []
for language in ("english", "tamil", "mixed"):
    for clip in range(3):
        if language == "mixed":
            candidates = [v for pair in zip(source["english"][clip::3], source["tamil"][clip::3]) for v in pair]
        else:
            candidates = source[language][clip::3]
        chosen, total = [], 0.0
        for item in candidates:
            if total + item["seconds"] > (50 if language == "mixed" else 60):
                break
            chosen.append(item)
            total += item["seconds"]
            if total >= 30:
                break
        if not 30 <= total <= 60:
            raise RuntimeError(f"Insufficient {language} speech for 30–60 second clip {clip + 1}: {total:.1f}s")
        name = f"{language}-human-{clip + 1}.wav"
        output = OUT / name
        render([item["path"] for item in chosen], output)
        manifest.append({
            "language": "auto" if language == "mixed" else language,
            "url": "samples/human/" + name,
            "reference": " ".join(item["transcript"] for item in chosen),
            "synthetic": False,
            "composite": len(chosen) > 1,
            "naturalCodeSwitching": False if language == "mixed" else None,
            "durationSeconds": duration(output),
            "sources": [{"dataset": SETS["english" if item in source["english"] else "tamil"][0], "row": item["row"]} for item in chosen],
        })

(OUT / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
for items in source.values():
    for item in items:
        item["path"].unlink(missing_ok=True)
print("Prepared", len(manifest), "clips:", [(x["language"], round(x["durationSeconds"], 1)) for x in manifest])
