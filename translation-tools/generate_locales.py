#!/usr/bin/env python3
"""Generate static AZUL locale dictionaries in a disposable CI runner."""
import json, urllib.request, time
from pathlib import Path
import argostranslate.package, argostranslate.translate
ROOT=Path(__file__).resolve().parents[1]
INVENTORY=Path('/tmp/azul_translation_inventory.json')
if not INVENTORY.exists():
 import subprocess,sys
 subprocess.run([sys.executable,str(ROOT/'translation-tools/extract_ui_strings.py')],check=True)
 INVENTORY=Path('/content/azul_translation_inventory.json') if Path('/content/azul_translation_inventory.json').exists() else Path('/tmp/azul_translation_inventory.json')
items=json.loads(INVENTORY.read_text(encoding='utf-8'))
# Deduplicate exact phrases while preserving source order.
phrases=list(dict.fromkeys(x['text'] for x in items))
index=json.load(urllib.request.urlopen('https://raw.githubusercontent.com/argosopentech/argospm-index/main/index.json',timeout=60))
pairs=[('ar','en')]+[('en',x) for x in ['fr','de','es','tr','ru','ms','id','it','nl','ur','fa','hi','bn']]
for src,dst in pairs:
 entry=next((x for x in index if x['from_code']==src and x['to_code']==dst),None)
 if not entry: raise RuntimeError(f'Missing Argos model {src}>{dst}')
 url=entry['links'][0]; model=Path('/tmp')/f'argos-{src}-{dst}.argosmodel'
 if not model.exists():
  req=urllib.request.Request(url,headers={'User-Agent':'AZUL-translation-builder/1.0'})
  with urllib.request.urlopen(req,timeout=180) as response: model.write_bytes(response.read())
 argostranslate.package.install_from_path(str(model))
 print(f'Installed {src}>{dst}',flush=True)
assets=ROOT/'app/AZUL-Native-Starter/android/app/src/main/assets'
outdir=assets/'locales'; outdir.mkdir(parents=True,exist_ok=True)
def translate(text,lang):
 en=argostranslate.translate.translate(text,'ar','en')
 return en if lang in ('en','en-GB') else argostranslate.translate.translate(en,'en',lang)
langs=['en','en-GB','fr','de','es','tr','ru','ms','id','it','nl','ur','fa','hi','bn']
for lang in langs:
 data={}
 for i,phrase in enumerate(phrases,1):
  try: data[phrase]=translate(phrase,lang)
  except Exception as exc: raise RuntimeError(f'{lang} failed for {phrase[:80]!r}: {exc}')
  if i%50==0: print(lang,i,'/',len(phrases),flush=True)
 (outdir/f'{lang}.json').write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
 print('Wrote',lang,len(data),flush=True)
print('Complete:',len(phrases),'unique source phrases across',len(langs),'locales.')
