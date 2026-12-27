#!/usr/bin/env python3
"""Generate the 16 AZUL language dictionaries used by the app runtime."""
import json
import urllib.request
from pathlib import Path
import argostranslate.package
import argostranslate.translate

ROOT = Path(__file__).resolve().parents[1]
INVENTORY = Path("/tmp/azul_translation_inventory.json")
if not INVENTORY.exists():
    import subprocess
    import sys
    subprocess.run([sys.executable, str(ROOT / "translation-tools/extract_ui_strings.py")], check=True)

items = json.loads(INVENTORY.read_text(encoding="utf-8"))
phrases = list(dict.fromkeys(item["text"] for item in items if item.get("text")))
if not phrases:
    raise RuntimeError("No Arabic UI strings were extracted; refusing to generate empty dictionaries.")

index_url = "https://raw.githubusercontent.com/argosopentech/argospm-index/main/index.json"
request = urllib.request.Request(index_url, headers={"User-Agent": "AZUL-translation-builder/1.0"})
with urllib.request.urlopen(request, timeout=60) as response:
    index = json.load(response)

targets = ["en", "en-GB", "fr", "de", "es", "tr", "ru", "ms", "id", "it", "nl", "ur", "fa", "hi", "bn"]
pairs = [("ar", "en")] + [("en", lang) for lang in targets if lang not in ("en", "en-GB")]
installed = set()

def install_pair(src, dst):
    pair = (src, dst)
    if pair in installed:
        return
    entry = next((item for item in index if item["from_code"] == src and item["to_code"] == dst), None)
    if not entry:
        raise RuntimeError(f"Missing Argos model {src}>{dst}")
    model = Path("/tmp") / f"argos-{src}-{dst}.argosmodel"
    if not model.exists():
        req = urllib.request.Request(entry["links"][0], headers={"User-Agent": "AZUL-translation-builder/1.0"})
        with urllib.request.urlopen(req, timeout=240) as response:
            model.write_bytes(response.read())
    argostranslate.package.install_from_path(str(model))
    installed.add(pair)
    print(f"Installed {src}>{dst}", flush=True)

for src, dst in pairs:
    install_pair(src, dst)

assets = ROOT / "app/AZUL-Native-Starter/android/app/src/main/assets"
outdir = assets / "translations"
outdir.mkdir(parents=True, exist_ok=True)

def translate_from_arabic(source, lang):
    english = argostranslate.translate.translate(source, "ar", "en")
    if lang in ("en", "en-GB"):
        return english
    return argostranslate.translate.translate(english, "en", lang)

# Arabic is the source language; an explicit empty dictionary means "show original Arabic".
(outdir / "ar.json").write_text("{}\n", encoding="utf-8")
for lang in targets:
    data = {}
    for number, phrase in enumerate(phrases, 1):
        try:
            data[phrase] = translate_from_arabic(phrase, lang)
        except Exception as exc:
            raise RuntimeError(f"{lang} failed for {phrase[:100]!r}: {exc}") from exc
        if number % 50 == 0:
            print(lang, number, "/", len(phrases), flush=True)
    (outdir / f"{lang}.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print("Wrote", lang, len(data), "entries", flush=True)

print(f"Complete: {len(phrases)} unique Arabic UI strings across 16 languages.")
