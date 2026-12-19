#!/usr/bin/env python3
from pathlib import Path
import re,json
ROOT=Path(__file__).resolve().parents[1]/'app/AZUL-Native-Starter/android/app/src/main/assets'
AR=re.compile(r'[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]')
RX=re.compile(r'''(['"`])((?:\\.|(?!\1).)*?)\1''',re.S)
items=[]; seen=set()
for fn in ['index.html','auth.html','onboarding.js']:
 s=(ROOT/fn).read_text(encoding='utf-8',errors='replace')
 for m in RX.finditer(s):
  v=m.group(2).replace('\\n',' ').replace('\\t',' ').strip()
  if not v or len(v)>500 or not AR.search(v) or any(x in v for x in ('=>','function ','document.','window.','http://','https://','${')): continue
  k=(fn,v)
  if k not in seen: seen.add(k); items.append({'source_file':fn,'text':v})
out=Path('/content/azul_translation_inventory.json') if Path('/content').exists() else Path('/tmp/azul_translation_inventory.json')
out.write_text(json.dumps(items,ensure_ascii=False,indent=2),encoding='utf-8')
print(f'{len(items)} candidate strings: {out}')
