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
LANGUAGES = ["ar", "en", "ms", "id"]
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
required = [("ar", "en"), ("en", "ar"), ("en", "ms"), ("en", "id")]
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

    # Last-resort word-level translation for short UI labels that the sentence
    # model rejects. Preserve spaces, punctuation and emoji, and fail closed.
    pieces = re.findall(r"\s+|[\w\u0600-\u06FF]+|[^\w\s]", text, flags=re.UNICODE)
    translated = []
    for piece in pieces:
        if piece.isspace() or not re.search(r"[A-Za-z\u0600-\u06FF]", piece):
            translated.append(piece)
            continue
        try:
            word = argostranslate.translate.translate(piece, source, target).strip()
        except Exception:
            word = ""
        if not word or (target != "ar" and ARABIC.search(word)):
            return ""
        translated.append(word)
    return "".join(translated).strip()

# Convert every source phrase into a common English pivot once.
english_pivot = {}
# Exact human-reviewed pivots for fixed seed copy that is not Arabic
# (for example an Urdu poll seed) and a short notification the model rejects.
MANUAL_ENGLISH = {
    "منشور جديد في جماعة 💜": "New post in the community 💜",
    "باضابطہ منگنی سے پہلے سنجیدگی سے ایک دوسرے کو جاننے کا بہترین دورانیہ کیا ہے؟ 💍 اپنی رائے دیں!": "What is the best length of time to get to know each other seriously before a formal engagement? 💍 Share your opinion!",
}
for n, (phrase, source_lang) in enumerate(phrases, 1):
    if phrase in MANUAL_ENGLISH:
        english_pivot[phrase] = MANUAL_ENGLISH[phrase]
    elif source_lang == "en":
        english_pivot[phrase] = phrase
    else:
        english_pivot[phrase] = translate(phrase, "ar", "en")
    if not english_pivot[phrase] and source_lang == "ar":
        raise RuntimeError(f"Arabic-to-English pivot failed after cleaning punctuation/markup: {phrase!r}")
    if n % 100 == 0:
        print(f"Prepared English pivot {n}/{len(phrases)}", flush=True)

# Human-reviewed terminology for the advanced-search modal. Argos can confuse
# Arabic "الفلاتر" with the Flutter framework and "كم" with "how much".
MANUAL_TRANSLATIONS = {
    "en": {
        "مسح": "Clear",
        "مسح الفلاتر": "Clear filters",
        "تم مسح جميع الفلاتر ✨": "All filters have been cleared ✨",
        "تم تطبيق الفلاتر ( ملف متطابق) 🎯": "Filters applied (1 matching profile) 🎯",
        "حتى كم": "Up to how many",
        "فلاتر البحث المتقدمة 🎯": "Advanced search filters 🎯",
        "فلاتر البحث المتقدمة": "Advanced search filters",
        "فلاتر البحث": "Search filters",
        "مسافة البحث عن الشريك": "Partner search distance",
        "أدخل المسافة بالكيلومتر": "Enter distance in kilometres",
        "كم": "km",
        "فعّل موقعك لعرض المسافة الحقيقية": "Enable your location to show the actual distance",
        "تفعيل موقعي 📍": "Enable my location 📍",
        "الحسابات الموثّقة بالهوية فقط ☑": "Identity-verified accounts only ☑",
        "تطبيق الفلاتر": "Apply filters",
        "العمر المفضل": "Preferred age range",
        "أقل عمر": "Minimum age",
        "أعلى عمر": "Maximum age",
        "محافظة": "Governorate",
        "ملتزمة": "Committed",
        "الكل": "All",
    },
    "ms": {
        "مسح": "Kosongkan",
        "مسح الفلاتر": "Kosongkan penapis",
        "تم مسح جميع الفلاتر ✨": "Semua penapis telah dikosongkan ✨",
        "تم تطبيق الفلاتر ( ملف متطابق) 🎯": "Penapis digunakan (1 profil sepadan) 🎯",
        "حتى كم": "Sehingga berapa",
        "فلاتر البحث المتقدمة 🎯": "Penapis carian lanjutan 🎯",
        "فلاتر البحث المتقدمة": "Penapis carian lanjutan",
        "فلاتر البحث": "Penapis carian",
        "مسافة البحث عن الشريك": "Jarak carian pasangan",
        "أدخل المسافة بالكيلومتر": "Masukkan jarak dalam kilometer",
        "كم": "km",
        "فعّل موقعك لعرض المسافة الحقيقية": "Aktifkan lokasi anda untuk memaparkan jarak sebenar",
        "تفعيل موقعي 📍": "Aktifkan lokasi saya 📍",
        "الحسابات الموثّقة بالهوية فقط ☑": "Akaun yang disahkan identitinya sahaja ☑",
        "تطبيق الفلاتر": "Gunakan penapis",
        "العمر المفضل": "Julat umur pilihan",
        "أقل عمر": "Umur minimum",
        "أعلى عمر": "Umur maksimum",
        "محافظة": "Negeri",
        "ملتزمة": "Komited",
        "الكل": "Semua",
    },
    "id": {
        "مسح": "Hapus",
        "مسح الفلاتر": "Hapus filter",
        "تم مسح جميع الفلاتر ✨": "Semua filter telah dihapus ✨",
        "تم تطبيق الفلاتر ( ملف متطابق) 🎯": "Filter diterapkan (1 profil cocok) 🎯",
        "حتى كم": "Hingga berapa",
        "فلاتر البحث المتقدمة 🎯": "Filter pencarian lanjutan 🎯",
        "فلاتر البحث المتقدمة": "Filter pencarian lanjutan",
        "فلاتر البحث": "Filter pencarian",
        "مسافة البحث عن الشريك": "Jarak pencarian pasangan",
        "أدخل المسافة بالكيلومتر": "Masukkan jarak dalam kilometer",
        "كم": "km",
        "فعّل موقعك لعرض المسافة الحقيقية": "Aktifkan lokasi Anda untuk menampilkan jarak sebenarnya",
        "تفعيل موقعي 📍": "Aktifkan lokasi saya 📍",
        "الحسابات الموثّقة بالهوية فقط ☑": "Hanya akun yang terverifikasi identitas ☑",
        "تطبيق الفلاتر": "Terapkan filter",
        "العمر المفضل": "Rentang usia pilihan",
        "أقل عمر": "Usia minimum",
        "أعلى عمر": "Usia maksimum",
        "محافظة": "Provinsi",
        "ملتزمة": "Berkomitmen",
        "الكل": "Semua",
    },
}

OUT.mkdir(parents=True, exist_ok=True)
summary = {}
for lang in LANGUAGES:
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
        if not value or (actual != "ar" and ARABIC.search(value)):
            failed.append(phrase)
            continue
        value = MANUAL_TRANSLATIONS.get(actual, {}).get(phrase, value)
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
