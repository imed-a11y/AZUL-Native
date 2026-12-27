#!/usr/bin/env python3
"""Build all 16 bundled AZUL locale dictionaries from extracted UI strings."""
import json
import re
import urllib.request
from pathlib import Path
import emoji
import argostranslate.package
import argostranslate.translate

ROOT = Path(__file__).resolve().parents[1]
INVENTORY = Path("/tmp/azul_translation_inventory.json")
ASSETS = ROOT / "app/AZUL-Native-Starter/android/app/src/main/assets"
OUT = ASSETS / "translations"
LANGUAGES = ["ar", "en", "en-GB", "fr", "de", "es", "tr", "ru", "ms", "id", "it", "nl", "ur", "fa", "hi", "bn"]
ARABIC = re.compile(r"[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]")
USER_AGENT = "AZUL-offline-locale-builder/2.0"

if not INVENTORY.exists():
    import subprocess, sys
    subprocess.run([sys.executable, str(ROOT / "translation-tools/extract_ui_strings.py")], check=True)

items = json.loads(INVENTORY.read_text(encoding="utf-8"))
phrases = []
seen = set()
for item in items:
    phrase = item.get("text", "").strip()
    if phrase and item.get("source_lang") in ("ar", "en") and phrase not in seen:
        seen.add(phrase)
        phrases.append((phrase, item["source_lang"]))
if not phrases:
    raise RuntimeError("No Arabic/English UI strings found; refusing to generate empty dictionaries.")

index_url = "https://raw.githubusercontent.com/argosopentech/argospm-index/main/index.json"
req = urllib.request.Request(index_url, headers={"User-Agent": USER_AGENT})
with urllib.request.urlopen(req, timeout=90) as response:
    index = json.load(response)
models = {(x["from_code"], x["to_code"]): x for x in index}
required = [("ar", "en"), ("en", "ar")] + [("en", code) for code in ("fr", "de", "es", "tr", "ru", "ms", "id", "it", "nl", "ur", "fa", "hi", "bn")]
missing = [pair for pair in required if pair not in models]
if missing:
    raise RuntimeError(f"Argos model index missing required language pairs: {missing}")

# Install each trusted Argos package once. Model files are build-time only;
# the generated JSON dictionaries are bundled into the app for offline runtime.
for pair in required:
    meta = models[pair]
    model_path = Path("/tmp") / f"argos-{pair[0]}-{pair[1]}.argosmodel"
    if not model_path.exists():
        model_req = urllib.request.Request(meta["links"][0], headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(model_req, timeout=600) as response:
            model_path.write_bytes(response.read())
    print(f"Installing model {pair[0]}>{pair[1]}", flush=True)
    argostranslate.package.install_from_path(str(model_path))

def translate(text, source, target):
    text = text.strip()
    if not text:
        return ""
    attempts = [text]
    # Remove emoji and markup/punctuation that can confuse Argos sentence splitting.
    no_emoji = emoji.replace_emoji(text, replace=" ").strip()
    if no_emoji and no_emoji not in attempts:
        attempts.append(no_emoji)
    plain = re.sub(r"<[^>]*>", " ", no_emoji)
    plain = re.sub(r"^[^\\w\\u0600-\\u06FF]+|[^\\w\\u0600-\\u06FF]+$", "", plain, flags=re.UNICODE).strip()
    plain = re.sub(r"\\s+", " ", plain)
    if plain and plain not in attempts:
        attempts.append(plain)
    for candidate in attempts:
        try:
            result = argostranslate.translate.translate(candidate, source, target).strip()
        except Exception as exc:
            print(f"Argos {source}>{target} failed for candidate ({type(exc).__name__})", flush=True)
            result = ""
        if result:
            if candidate != text:
                symbols = "".join(ch for ch in text if emoji.is_emoji(ch))
                if symbols:
                    result = (symbols + " " + result).strip()
            return result
    return ""

# Convert every source phrase into a common English pivot once.
english_pivot = {}
for n, (phrase, source_lang) in enumerate(phrases, 1):
    if source_lang == "en":
        english_pivot[phrase] = phrase
    else:
        english_pivot[phrase] = translate(phrase, "ar", "en")
    if not english_pivot[phrase] and source_lang == "ar":
        raise RuntimeError(f"Arabic-to-English pivot failed after cleaning punctuation/markup: {phrase!r}")
    if n % 100 == 0:
        print(f"Prepared English pivot {n}/{len(phrases)}", flush=True)

OUT.mkdir(parents=True, exist_ok=True)
summary = {}
for lang in LANGUAGES:
    if lang == "en-GB":
        # British English uses the same offline English source dictionary;
        # the UI code remains distinct so the user can select it independently.
        source = OUT / "en.json"
        if not source.is_file():
            raise RuntimeError("English dictionary must be generated before en-GB.")
        dictionary = json.loads(source.read_text(encoding="utf-8"))
        path = OUT / "en-GB.json"
        path.write_text(json.dumps(dictionary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        summary[lang] = {"entries": len(dictionary), "bytes": path.stat().st_size}
        print(f"Built {lang}: {len(dictionary)} entries, {path.stat().st_size} bytes", flush=True)
        continue
    actual = lang
    dictionary = {}
    failed = []
    for n, (phrase, source_lang) in enumerate(phrases, 1):
        if actual == "en":
            value = english_pivot[phrase]
        elif actual == "ar":
            value = phrase if source_lang == "ar" else translate(phrase, "en", "ar")
        else:
            pivot = english_pivot[phrase]
            value = translate(pivot, "en", actual) if pivot else ""
        if not value or (actual not in ("ar", "ur", "fa") and ARABIC.search(value)):
            failed.append(phrase)
            continue
        dictionary[phrase] = value
        if n % 250 == 0:
            print(f"{lang}: {n}/{len(phrases)}", flush=True)
    if failed:
        raise RuntimeError(f"{lang}: {len(failed)} untranslated strings; examples: {failed[:12]!r}")
    path = OUT / f"{lang}.json"
    path.write_text(json.dumps(dictionary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary[lang] = {"entries": len(dictionary), "bytes": path.stat().st_size}
    print(f"Built {lang}: {len(dictionary)} entries, {path.stat().st_size} bytes", flush=True)

print("ALL_LOCALES_COMPLETE " + json.dumps(summary, ensure_ascii=False), flush=True)
