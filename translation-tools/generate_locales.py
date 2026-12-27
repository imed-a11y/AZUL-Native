#!/usr/bin/env python3
"""Generate the bundled English dictionary for extracted Arabic AZUL UI strings."""
import json
import re
import urllib.request
from pathlib import Path
import emoji
import argostranslate.package
import argostranslate.translate

ROOT = Path(__file__).resolve().parents[1]
INVENTORY = Path("/tmp/azul_translation_inventory.json")
if not INVENTORY.exists():
    import subprocess, sys
    subprocess.run([sys.executable, str(ROOT / "translation-tools/extract_ui_strings.py")], check=True)

items = json.loads(INVENTORY.read_text(encoding="utf-8"))
phrases = {}
for item in items:
    phrase = item.get("text", "").strip()
    if phrase and item.get("source_lang") == "ar":
        phrases.setdefault(phrase, None)
if not phrases:
    raise RuntimeError("No Arabic UI strings found; refusing to generate an empty English dictionary.")

index_url = "https://raw.githubusercontent.com/argosopentech/argospm-index/main/index.json"
request = urllib.request.Request(index_url, headers={"User-Agent": "AZUL-local-translation-builder/1.0"})
with urllib.request.urlopen(request, timeout=60) as response:
    index = json.load(response)
entry = next((x for x in index if x["from_code"] == "ar" and x["to_code"] == "en"), None)
if not entry:
    raise RuntimeError("Missing Argos model ar>en")
model = Path("/tmp/argos-ar-en.argosmodel")
if not model.exists():
    req = urllib.request.Request(entry["links"][0], headers={"User-Agent": "AZUL-local-translation-builder/1.0"})
    with urllib.request.urlopen(req, timeout=240) as response:
        model.write_bytes(response.read())
argostranslate.package.install_from_path(str(model))

data = {}
failed = []
for n, phrase in enumerate(phrases, 1):
    translated = argostranslate.translate.translate(phrase, "ar", "en").strip()
    if not translated:
        # Argos can return an empty result when emoji/symbols are mixed with Arabic.
        # Retry the readable text and retain the original emoji in the English value.
        readable = emoji.replace_emoji(phrase, replace=" ").strip()
        translated = argostranslate.translate.translate(readable, "ar", "en").strip() if readable else ""
        if translated:
            symbols = "".join(ch for ch in phrase if emoji.is_emoji(ch))
            translated = (symbols + " " + translated).strip()
    if not translated or re.search(r"[\\u0600-\\u06FF\\u0750-\\u077F\\u08A0-\\u08FF]", translated):
    if not translated or re.search(r"[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]", translated):
        continue
    data[phrase] = translated
    if n % 50 == 0:
        print(f"English: {n}/{len(phrases)}", flush=True)

if failed:
    raise RuntimeError(f"Could not produce English translations for {len(failed)} strings; examples: {failed[:20]!r}")
if len(data) != len(phrases):
    raise RuntimeError(f"Dictionary incomplete: {len(data)}/{len(phrases)}")

outdir = ROOT / "app/AZUL-Native-Starter/android/app/src/main/assets/translations"
outdir.mkdir(parents=True, exist_ok=True)
path = outdir / "en.json"
path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"English dictionary complete: {len(data)} Arabic source strings, {path.stat().st_size} bytes", flush=True)
