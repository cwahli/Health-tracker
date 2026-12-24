#!/usr/bin/env python3
"""Benchmark v2.6 validator (Contract #934 M1, gates a-j).

Usage: python3 scripts/verify_benchmark.py /path/to/benchmark-v26
"""
import csv, itertools, json, os, re, struct, sys
ROOT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else '.')
fails = []
def check(name, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + name + (f' — {detail}' if detail else ''))
    if not ok: fails.append(name)

def jpeg_size(path):
    with open(path, 'rb') as f:
        data = f.read()
    if data[:2] != b'\xff\xd8': return None
    i = 2
    while i < len(data):
        if data[i] != 0xff:
            i += 1; continue
        while i < len(data) and data[i] == 0xff: i += 1
        if i >= len(data): break
        marker = data[i]; i += 1
        if marker in (0xd8, 0xd9): continue
        if i + 2 > len(data): break
        ln = struct.unpack('>H', data[i:i+2])[0]
        if marker in (0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf):
            h, w = struct.unpack('>HH', data[i+3:i+7])
            return w, h
        i += ln
    return None

m = json.load(open(os.path.join(ROOT, 'benchmark_manifest.json'), encoding='utf-8'))
inv = m['inventory']; s = m['summary']
crops_dir = os.path.join(ROOT, 'crops')
files = {f for f in os.listdir(crops_dir) if f.endswith('.jpg')}
exp = {os.path.basename(r['crop_filename']) for r in inv}
check('a crops 1:1 with inventory', not (exp - files) and not (files - exp) and s['crops'] == len(inv),
      f'missing={len(exp-files)} orphan={len(files-exp)} crops={len(files)} rows={len(inv)}')

uncontig = []
for im in m['images']:
    nos = [it['item_no'] for it in im['items']]
    if nos != list(range(1, len(nos) + 1)): uncontig.append(im['image_id'])
    if len(im['items']) != im['distinct_food_count']: uncontig.append(im['image_id'] + ':count')
check('b contiguous item_no 1..N per image', not uncontig, ','.join(uncontig) or f'{len(m["images"])} frames ok')

def iou(a, b):
    y0 = max(a[0], b[0]); x0 = max(a[1], b[1]); y1 = min(a[2], b[2]); x1 = min(a[3], b[3])
    if y1 <= y0 or x1 <= x0: return 0.0
    inter = (y1 - y0) * (x1 - x0)
    area = lambda z: max(0, z[2] - z[0]) * max(0, z[3] - z[1])
    return inter / (area(a) + area(b) - inter)
bad = []
for im in m['images']:
    for a, b in itertools.combinations(im['items'], 2):
        if iou(a['box_2d'], b['box_2d']) > 0.50:
            bad.append(f'{im["image_id"]}#{a["item_no"]}/#{b["item_no"]}')
check('c max pairwise IoU <= 0.50', not bad, ','.join(bad[:5]) or 'all frames ok')

badtot = []
for r in inv:
    if r.get('total_calories_kcal') is None: continue
    w, k = r.get('weight_num'), r.get('kcal_per_100g')
    if w is None or k is None: badtot.append(f'{r["image_id"]}#{r["item_no"]}:missing'); continue
    calc = w * k / 100.0
    if abs(r['total_calories_kcal'] - calc) > max(0.01, calc * 0.01):
        badtot.append(f'{r["image_id"]}#{r["item_no"]}')
check('d non-null totals within 1%', not badtot, ','.join(badtot[:5]) or f'{sum(1 for r in inv if r.get("total_calories_kcal") is not None)} rows ok')

per = list(csv.DictReader(open(os.path.join(ROOT, 'per_image_inventory.csv'), encoding='utf-8')))
mas = list(csv.DictReader(open(os.path.join(ROOT, 'master_food_catalog.csv'), encoding='utf-8')))
scen = list(csv.DictReader(open(os.path.join(ROOT, 'image_scenarios.csv'), encoding='utf-8')))
readme = open(os.path.join(ROOT, 'README_owner_review.md'), encoding='utf-8').read()
def headline(label):
    mm = re.search(r'\| ' + re.escape(label) + r' \| ([^|]+) \|', readme)
    return mm.group(1).strip() if mm else None
errs = []
def cmp(name, a, b, c=None):
    ok = str(a) == str(b) or (isinstance(a, float) and abs(a - float(b)) < 0.05)
    if c is not None: ok = ok and c.startswith(str(a))
    if not ok: errs.append(f'{name}: {a} vs csv {b} vs readme {c}')
cmp('inventory_rows', s['inventory_rows'], len(per), headline('Inventory rows'))
cmp('unique_products', s['unique_products'], len(mas), headline('Unique products (catalog)'))
cmp('crops', s['crops'], len(files), headline('Crop files'))
cmp('total_items_kcal', s['total_items_kcal'], round(sum(float(r['total_calories_kcal'] or 0) for r in inv), 1), headline('Total energy across items'))
rc = {}
for r in inv: rc[r['review_status']] = rc.get(r['review_status'], 0) + 1
for k, v in rc.items(): cmp('review:' + k, v, sum(1 for r in per if r['review_status'] == k), headline(k))
check('e summary == CSVs == README headline', not errs, '; '.join(errs[:4]))
pf_ok = True; pf_det = []
for im in m['images']:
    tot = round(sum(float(i['total_calories_kcal'] or 0) for i in im['items']), 1)
    row = [r for r in scen if r['image_id'] == im['image_id']]
    if len(row) != 1 or int(row[0]['distinct_food_count']) != im['distinct_food_count'] or row[0]['density_class'] != im['density_class'] or abs(float(row[0]['items_total_kcal']) - tot) > 0.05:
        pf_ok = False; pf_det.append(im['image_id'] + ' csv')
    mm = re.search(r'\| ' + re.escape(im['image_id']) + r' \| [^|]+ \| [^|]+ \| (\d+) \| ([a-z0-9_]+) \| ([0-9.]+) \|', readme)
    if not mm or int(mm.group(1)) != im['distinct_food_count'] or mm.group(2) != im['density_class'] or abs(float(mm.group(3)) - tot) > 0.05:
        pf_ok = False; pf_det.append(im['image_id'] + ' readme')
check('e per-frame tables match manifest', pf_ok, '; '.join(pf_det[:4]))
blank = [r['food_name'] for r in mas if not (r.get('source_videos') or '').strip()]
overwrite = []
by_name = {r['food_name']: r for r in mas}
for name, row in by_name.items():
    src = [r for r in inv if r['food_name'] == name]
    if any(r['review_status'] == 'verified_label' for r in src) and row['review_status'] != 'verified_label': overwrite.append(name + ':status')
    if any(r.get('kcal_per_100g') is not None for r in src) and not (row.get('kcal_per_100g') or '').strip(): overwrite.append(name + ':kcal')
check('f master source_videos populated', not blank, ','.join(blank[:5]) or f'{len(mas)} rows ok')
check('f no verified SKU overwritten by null', not overwrite, ','.join(overwrite[:5]) or 'ok')

# g crop pixel parity
imgs = {im['image_id']: im for im in m['images']}
pxbad = []
for r in inv:
    im = imgs[r['image_id']]
    dims = jpeg_size(os.path.join(ROOT, 'images', im['image_filename']))
    if not dims: pxbad.append(r['image_id'] + ':bad_image'); continue
    W, H = dims
    y0, x0, y1, x1 = r['box_2d']
    ew = max(1, round((x1 - x0) / 1000 * W)); eh = max(1, round((y1 - y0) / 1000 * H))
    cd = jpeg_size(os.path.join(ROOT, r['crop_filename']))
    if not cd or abs(cd[0] - ew) > 2 or abs(cd[1] - eh) > 2:
        pxbad.append(f'{r["image_id"]}#{r["item_no"]} got {cd} expected {(ew,eh)}')
check('g crop pixel parity ±2px', not pxbad, '; '.join(pxbad[:4]) or f'{len(inv)} crops ok')

# h source video parity
hbad = []
smap = {r['image_id']: r['source_video'] for r in scen}
for r in mas:
    imgs_in = [x for x in (r['appears_in_images'] or '').split(',') if x]
    expected = []
    for iid in imgs_in:
        v = smap.get(iid, '')
        if v and v not in expected: expected.append(v)
    got = [x for x in (r['source_videos'] or '').split(',') if x]
    if sorted(got) != sorted(expected) or 'Fridge.mp4' in got:
        hbad.append(r['food_name'])
check('h source video parity', not hbad, ','.join(hbad[:4]) or 'ok')

# i dynamic counts parity
s = m['summary']; dc = {}
for im in m['images']: dc[im['density_class']] = dc.get(im['density_class'], 0) + 1
nsc = {}
for r in inv: k = r.get('nutrition_source') or 'estimated'; nsc[k] = nsc.get(k, 0) + 1
ok_i = (s.get('review_status_counts') == rc and s.get('density_class_counts') == dc and s.get('nutrition_source_counts') == nsc
        and s['inventory_rows'] == len(inv) and s.get('unique_products') == len(mas) and s['crops'] == len(inv))
check('i dynamic counts parity', ok_i, f'review={s.get("review_status_counts")} density={s.get("density_class_counts")} nutrition={s.get("nutrition_source_counts")}')

# j clean root
badroot = []
for f in ['apply_v25.py', 'gen_outputs_v25.py', 'check_v2_4.py', 'queue_v2_4.md']:
    if os.path.exists(os.path.join(ROOT, f)): badroot.append(f)
for f in os.listdir(ROOT):
    if f.endswith('.bak'): badroot.append(f)
check('j clean root', not badroot, ','.join(badroot) or 'clean')

print(f'\nverify_benchmark: {"PASS" if not fails else "FAIL"} ({len(fails)} failed)')
sys.exit(0 if not fails else 1)
