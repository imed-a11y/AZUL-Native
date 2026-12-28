#!/usr/bin/env python3
"""Build the four bundled AZUL locale dictionaries from extracted UI strings."""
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

# Remove legacy implementation fragments that were accidentally extracted from
# backend JavaScript. Keeping these entries would pollute every rebuilt dictionary.
CODE_FRAGMENT = re.compile(
    r"(?:CREATE\s+TABLE|ALTER\s+TABLE|INSERT\s+INTO|SELECT\s+.+\s+FROM\s+|"
    r"UPDATE\s+\w+\s+SET|DELETE\s+FROM|TIMESTAMPTZ|UUID\s+PRIMARY\s+KEY|"
    r"JSONB\s+NOT\s+NULL|REFERENCES\s+\w+\s*\(|ON\s+DELETE\s+CASCADE|"
    r"function\s*\(|document\.|window\.|localStorage\.|sessionStorage\.|"
    r"Profiles\s+may\s+store\s+a\s+localized\s+Arabic\s+country\s+name|"
    r"arabicCountryCodes\s*=|professionInput\.value|obLanguage\(\)|"
    r"obTranslateValue\(|dispatchEvent\(new\s+Event\)|modal\.classList\.add|title\.textContent\s*=|professionInput\.dispatchEvent|ob-interests-chips)",
    re.I | re.S,
)

def is_code_fragment(value):
    return bool(CODE_FRAGMENT.search(value)) or "|| item.ar ===" in value or (
        len(value) > 160 and (value.count(";") >= 2 or ("{" in value and "}" in value))
    )

# Filter extracted source fragments before machine translation. This must run
# on the inventory phrases themselves, not only on previously saved dictionary keys.
phrases = [(phrase, source) for phrase, source in phrases if not is_code_fragment(phrase)]
if not phrases:
    raise RuntimeError("No valid Arabic/English UI strings remain after code filtering.")

# Load committed locale dictionaries first. Existing values are retained;
# only phrases absent from a locale are sent through machine translation.
OUT.mkdir(parents=True, exist_ok=True)
dictionaries = {}
required_keys = {phrase for phrase, _source in phrases}
for lang in LANGUAGES:
    path = OUT / f"{lang}.json"
    if path.exists():
        loaded = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(loaded, dict):
            raise RuntimeError(f"Existing locale is not a JSON object: {path}")
        # Keep only the exact extracted UI key set so all four locale files
        # have identical coverage and stale legacy keys cannot accumulate.
        dictionaries[lang] = {
            k: v for k, v in loaded.items()
            if isinstance(k, str) and k in required_keys
            and isinstance(v, str) and not is_code_fragment(k)
        }
    else:
        dictionaries[lang] = {}

# Reuse the human-reviewed bilingual strings embedded in the five-step
# onboarding UI. This avoids depending on the flaky Argos en>ar model for
# these exact labels, hints, options and validation messages.
ONBOARDING_JS = ASSETS / "onboarding.js"
ONBOARDING_AR = {}
if ONBOARDING_JS.exists():
    source_js = ONBOARDING_JS.read_text(encoding="utf-8")
    block_match = re.search(r"const\s+OB_EN\s*=\s*\{(.*?)\n\s*\};", source_js, re.S)
    if block_match:
        # OB_EN uses double-quoted keys and values; accept both quote styles.
        pair_pattern = re.compile(r"""(["'])(.*?)\1\s*:\s*(["'])(.*?)\3""")
        for _key_quote, arabic_text, _value_quote, english_text in pair_pattern.findall(block_match.group(1)):
            ONBOARDING_AR[english_text] = arabic_text

required = set()
if any(source == "ar" and phrase not in dictionaries["en"] for phrase, source in phrases):
    required.add(("ar", "en"))
if any(source == "en" and phrase not in dictionaries["ar"] and phrase not in ONBOARDING_AR for phrase, source in phrases):
    required.add(("en", "ar"))
for lang in LANGUAGES:
    if lang not in ("ar", "en") and any(phrase not in dictionaries[lang] for phrase, _ in phrases):
        required.add(("en", lang))

# Reuse installed models and cached model packages between runs.
if required:
    index_url = "https://raw.githubusercontent.com/argosopentech/argospm-index/main/index.json"
    req = urllib.request.Request(index_url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=90) as response:
        index = json.load(response)
    models = {(x["from_code"], x["to_code"]): x for x in index}
    unavailable = [pair for pair in required if pair not in models]
    if unavailable:
        raise RuntimeError(f"Argos model index missing required language pairs: {unavailable}")
    cache_dir = Path(".cache/argos-models")
    cache_dir.mkdir(parents=True, exist_ok=True)
    for pair in sorted(required):
        try:
            argostranslate.translate.get_translation_from_codes(pair[0], pair[1])
            print(f"Reusing installed model {pair[0]}>{pair[1]}", flush=True)
            continue
        except Exception:
            pass
        model_path = cache_dir / f"argos-{pair[0]}-{pair[1]}.argosmodel"
        if not model_path.exists():
            model_req = urllib.request.Request(models[pair]["links"][0], headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(model_req, timeout=600) as response:
                model_path.write_bytes(response.read())
        print(f"Installing cached model {pair[0]}>{pair[1]}", flush=True)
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

# Reuse existing English values as the pivot; translate only new Arabic phrases.
english_pivot = {}
MANUAL_ENGLISH = {
    "منشور جديد في جماعة 💜": "New post in the community 💜",
    "باضابطہ منگنی سے پہلے سنجیدگی سے ایک دوسرے کو جاننے کا بہترین دورانیہ کیا ہے؟ 💍 اپنی رائے دیں!": "What is the best length of time to get to know each other seriously before a formal engagement? 💍 Share your opinion!",
}

# Human-reviewed terminology for the advanced-search modal. Argos can confuse
# Arabic "الفلاتر" with the Flutter framework and "كم" with "how much".
MANUAL_TRANSLATIONS = {
    "ar": {
        "OPTION": "خيار",
        "British English": "الإنجليزية البريطانية",
        "Bengali": "البنغالية",
        "Azul में आपका स्वागत है": "مرحبًا بك في أزول",
        "No matching cities found in this country.": "لم يتم العثور على مدن مطابقة في هذه الدولة.",
        "No cities are currently listed for this country.": "لا توجد مدن مدرجة حاليًا لهذه الدولة.",
        "Could not load cities. Check your connection and try again.": "تعذر تحميل المدن. تحقق من اتصالك وحاول مرة أخرى.",
        "Search countries in English": "ابحث عن الدول باللغة الإنجليزية",
        "Search religions": "ابحث عن الأديان",
        "Search marital statuses": "ابحث عن الحالات الاجتماعية",
        "Search education levels": "ابحث عن المستويات التعليمية",
        "Search occupations": "ابحث عن المهن",
        "Search options": "ابحث في الخيارات",
        "Search for or enter your occupation": "ابحث عن مهنتك أو أدخلها",
        "Use “ ”": "استخدم علامتي الاقتباس “ ”",
    },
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
        "مسيحي": "Christian",
        "مسيحية": "Christian",
        "المسيحية": "Christianity",
        "مطلق / مطلقة مع أطفال": "Divorced with children",
        "مطلق / مطلقة بدون أطفال": "Divorced without children",
        "مهندس برمجيات أول • الجزائر العاصمة 🇩🇿": "Senior software engineer • Algiers 🇩🇿",
        "الكل": "All",
        "حفظ ومتابعة": "Save & Continue",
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
        "مسيحي": "Kristian",
        "مسيحية": "Kristian",
        "المسيحية": "Agama Kristian",
        "مطلق / مطلقة مع أطفال": "Bercerai dan mempunyai anak",
        "مطلق / مطلقة بدون أطفال": "Bercerai tanpa anak",
        "مهندس برمجيات أول • الجزائر العاصمة 🇩🇿": "Jurutera perisian kanan • Algiers 🇩🇿",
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
        "مسيحي": "Kristen",
        "مسيحية": "Kristen",
        "المسيحية": "Agama Kristen",
        "مطلق / مطلقة مع أطفال": "Bercerai dan memiliki anak",
        "مطلق / مطلقة بدون أطفال": "Bercerai tanpa anak",
        "مهندس برمجيات أول • الجزائر العاصمة 🇩🇿": "Insinyur perangkat lunak senior • Aljir 🇩🇿",
        "الكل": "Semua",
    },
}

summary = {}
for lang in LANGUAGES:
    dictionary = dictionaries[lang]
    failed = []
    for phrase, source_lang in phrases:
        override = MANUAL_TRANSLATIONS.get(lang, {}).get(phrase)
        if phrase in dictionary and override is None:
            continue
        if lang == "en":
            if override is not None:
                value = override
            elif source_lang == "en":
                value = phrase
            else:
                value = translate(phrase, "ar", "en")
        elif lang == "ar":
            value = phrase if source_lang == "ar" else (
                ONBOARDING_AR.get(phrase) or translate(phrase, "en", "ar")
            )
        else:
            english_value = MANUAL_ENGLISH.get(phrase) or dictionaries["en"].get(phrase)
            if not english_value:
                english_value = phrase if source_lang == "en" else translate(phrase, "ar", "en")
                if english_value:
                    dictionaries["en"][phrase] = english_value
            value = translate(english_value, "en", lang) if english_value else ""
        if override is not None:
            value = override
        if not value or (lang != "ar" and ARABIC.search(value)):
            failed.append(phrase)
            continue
        dictionary[phrase] = value
    if failed:
        raise RuntimeError(f"{lang}: {len(failed)} untranslated strings; examples: {failed[:12]!r}")
    path = OUT / f"{lang}.json"
    path.write_text(json.dumps(dictionary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary[lang] = {"entries": len(dictionary), "bytes": path.stat().st_size}
    print(f"Built {lang}: {len(dictionary)} entries; retained existing translations", flush=True)

print("ALL_LOCALES_COMPLETE " + json.dumps(summary, ensure_ascii=False), flush=True)
