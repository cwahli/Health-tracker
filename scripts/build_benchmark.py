#!/usr/bin/env python3
"""Canonical Benchmark build script (Contract #934).

Rebuilds every derived output from benchmark_manifest.json:
  crops/ (recut deterministically from images/ using box_2d),
  per_image_inventory.csv, image_scenarios.csv, master_food_catalog.csv,
  menu_items.csv, benchmark_inventory.xlsx, review_sheets/*,
  README_owner_review.md, and derived summary counters.

Usage: python3 scripts/build_benchmark.py /path/to/benchmark-v26
"""
import csv, html, json, os, re, subprocess, sys, zipfile
from collections import defaultdict

ROOT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else '.')
MAN = os.path.join(ROOT, 'benchmark_manifest.json')
SHARP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INV_COLS = ['image_id','item_no','food_name','identical_facings','weight_g_or_ml','weight_num',
            'kcal_per_100g','total_calories_kcal','saturated_fat_g','salt_g','sat_fat_per_100g',
            'salt_per_100g','nutrition_source','box_2d','crop_filename','review_status','notes']
M_COLS = ['food_name','weight_g_or_ml','kcal_per_100g','total_calories_kcal','saturated_fat_g',
          'salt_g','nutrition_source','source_videos','appears_in_images','sample_crop_filename','review_status']

def load():
    return json.load(open(MAN, encoding='utf-8'))

def save(m):
    json.dump(m, open(MAN, 'w', encoding='utf-8'), indent=2, ensure_ascii=False)
    open(MAN, 'a', encoding='utf-8').write('\n')

def score_row(r):
    return ((4 if r.get('kcal_per_100g') is not None else 0)
            + (2 if r.get('review_status') == 'verified_label' else 0)
            + (1 if r.get('review_status') == 'estimated_pack' else 0)
            + (1 if r.get('weight_num') is not None else 0))

def derive(m):
    inv = [it for im in m['images'] for it in im['items']]
    m['inventory'] = inv
    for im in m['images']:
        n = len(im['items'])
        im['distinct_food_count'] = n
        im['density_class'] = 'empty_0' if n == 0 else ('low_1_4' if n <= 4 else ('medium_5_10' if n <= 10 else 'dense_11_plus'))
    s = m['summary']
    s['version'] = m.get('version', 'v2.6')
    s['contract'] = f"#934 Capability Benchmark — Phase 1.5 (reference inventory {s['version']})"
    s['inventory_rows'] = len(inv)
    s['crops'] = len([f for f in os.listdir(os.path.join(ROOT, 'crops')) if f.endswith('.jpg')]) if os.path.isdir(os.path.join(ROOT, 'crops')) else len(inv)
    s['total_items_kcal'] = round(sum(float(r['total_calories_kcal'] or 0) for r in inv), 1)
    rc = {}
    for r in inv:
        rc[r['review_status']] = rc.get(r['review_status'], 0) + 1
    s['review_status_counts'] = rc
    nsc = {}
    for r in inv:
        k = r.get('nutrition_source') or 'estimated'
        nsc[k] = nsc.get(k, 0) + 1
    s['nutrition_source_counts'] = nsc
    dc = {}
    for im in m['images']:
        dc[im['density_class']] = dc.get(im['density_class'], 0) + 1
    s['density_class_counts'] = dc
    pe = {}
    for im in m['images']:
        pe[im['environment']] = pe.get(im['environment'], 0) + 1
    s['per_environment'] = pe
    s['menu_group_items'] = len((m.get('menu_group') or {}).get('items', []))
    # master catalog: derive source_videos from each frame's image['source_video']
    src_by_img = {im['image_id']: im.get('source_video') or '' for im in m['images']}
    groups = defaultdict(list)
    for r in inv:
        groups[r['food_name']].append(r)
    master = []
    for name, rows in groups.items():
        best = max(rows, key=score_row)
        imgs = sorted({r['image_id'] for r in rows})
        vids = []
        for iid in imgs:
            v = src_by_img.get(iid, '')
            if v and v not in vids:
                vids.append(v)
        st = 'owner_check_needed'
        if any(r['review_status'] == 'verified_label' for r in rows):
            st = 'verified_label'
        elif any(r['review_status'] == 'estimated_pack' for r in rows):
            st = 'estimated_pack'
        master.append({
            'food_name': name,
            'weight_g_or_ml': best.get('weight_g_or_ml'),
            'kcal_per_100g': best.get('kcal_per_100g'),
            'total_calories_kcal': best.get('total_calories_kcal'),
            'saturated_fat_g': best.get('saturated_fat_g'),
            'salt_g': best.get('salt_g'),
            'nutrition_source': best.get('nutrition_source') or 'estimated',
            'source_videos': ','.join(vids),
            'appears_in_images': ','.join(imgs),
            'sample_crop_filename': best['crop_filename'],
            'review_status': st,
        })
    m['master_food_catalog'] = master
    s['unique_products'] = len(master)
    return m

def node(js):
    r = subprocess.run(['node', '-e', js], cwd=ROOT, text=True, capture_output=True)
    if r.returncode != 0:
        print(r.stderr, file=sys.stderr); raise SystemExit(r.returncode)
    return r.stdout

def recut_crops(m):
    os.makedirs(os.path.join(ROOT, 'crops'), exist_ok=True)
    plan = [{'image_id': im['image_id'], 'image_filename': 'images/' + im['image_filename'],
             'items': [{'crop_filename': it['crop_filename'], 'box_2d': it['box_2d']} for it in im['items']]}
            for im in m['images']]
    js = """
const sharp=require(%s);
const plan=%s;
(async()=>{
 for(const im of plan){
  const meta=await sharp(im.image_filename).metadata();
  for(const it of im.items){
   const [y0,x0,y1,x1]=it.box_2d;
   const left=Math.max(0,Math.round(x0/1000*meta.width));
   const top=Math.max(0,Math.round(y0/1000*meta.height));
   const width=Math.max(1,Math.round((x1-x0)/1000*meta.width));
   const height=Math.max(1,Math.round((y1-y0)/1000*meta.height));
   await sharp(im.image_filename).extract({left,top,width,height}).jpeg({quality:88}).toFile(it.crop_filename);
  }
 }
 console.log('recut '+plan.reduce((n,i)=>n+i.items.length,0));
})();
""" % (json.dumps(os.path.join(SHARP_ROOT, 'node_modules', 'sharp')), json.dumps(plan))
    node('process.chdir(' + json.dumps(ROOT) + ');' + js)

def write_csvs(m):
    inv = m['inventory']
    with open(os.path.join(ROOT, 'per_image_inventory.csv'), 'w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=INV_COLS, extrasaction='ignore'); w.writeheader()
        for r in inv:
            rr = dict(r); rr['box_2d'] = str(rr.get('box_2d')); w.writerow(rr)
    with open(os.path.join(ROOT, 'master_food_catalog.csv'), 'w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=M_COLS, extrasaction='ignore'); w.writeheader(); w.writerows(m['master_food_catalog'])
    scen = []
    for im in m['images']:
        scen.append({'image_id': im['image_id'], 'image_filename': im['image_filename'], 'source_video': im['source_video'],
                     'timestamp_sec': im['timestamp_sec'], 'environment': im['environment'], 'camera_angle': im['camera_angle'],
                     'food_categories': im.get('food_categories') or '', 'visual_challenges': im.get('visual_challenges') or '',
                     'distinct_food_count': im['distinct_food_count'], 'density_class': im['density_class'],
                     'items_total_kcal': round(sum(float(i['total_calories_kcal'] or 0) for i in im['items']), 1)})
    with open(os.path.join(ROOT, 'image_scenarios.csv'), 'w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=list(scen[0].keys())); w.writeheader(); w.writerows(scen)
    with open(os.path.join(ROOT, 'menu_items.csv'), 'w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=['food_name', 'price', 'source_image', 'review_status', 'nutrition_source'])
        w.writeheader(); w.writerows((m.get('menu_group') or {}).get('items', []))

def write_xlsx(m):
    s = m['summary']; inv = m['inventory']
    def cell(v):
        if v is None: return '<c/>'
        if isinstance(v, (int, float)) and not isinstance(v, bool): return f'<c><v>{v}</v></c>'
        return f'<c t="inlineStr"><is><t xml:space="preserve">{html.escape(str(v), quote=False)}</t></is></c>'
    def sheet(rows):
        out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
               '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>']
        for rn, row in enumerate(rows, 1):
            out.append(f'<row r="{rn}">' + ''.join(cell(v) for v in row) + '</row>')
        out.append('</sheetData></worksheet>'); return ''.join(out)
    def readcsv(name):
        with open(os.path.join(ROOT, name), encoding='utf-8') as f: return list(csv.reader(f))
    sheets = [('Summary', [['key','value']] + [[k, json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v] for k, v in s.items()]),
              ('Image_scenarios', readcsv('image_scenarios.csv')),
              ('Per_image_inventory', [INV_COLS] + [[str(it.get(c)) if c == 'box_2d' else it.get(c) for c in INV_COLS] for it in inv]),
              ('Master_food_catalog', [M_COLS] + [[x.get(c) for c in M_COLS] for x in m['master_food_catalog']]),
              ('Crops_index', [['image_id','item_no','food_name','crop_filename']] + [[it['image_id'], it['item_no'], it['food_name'], it['crop_filename']] for it in inv]),
              ('Field_definitions', [['field','definition']] + list((s.get('field_definition') or {}).items())),
              ('Changelog_v1_to_v2', [['section','change']] + sum([[['v2.' + str(i+1), c] for c in m.get(f'changelog_v2_{i}_to_v2_{i+1}', [])] for i in range(1, 6)], [])),
              ('Menu_stills', [['food_name','price','source_image','review_status','nutrition_source']] +
               [[x.get('food_name'), x.get('price'), x.get('source_image'), x.get('review_status'), x.get('nutrition_source')] for x in (m.get('menu_group') or {}).get('items', [])])]
    ct = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
          + ''.join(f'<Override PartName="/xl/worksheets/sheet{i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in range(len(sheets))) + '</Types>')
    rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
    wb = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
          'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
          + ''.join(f'<sheet name="{html.escape(n)}" sheetId="{i+1}" r:id="rId{i+1}"/>' for i, (n, _) in enumerate(sheets)) + '</sheets></workbook>')
    wbr = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
           + ''.join(f'<Relationship Id="rId{i+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i+1}.xml"/>' for i in range(len(sheets))) + '</Relationships>')
    with zipfile.ZipFile(os.path.join(ROOT, 'benchmark_inventory.xlsx'), 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', ct); z.writestr('_rels/.rels', rels); z.writestr('xl/workbook.xml', wb); z.writestr('xl/_rels/workbook.xml.rels', wbr)
        for i, (n, rows) in enumerate(sheets):
            z.writestr(f'xl/worksheets/sheet{i+1}.xml', sheet(rows))

def write_sheets(m):
    js = """
const sharp=require(%s);
const fs=require('fs');
process.chdir(%s);
const m=JSON.parse(fs.readFileSync('benchmark_manifest.json','utf8'));
(async()=>{
 const crops=m.inventory.map(i=>i.crop_filename); const sheets=Math.ceil(crops.length/36);
 for(let s=0;s<sheets;s++){ const chunk=crops.slice(s*36,(s+1)*36), comps=[]; const cols=6,cw=330,ch=260,rows=Math.ceil(chunk.length/cols);
  for(let i=0;i<chunk.length;i++){ const x=(i%%cols)*cw,y=Math.floor(i/cols)*ch; const b=await sharp(chunk[i]).resize(cw-8,ch-8,{fit:'inside',background:{r:255,g:255,b:255}}).jpeg().toBuffer(); const meta=await sharp(b).metadata(); comps.push({input:b,left:Math.max(x,x+Math.floor((cw-meta.width)/2)),top:Math.max(y,y+Math.floor((ch-meta.height)/2))}); }
  await sharp({create:{width:cols*cw,height:rows*ch,channels:3,background:{r:255,g:255,b:255}}}).composite(comps).jpeg({quality:85}).toFile(`review_sheets/crops_0${s+1}.jpg`);
 }
 const imgs=m.images, per=8, asheets=Math.ceil(imgs.length/per);
 for(let s=0;s<asheets;s++){ const chunk=imgs.slice(s*per,(s+1)*per); const W=400,H=711, cols=4, rows=Math.ceil(chunk.length/cols), comps=[];
  for(let i=0;i<chunk.length;i++){ const im=chunk[i]; const base=await sharp('images/'+im.image_filename).resize(W,H,{fit:'inside'}).jpeg().toBuffer(); const meta=await sharp(base).metadata();
   const svg=Buffer.from(`<svg width="${meta.width}" height="${meta.height}" xmlns="http://www.w3.org/2000/svg">`+im.items.map(it=>{const [y0,x0,y1,x1]=it.box_2d;const bx=x0/1000*meta.width,by=y0/1000*meta.height,bw=(x1-x0)/1000*meta.width,bh=(y1-y0)/1000*meta.height;return `<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" fill="none" stroke="#ff2d2d" stroke-width="2"/><text x="${bx+2}" y="${by+12}" font-size="12" fill="#ff2d2d" font-family="sans-serif">${it.item_no}</text>`;}).join('')+`</svg>`);
   const comp=await sharp(base).composite([{input:svg,left:0,top:0}]).jpeg({quality:88}).toBuffer();
   comps.push({input:comp,left:(i%%cols)*W,top:Math.floor(i/cols)*H});
  }
  await sharp({create:{width:cols*W,height:rows*H,channels:3,background:{r:255,g:255,b:255}}}).composite(comps).jpeg({quality:85}).toFile(`review_sheets/annotated_0${s+1}.jpg`);
 }
 for(const f of fs.readdirSync('review_sheets')){
  let mm=f.match(/^crops_0(\\d+)\\.jpg$/); if(mm && Number(mm[1])>sheets) fs.unlinkSync('review_sheets/'+f);
  mm=f.match(/^annotated_0(\\d+)\\.jpg$/); if(mm && Number(mm[1])>asheets) fs.unlinkSync('review_sheets/'+f);
 }
 console.log('sheets '+sheets+' '+asheets);
})();
""" % (json.dumps(os.path.join(SHARP_ROOT, 'node_modules', 'sharp')), json.dumps(ROOT))
    node(js)

def write_readme(m):
    s = m['summary']; t = []
    t.append(f"# Capability Benchmark — Phase 1.5 Reference Inventory ({s['version']})\n")
    t.append(f"**Contract:** #934 · **Generated:** {s['generated']} · **Version:** {s['version']}\n")
    t.append("## Headline numbers\n| Metric | Value |\n|---|---|")
    t.append(f"| Frames | {len(m['images'])} |")
    t.append(f"| Inventory rows | {s['inventory_rows']} |")
    t.append(f"| Unique products (catalog) | {s['unique_products']} |")
    t.append(f"| Crop files | {s['crops']} (1:1 with rows) |")
    t.append(f"| Total energy across items | {s['total_items_kcal']} kcal |")
    for k in ['verified_label', 'estimated_pack', 'owner_check_needed']:
        t.append(f"| {k} | {s['review_status_counts'].get(k, 0)} |")
    t.append(f"| menu group items | {s['menu_group_items']} |\n")
    t.append("## Density classes\n| Class | Frames |\n|---|---|")
    for cls in ['empty_0', 'low_1_4', 'medium_5_10', 'dense_11_plus']:
        ids = [im['image_id'] for im in m['images'] if im['density_class'] == cls]
        t.append(f"| `{cls}` | {len(ids)} — {', '.join(ids) if ids else '—'} |")
    t.append("\n## Per-frame summary\n| Image | Env | Angle | n | density | Σ kcal |\n|---|---|---|---|---|---|")
    for im in m['images']:
        tot = round(sum(float(i['total_calories_kcal'] or 0) for i in im['items']), 1)
        t.append(f"| {im['image_id']} | {im['environment']} | {im['camera_angle']} | {im['distinct_food_count']} | {im['density_class']} | {tot} |")
    t.append("\n## Scoring policy\n" + json.dumps(m.get('scoring_policy', {}), indent=2, ensure_ascii=False))
    t.append("\n## Checks (verify_benchmark.py)\n")
    for line in [
        "Crop file count equals inventory row count, zero missing, zero orphan.",
        "Every row has contiguous item_no 1..N per frame.",
        "Max pairwise IoU <= 0.50 within every frame.",
        "Every non-null row satisfies total_kcal = weight_num x kcal_per_100g / 100 within 1%.",
        "summary counters == CSVs == README headline and per-frame tables.",
        "Master food catalog has non-blank source_videos and no verified SKU overwritten by null.",
        "Every crop pixel size matches box_2d projected onto its native still within ±2 px.",
        "Every master source_videos entry matches image_scenarios source_video (zero Fridge.mp4).",
        "nutrition_source_counts, review_status_counts and density_class_counts match row sums.",
        "Clean root: no scratch scripts, queue_v2_4.md or .bak files.",
    ]:
        t.append("- " + line)
    t.append("\n## Field definitions\n| Field | Definition |\n|---|---|")
    for k, v in (s.get('field_definition') or {}).items():
        t.append(f"| `{k}` | {v} |")
    t.append("\n## Files in this folder\n| File | Contents |\n|---|---|")
    for f in ['benchmark_inventory.xlsx', 'per_image_inventory.csv', 'image_scenarios.csv', 'master_food_catalog.csv', 'menu_items.csv', 'benchmark_manifest.json', 'crops/', 'review_sheets/', 'images/', 'verify_benchmark.py']:
        t.append(f"| `{f}` | {f} |")
    open(os.path.join(ROOT, 'README_owner_review.md'), 'w', encoding='utf-8').write('\n'.join(t) + '\n')

def main():
    m = load()
    m = derive(m)
    recut_crops(m)
    write_csvs(m)
    write_xlsx(m)
    write_sheets(m)
    write_readme(m)
    save(m)
    print('built', m['summary']['inventory_rows'], 'rows,', m['summary']['unique_products'], 'unique,', m['summary']['crops'], 'crops')

if __name__ == '__main__':
    main()
