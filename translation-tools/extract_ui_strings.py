#!/usr/bin/env python3
"""Extract static Arabic UI text from AZUL HTML, attributes, and JavaScript."""
from html.parser import HTMLParser
from pathlib import Path
import json
import re

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "app/AZUL-Native-Starter/android/app/src/main/assets"
OUTPUT = Path("/tmp/azul_translation_inventory.json")
ARABIC = re.compile(r"[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]")
SKIP_JS = ("=>", "function ", "document.", "window.", "http://", "https://", "$" + "{")
ATTRS = {"placeholder", "title", "aria-label", "alt", "value"}
items = []
seen = set()

def add_text(value, source_file):
    value = re.sub(r"\s+", " ", value).strip()
    if not value or len(value) > 1000 or not ARABIC.search(value):
        return
    if any(token in value for token in SKIP_JS):
        return
    if value.startswith(("<", "{", "/*", "//")):
        return
    key = (source_file, value)
    if key not in seen:
        seen.add(key)
        items.append({"source_file": source_file, "text": value})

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
                add_text(value, self.source_file)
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
        add_text(data, self.source_file)

def collect_html_fragment(fragment, source_file):
    parser = HTMLTextCollector(source_file)
    try:
        parser.feed(fragment)
        parser.close()
    except Exception:
        pass

def scan_js(source, source_file):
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
            continue
        value = decode_js_string(raw).strip()
        if "<" in value and ">" in value and ARABIC.search(value):
            collect_html_fragment(value, source_file)
        else:
            add_text(value, source_file)

def process_file(filename):
    path = ASSETS / filename
    source = path.read_text(encoding="utf-8", errors="replace")
    if filename.endswith(".html"):
        parser = HTMLTextCollector(filename)
        parser.feed(source)
        parser.close()
    else:
        scan_js(source, filename)

for filename in ("index.html", "auth.html", "onboarding.js"):
    process_file(filename)

OUTPUT.write_text(json.dumps(items, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
unique = len({item["text"] for item in items})
print(f"Extracted {len(items)} source occurrences ({unique} unique Arabic UI strings): {OUTPUT}")
