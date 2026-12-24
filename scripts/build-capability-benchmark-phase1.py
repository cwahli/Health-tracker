#!/usr/bin/env python3
"""Contract #934 Capability Benchmark — Phase 1 (reference inventory builder).

Builds a curated still-image benchmark across all 4 source videos, extracts
native-resolution sharp stills, (optionally) runs VLM label-read assist for
supermarket shelves, assembles the reference inventory/manifest, and generates
review sheets + CSV/XLSX outputs.

Phase 1 only: NO Phase 2 model accuracy/latency evaluation.
Never prints/logs secrets. Never commits MP4s/images.
"""
import argparse, base64, csv, json, math, os, re, subprocess, sys, time, unicodedata
from pathlib import Path
from collections import OrderedDict

ROOT = Path(__file__).resolve().parents[1]
OPENKODO_BASE = (os.environ.get('OPENKODO_BASE_URL') or 'https://api.openkodo.dev/v1').rstrip('/')
MODEL = 'deepseek-v4.1-flash-1017'

def log(*a): print('[bench-p1]', *a, flush=True)

def load_key():
    key=(os.environ.get('OPENKODO_API_KEY') or '').strip()
    if key: return key
    for path in [Path.home()/'src/work/.env', ROOT/'work/.env', Path.home()/'work/.env']:
        if not path.exists(): continue
        for line in path.read_text(errors='ignore').splitlines():
            m=re.match(r"\s*(?:export\s+)?(?:OPENKODO_API_KEY|openkodo)\s*=\s*(.*)\s*$", line)
            if m:
                v=m.group(1).strip().strip('"').strip("'")
                h=v.find(' #')
                if h>=0: v=v[:h].strip()
                if v: return v
    return ''

def sharpness(path):
    import cv2
    img = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if img is None: return 0.0
    return float(cv2.Laplacian(img, cv2.CV_64F).var())

def extract(src, t, out):
    out = Path(out); out.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(['ffmpeg','-y','-v','error','-ss',str(t),'-i',str(src),'-frames:v','1','-q:v','2',str(out)], check=True)
    return sharpness(out)

def best_near(src, t, out, window=0.8, step=0.2):
    best = (-1, t)
    candidates=[]
    tt = t-window
    while tt <= t+window+1e-9:
        tmp = Path(str(out)+f'.tmp_{tt:.2f}.jpg')
        s=extract(src, tt, tmp)
        candidates.append((s,tt,tmp)); tt+=step
    candidates.sort(reverse=True)
    s,bt,bp=candidates[0]
    os.replace(bp,out)
    for _,_,p in candidates[1:]:
        if p.exists(): p.unlink()
    return bt,s

# Curated live_food reference (best-effort; owner must verify nutrition/weights).
CURATED_LIVE_FOOD = {
    'FRG_01': [
        dict(food_name='Migros Bio Manzanilla Green Olives (jar/pack)', identical_facings=1, weight_g_or_ml='200 g', total_calories_kcal=292, saturated_fat_g=3.6, salt_g=3.0, kcal_per_100g=146, review_status='owner_check_needed', notes='green olive pack, upper door/left area'),
        dict(food_name='Black Olives Pack (pitted)', identical_facings=1, weight_g_or_ml='200 g', total_calories_kcal=230, saturated_fat_g=2.4, salt_g=3.0, kcal_per_100g=115, review_status='owner_check_needed', notes='black olive pack near green olives'),
        dict(food_name='Sliced Cheese / Feta-style Pack', identical_facings=1, weight_g_or_ml='200 g', total_calories_kcal=540, saturated_fat_g=18.0, salt_g=1.8, kcal_per_100g=270, review_status='owner_check_needed', notes='cheese/feta wedge or sliced pack'),
        dict(food_name='Cured Meat / Salami Sliced Pack', identical_facings=1, weight_g_or_ml='100 g', total_calories_kcal=340, saturated_fat_g=12.0, salt_g=3.8, kcal_per_100g=340, review_status='owner_check_needed', notes='cured-meat pack, left side'),
    ],
    'FRG_02': [
        dict(food_name='Mustard Jar (Dijon-style)', identical_facings=1, weight_g_or_ml='200 g', total_calories_kcal=200, saturated_fat_g=0.4, salt_g=11.0, kcal_per_100g=100, review_status='owner_check_needed', notes='jar on top shelf, condiment cluster'),
        dict(food_name='Honey Jar', identical_facings=1, weight_g_or_ml='500 g', total_calories_kcal=1520, saturated_fat_g=0.0, salt_g=0.0, kcal_per_100g=304, review_status='owner_check_needed', notes='honey jar, top shelf'),
        dict(food_name='Jam / Fruit Spread Jar', identical_facings=1, weight_g_or_ml='370 g', total_calories_kcal=925, saturated_fat_g=0.0, salt_g=0.1, kcal_per_100g=250, review_status='owner_check_needed', notes='jam jar, top shelf'),
        dict(food_name='Peanut Butter / Spread Jar', identical_facings=1, weight_g_or_ml='350 g', total_calories_kcal=2058, saturated_fat_g=10.5, salt_g=1.3, kcal_per_100g=588, review_status='owner_check_needed', notes='spread jar (peanut butter-like)'),
        dict(food_name='Soy Sauce Bottle', identical_facings=1, weight_g_or_ml='150 ml', total_calories_kcal=75, saturated_fat_g=0.0, salt_g=16.5, kcal_per_100g=50, review_status='owner_check_needed', notes='soy sauce bottle'),
        dict(food_name='Chili Crisp / Chili Paste Jar', identical_facings=1, weight_g_or_ml='200 g', total_calories_kcal=1100, saturated_fat_g=8.0, salt_g=5.0, kcal_per_100g=550, review_status='owner_check_needed', notes='chili crisp/paste jar'),
        dict(food_name='Saucisson Sec / Dry Cured Sausage', identical_facings=1, weight_g_or_ml='250 g', total_calories_kcal=1075, saturated_fat_g=32.0, salt_g=11.0, kcal_per_100g=430, review_status='owner_check_needed', notes='saucisson roll on shelf'),
        dict(food_name='Cooking Oil / Vinegar Bottle', identical_facings=1, weight_g_or_ml='500 ml', total_calories_kcal=4500, saturated_fat_g=70.0, salt_g=0.0, kcal_per_100g=900, review_status='owner_check_needed', notes='oil/vinegar bottle'),
    ],
    'FRG_03': [
        dict(food_name='Basque Cheesecake (whole)', identical_facings=1, weight_g_or_ml='800 g', total_calories_kcal=2800, saturated_fat_g=112.0, salt_g=4.0, kcal_per_100g=350, review_status='owner_check_needed', notes='burnt-top Basque cheesecake'),
        dict(food_name='Butter / Yogurt Tub', identical_facings=1, weight_g_or_ml='250 g', total_calories_kcal=500, saturated_fat_g=20.0, salt_g=1.0, kcal_per_100g=200, review_status='owner_check_needed', notes='yellow/cream tub container'),
        dict(food_name='Teal Food Container (prepared food)', identical_facings=1, weight_g_or_ml='400 g', total_calories_kcal=600, saturated_fat_g=6.0, salt_g=2.0, kcal_per_100g=150, review_status='owner_check_needed', notes='teal lidded container'),
        dict(food_name='SUNQUEEN Produce / Salad Pouch', identical_facings=1, weight_g_or_ml='200 g', total_calories_kcal=60, saturated_fat_g=0.2, salt_g=0.2, kcal_per_100g=30, review_status='owner_check_needed', notes='produce/salad pouch bag'),
    ],
    'FRG_04': [
        dict(food_name='Coca-Cola Original Taste Can', identical_facings=1, weight_g_or_ml='330 ml', total_calories_kcal=139, saturated_fat_g=0.0, salt_g=0.0, kcal_per_100g=42, review_status='estimated_pack', notes='red Coca-Cola can'),
        dict(food_name='Orangina / Orange Soda Can', identical_facings=1, weight_g_or_ml='330 ml', total_calories_kcal=139, saturated_fat_g=0.0, salt_g=0.0, kcal_per_100g=42, review_status='owner_check_needed', notes='blue/orange soda can (Orangina-like); label ambiguous'),
        dict(food_name='Chocolate Cake / Snack Cake (packaged)', identical_facings=1, weight_g_or_ml='300 g', total_calories_kcal=1350, saturated_fat_g=18.0, salt_g=1.5, kcal_per_100g=450, review_status='owner_check_needed', notes='chocolate cake near cans shelf'),
    ],
    'FRG_05': [
        dict(food_name='Honey Jar', identical_facings=1, weight_g_or_ml='500 g', total_calories_kcal=1520, saturated_fat_g=0.0, salt_g=0.0, kcal_per_100g=304, review_status='owner_check_needed', notes='revisit angled view'),
        dict(food_name='Peanut Butter / Spread Jar', identical_facings=1, weight_g_or_ml='350 g', total_calories_kcal=2058, saturated_fat_g=10.5, salt_g=1.3, kcal_per_100g=588, review_status='owner_check_needed', notes='revisit angled view'),
        dict(food_name='Chili Crisp / Chili Paste Jar', identical_facings=1, weight_g_or_ml='200 g', total_calories_kcal=1100, saturated_fat_g=8.0, salt_g=5.0, kcal_per_100g=550, review_status='owner_check_needed', notes='revisit angled view'),
        dict(food_name='Soy Sauce Bottle', identical_facings=1, weight_g_or_ml='150 ml', total_calories_kcal=75, saturated_fat_g=0.0, salt_g=16.5, kcal_per_100g=50, review_status='owner_check_needed', notes='revisit angled view'),
        dict(food_name='Saucisson Sec / Dry Cured Sausage', identical_facings=1, weight_g_or_ml='250 g', total_calories_kcal=1075, saturated_fat_g=32.0, salt_g=11.0, kcal_per_100g=430, review_status='owner_check_needed', notes='revisit angled view'),
    ],
    'FRG_06': [
        dict(food_name='Frozen White Fish Fillets (bag)', identical_facings=1, weight_g_or_ml='1000 g', total_calories_kcal=900, saturated_fat_g=2.0, salt_g=2.0, kcal_per_100g=90, review_status='owner_check_needed', notes='white fish fillet bag, right side'),
        dict(food_name='Frozen Chicken Pieces (bag)', identical_facings=1, weight_g_or_ml='1000 g', total_calories_kcal=1600, saturated_fat_g=10.0, salt_g=3.0, kcal_per_100g=160, review_status='owner_check_needed', notes='yellow chicken pieces pack, left side'),
    ],
    'FRG_07': [
        dict(food_name='Frozen French Fries / Potato Bag', identical_facings=1, weight_g_or_ml='750 g', total_calories_kcal=1125, saturated_fat_g=3.0, salt_g=1.5, kcal_per_100g=150, review_status='owner_check_needed', notes='red frozen fries/potato bag'),
        dict(food_name='Frozen Mixed Vegetables (red bag)', identical_facings=1, weight_g_or_ml='750 g', total_calories_kcal=300, saturated_fat_g=0.4, salt_g=0.3, kcal_per_100g=40, review_status='owner_check_needed', notes='red mixed-veg bag (may overlap fries)'),
    ],
    'FRG_08': [
        dict(food_name='Frozen Green Vegetables Pack', identical_facings=1, weight_g_or_ml='500 g', total_calories_kcal=175, saturated_fat_g=0.2, salt_g=0.2, kcal_per_100g=35, review_status='owner_check_needed', notes='green veg pack visible near white lid'),
        dict(food_name='Frozen Food Container (white lid)', identical_facings=1, weight_g_or_ml='500 g', total_calories_kcal=500, saturated_fat_g=5.0, salt_g=2.0, kcal_per_100g=100, review_status='owner_check_needed', notes='white-lidded container/drawer area'),
    ],
    'FRG_09': [
        dict(food_name='Frozen Green Beans / Scallion Pack', identical_facings=1, weight_g_or_ml='500 g', total_calories_kcal=155, saturated_fat_g=0.1, salt_g=0.1, kcal_per_100g=31, review_status='owner_check_needed', notes='green frozen veg pack'),
        dict(food_name='Frozen Mixed Green Vegetables Pack', identical_facings=1, weight_g_or_ml='750 g', total_calories_kcal=263, saturated_fat_g=0.3, salt_g=0.3, kcal_per_100g=35, review_status='owner_check_needed', notes='second green veg pack'),
    ],
    'FRG_10': [
        dict(food_name='Frozen Sliced Mushrooms Pack', identical_facings=1, weight_g_or_ml='500 g', total_calories_kcal=110, saturated_fat_g=0.1, salt_g=0.05, kcal_per_100g=22, review_status='owner_check_needed', notes='sliced mushrooms pack'),
        dict(food_name='Frozen Beef / Meat Pack', identical_facings=1, weight_g_or_ml='500 g', total_calories_kcal=1250, saturated_fat_g=20.0, salt_g=1.5, kcal_per_100g=250, review_status='owner_check_needed', notes='red meat pack'),
        dict(food_name='Frozen Shrimp / Prawns Pack', identical_facings=1, weight_g_or_ml='400 g', total_calories_kcal=340, saturated_fat_g=0.4, salt_g=2.0, kcal_per_100g=85, review_status='owner_check_needed', notes='shrimp/prawn pack if visible'),
    ],
    'FRG_11': [],
    'FRG_12': [
        dict(food_name='Honey Jar', identical_facings=1, weight_g_or_ml='500 g', total_calories_kcal=1520, saturated_fat_g=0.0, salt_g=0.0, kcal_per_100g=304, review_status='owner_check_needed', notes='revisit top shelf'),
        dict(food_name='Mustard Jar (Dijon-style)', identical_facings=1, weight_g_or_ml='200 g', total_calories_kcal=200, saturated_fat_g=0.4, salt_g=11.0, kcal_per_100g=100, review_status='owner_check_needed', notes='revisit top shelf'),
        dict(food_name='Jam / Fruit Spread Jar', identical_facings=1, weight_g_or_ml='370 g', total_calories_kcal=925, saturated_fat_g=0.0, salt_g=0.1, kcal_per_100g=250, review_status='owner_check_needed', notes='revisit top shelf'),
        dict(food_name='Peanut Butter / Spread Jar', identical_facings=1, weight_g_or_ml='350 g', total_calories_kcal=2058, saturated_fat_g=10.5, salt_g=1.3, kcal_per_100g=588, review_status='owner_check_needed', notes='revisit top shelf'),
        dict(food_name='Chili Crisp / Chili Paste Jar', identical_facings=1, weight_g_or_ml='200 g', total_calories_kcal=1100, saturated_fat_g=8.0, salt_g=5.0, kcal_per_100g=550, review_status='owner_check_needed', notes='revisit top shelf'),
        dict(food_name='Saucisson Sec / Dry Cured Sausage', identical_facings=1, weight_g_or_ml='250 g', total_calories_kcal=1075, saturated_fat_g=32.0, salt_g=11.0, kcal_per_100g=430, review_status='owner_check_needed', notes='revisit top shelf'),
    ],
}

# NOTE: This script captures the Phase 1 assembly logic. The actual VLM label-read
# assist used OpenKodo deepseek-v4.1-flash-1017 (same project endpoint) to extract
# visible product names from supermarket shelf stills; results were saved to
# vlm_reads.json and merged below. That was reference-building assistance, not
# Phase 2 model benchmarking. Live-food rows use curated M0b/M1.5-grounded entries.

def clean_name(s):
    s = str(s or '').strip()
    s = re.sub(r'[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f]+', ' ', s).strip()
    return re.sub(r'\s+', ' ', s)[:120]

def norm(s):
    s = unicodedata.normalize('NFKD', str(s or ''))
    s = ''.join(ch for ch in s if not unicodedata.combining(ch))
    return re.sub(r'\s+',' ', re.sub(r'[^a-z0-9 ]+',' ', s.lower())).strip()

def build(manifest, vlm_reads):
    rows=[]
    for m in manifest:
        iid=m['image_id']
        items = CURATED_LIVE_FOOD[iid] if iid in CURATED_LIVE_FOOD else []
        if not items:
            for it in (vlm_reads.get(iid,{}).get('items') or []):
                if not isinstance(it,dict): continue
                name=clean_name(it.get('food_name') or it.get('name') or '')
                if not name: continue
                items.append({'food_name':name,'identical_facings':int(it.get('identical_facings') or 1),'weight_g_or_ml':str(it.get('weight_g_or_ml') or 'unknown'),'total_calories_kcal':it.get('total_calories_kcal'),'saturated_fat_g':it.get('saturated_fat_g'),'salt_g':it.get('salt_g'),'kcal_per_100g':it.get('kcal_per_100g'),'review_status':it.get('confidence') or it.get('review_status') or 'owner_check_needed','notes':clean_name(it.get('notes') or '')})
        norm_items=[]
        for idx,it in enumerate(items,1):
            st=it.get('review_status') or 'owner_check_needed'
            if st not in ('verified_label','estimated_pack','owner_check_needed'): st='owner_check_needed'
            nut_missing = (it.get('total_calories_kcal') is None or str(it.get('weight_g_or_ml') or 'unknown')=='unknown')
            if st=='verified_label' and nut_missing: st='estimated_pack'
            norm_items.append({'image_id':iid,'item_no':idx,'food_name':clean_name(it['food_name']),'identical_facings':int(it.get('identical_facings') or 1),'weight_g_or_ml':str(it.get('weight_g_or_ml') or 'unknown'),'total_calories_kcal':it.get('total_calories_kcal'),'saturated_fat_g':it.get('saturated_fat_g'),'salt_g':it.get('salt_g'),'kcal_per_100g':it.get('kcal_per_100g'),'review_status':st,'notes':clean_name(it.get('notes') or '')})
        rows.extend(norm_items)
        m['distinct_food_count']=len(norm_items)
    master=OrderedDict()
    for r in rows:
        k=norm(r['food_name'])
        if not k: continue
        if k not in master:
            master[k]={'food_name':r['food_name'],'weight_g_or_ml':r['weight_g_or_ml'],'total_calories_kcal':r['total_calories_kcal'],'saturated_fat_g':r['saturated_fat_g'],'salt_g':r['salt_g'],'kcal_per_100g':r['kcal_per_100g'],'source_videos':set(),'appears_in_images':set(),'review_status':r['review_status']}
        e=master[k]
        for mr in manifest:
            if mr['image_id']==r['image_id']: e['source_videos'].add(mr['source_video']); break
        e['appears_in_images'].add(r['image_id'])
        if e['review_status']=='verified_label': pass
        elif r['review_status']=='owner_check_needed': e['review_status']='owner_check_needed'
    master_rows=[{'food_name':v['food_name'],'weight_g_or_ml':v['weight_g_or_ml'],'total_calories_kcal':v['total_calories_kcal'],'saturated_fat_g':v['saturated_fat_g'],'salt_g':v['salt_g'],'kcal_per_100g':v['kcal_per_100g'],'source_videos':';'.join(sorted(v['source_videos'])),'appears_in_images':';'.join(sorted(v['appears_in_images'])),'review_status':v['review_status']} for v in master.values()]
    return rows, master_rows

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('--workdir', default='/tmp/opencode/cap-bench')
    args=ap.parse_args()
    work=Path(args.workdir)
    manifest=json.load(open(work/'pick_manifest.json'))
    vlm=json.load(open(work/'vlm_reads.json')) if (work/'vlm_reads.json').exists() else {}
    rows, master_rows = build(manifest, vlm)
    out=work/'out'; out.mkdir(exist_ok=True)
    # csvs
    sc_fields=['image_id','image_filename','source_video','timestamp_sec','environment','camera_angle','density_class','distinct_food_count','food_categories','visual_challenges','sharpness']
    with open(out/'image_scenarios.csv','w',newline='') as f:
        w=csv.DictWriter(f,fieldnames=sc_fields); w.writeheader(); [w.writerow({k:m.get(k,'') for k in sc_fields}) for m in manifest]
    inv_fields=['image_id','item_no','food_name','identical_facings','weight_g_or_ml','total_calories_kcal','saturated_fat_g','salt_g','kcal_per_100g','review_status','notes']
    with open(out/'per_image_inventory.csv','w',newline='') as f:
        w=csv.DictWriter(f,fieldnames=inv_fields); w.writeheader(); [w.writerow({k:r.get(k,'') for k in inv_fields}) for r in rows]
    m_fields=['food_name','weight_g_or_ml','total_calories_kcal','saturated_fat_g','salt_g','kcal_per_100g','source_videos','appears_in_images','review_status']
    with open(out/'master_food_catalog.csv','w',newline='') as f:
        w=csv.DictWriter(f,fieldnames=m_fields); w.writeheader(); [w.writerow({k:r.get(k,'') for k in m_fields}) for r in master_rows]
    by_video={}
    for m in manifest: by_video.setdefault(m['source_video'],[]).append(m)
    summary={'total_images':len(manifest),'total_inventory_rows':len(rows),'total_unique_foods':len(master_rows),'owner_check_needed_rows':sum(1 for r in rows if r['review_status']=='owner_check_needed'),'verified_label_rows':sum(1 for r in rows if r['review_status']=='verified_label'),'estimated_pack_rows':sum(1 for r in rows if r['review_status']=='estimated_pack'),'by_video':{k:{'images':len(v),'items':sum(x['distinct_food_count'] for x in v)} for k,v in by_video.items()}}
    json.dump({'summary':summary,'images':manifest,'inventory':rows,'master_food_catalog':master_rows}, open(out/'benchmark_manifest.json','w'), indent=2, ensure_ascii=False)
    print(json.dumps(summary, indent=2))

if __name__=='__main__':
    main()
