#!/usr/bin/env python3
"""Extract static Arabic and English UI text from AZUL HTML and JavaScript."""
from html.parser import HTMLParser
from pathlib import Path
import json
import re

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "app/AZUL-Native-Starter/android/app/src/main/assets"
OUTPUT = Path("/tmp/azul_translation_inventory.json")
ARABIC = re.compile(r"[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]")
LATIN = re.compile(r"[A-Za-z]")
SKIP_JS = ("=>", "function ", "document.", "window.", "http://", "https://", "$" + "{")
ATTRS = {"placeholder", "title", "aria-label", "alt", "value"}
items = []
seen = set()
# Reject implementation fragments accidentally found inside JavaScript strings
# (especially backend SQL). These are not user-facing translation strings.
CODE_FRAGMENT = re.compile(
    r"(?:CREATE\s+TABLE|ALTER\s+TABLE|INSERT\s+INTO|SELECT\s+.+\s+FROM\s+|"
    r"UPDATE\s+\w+\s+SET|DELETE\s+FROM|TIMESTAMPTZ|UUID\s+PRIMARY\s+KEY|"
    r"JSONB\s+NOT\s+NULL|REFERENCES\s+\w+\s*\(|ON\s+DELETE\s+CASCADE|"
    r"function\s*\(|document\.|window\.|localStorage\.|sessionStorage\.|"
    r"(?:^|[;{}])\s*(?:if|const|let|var|return|try|catch|else)\b|"
    r"\.replace\s*\(|Intl\.DisplayNames|"
    r"modal\\.classList\\.add\\(|title\\.textContent\\s*=|professionInput\\.dispatchEvent\\(|#ob-interests-chips|",
    r"(?:^|\s)(?:glass-dark-\S+|rounded-full|text-\[[^]]+\]|font-bold|border)\s)",
    re.I | re.S,
)

def add_text(value, source_file, allow_lowercase_single=False):
    value = re.sub(r"\s+", " ", value).strip()
    if not value or len(value) > 1000:
        return
    if CODE_FRAGMENT.search(value):
        return
    if len(value) > 160 and (value.count(";") >= 2 or ("{" in value and "}" in value)):
        return
    # Fragments of HTML attributes accidentally surfaced as text are code, not UI copy.
    if re.search(r"\b(class|style|data-[\w-]+|aria-[\w-]+)\s*=", value, re.I):
        return
    # Backend SQL query literals are implementation data, never UI copy.
    if re.match(r"^(SELECT|INSERT\s+INTO|UPDATE\s+|DELETE\s+FROM|WITH\s+|CREATE\s+|ALTER\s+)", value, re.I):
        return
    if any(token in value for token in SKIP_JS):
        return
    if value.startswith(("<", "{", "/*", "//")):
        return
    if ARABIC.search(value):
        source_lang = "ar"
    elif LATIN.search(value):
        source_lang = "en"
        # A lone lowercase token in JavaScript is usually an identifier or API value,
        # not interface copy. Visible HTML text and accessibility attributes are retained.
        if not allow_lowercase_single and not re.search(r"\s", value):
            if value.islower() or re.fullmatch(r"[a-z][A-Za-z0-9_$.-]*", value):
                return
    else:
        return
    key = (source_file, value)
    if key not in seen:
        seen.add(key)
        items.append({"source_file": source_file, "source_lang": source_lang, "text": value})

def decode_js_string(value):
    return (value.replace(r"\n", "\n").replace(r"\r", "\r")
                 .replace(r"\t", "\t").replace(r"\/", "/")
                 .replace(r"\'", "'").replace(r'\"', '"')
                 .replace(r"\\", "\\"))

class HTMLTextCollector(HTMLParser):
    def __init__(self, source_file):
        super().__init__(convert_charrefs=True)
        self.source_file = source_file
        self.stack = []

    def handle_starttag(self, tag, attrs):
        self.stack.append(tag)
        for name, value in attrs:
            if value is None:
                continue
            if name in ATTRS:
                add_text(value, self.source_file, allow_lowercase_single=True)
            elif name.startswith("on"):
                scan_js(value, self.source_file)

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index] == tag:
                del self.stack[index:]
                break

    def handle_data(self, data):
        tag = self.stack[-1] if self.stack else ""
        if tag in {"script", "style", "textarea"}:
            if tag == "script":
                scan_js(data, self.source_file)
            return
        add_text(data, self.source_file, allow_lowercase_single=True)

def collect_html_fragment(fragment, source_file):
    parser = HTMLTextCollector(source_file)
    try:
        parser.feed(fragment)
        parser.close()
    except Exception:
        pass

def scan_js(source, source_file):
    # Personal names are handled by the dedicated name-display logic, never by UI translation.
    source = re.sub(
        r"const\s+AZUL_NAME_OVERRIDES\s*=\s*\{.*?\};",
        "",
        source,
        flags=re.S,
    )
    i = 0
    length = len(source)
    backtick = chr(96)
    while i < length:
        if source.startswith("//", i):
            end = source.find("\n", i + 2)
            i = length if end < 0 else end + 1
            continue
        if source.startswith("/*", i):
            end = source.find("*/", i + 2)
            i = length if end < 0 else end + 2
            continue
        quote = source[i]
        if quote not in ("'", '"', backtick):
            i += 1
            continue
        i += 1
        start = i
        escaped = False
        while i < length:
            char = source[i]
            if escaped:
                escaped = False
                i += 1
                continue
            if char == "\\":
                escaped = True
                i += 1
                continue
            if char == quote:
                break
            i += 1
        if i >= length:
            break
        raw = source[start:i]
        i += 1
        if quote == backtick and ("$" + "{") in raw:
            # Keep stable literal UI fragments around interpolated values.
            raw = re.sub(r"\$\{.*?\}", " ", raw, flags=re.S)
        value = decode_js_string(raw).strip()
        # Kotlin string templates may contain runtime user data; remove only the interpolation token,
        # keeping any surrounding fixed UI wording available for translation.
        value = re.sub(r"\\$\\{.*?\\}|\\$[A-Za-z_][A-Za-z0-9_]*", " ", value).strip()
        if "<" in value and ">" in value and (ARABIC.search(value) or LATIN.search(value)):
            collect_html_fragment(value, source_file)
        else:
            add_text(value, source_file, allow_lowercase_single=False)

def process_file(relative_path):
    path = ROOT / relative_path
    source = path.read_text(encoding="utf-8", errors="replace")
    source_name = relative_path.split("/")[-1]
    if relative_path.endswith(".html"):
        parser = HTMLTextCollector(source_name)
        parser.feed(source)
        parser.close()
    elif relative_path.endswith(".kt"):
        # Include visible native Android call/notification labels in the same dictionaries.
        for match in re.finditer(r'"((?:\\.|[^"\\])*)"', source):
            add_text(decode_js_string(match.group(1)), source_name, allow_lowercase_single=False)
    elif relative_path.endswith(".xml"):
        # Android string resources and visible XML labels.
        parser = HTMLTextCollector(source_name)
        parser.feed(source)
        parser.close()
    elif relative_path.endswith(".css"):
        # Extract only user-visible CSS generated text, not selectors or style values.
        for match in re.finditer(r"content\s*:\s*(['\"])(.*?)\1", source, flags=re.S):
            add_text(match.group(2), source_name, allow_lowercase_single=True)
    else:
        scan_js(source, source_name)

# Discover all shipped UI sources so static strings in profile, feed, comments,
# polls, onboarding and other screens are not silently omitted.
source_files = set()
for suffix in ("*.html", "*.js", "*.css", "*.kt"):
    source_files.update(ASSETS.rglob(suffix))
backend_src = ROOT / "app/backend/src"
if backend_src.exists():
    source_files.update(backend_src.rglob("*.js"))

for path in sorted(source_files):
    relative = path.relative_to(ROOT).as_posix()
    # auth.html owns its independent English/Arabic copy and is translated
    # locally; do not feed its standalone strings into the four global app locales.
    if path.name == "auth.html" and "AZUL-Native-Starter/android/app/src/main/assets" in relative:
        continue
    process_file(relative)

OUTPUT.write_text(json.dumps(items, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
unique = len({item["text"] for item in items})
arabic = sum(1 for item in items if item["source_lang"] == "ar")
english = sum(1 for item in items if item["source_lang"] == "en")
print(f"Extracted {len(items)} source occurrences ({unique} unique strings; {arabic} Arabic, {english} English): {OUTPUT}")
