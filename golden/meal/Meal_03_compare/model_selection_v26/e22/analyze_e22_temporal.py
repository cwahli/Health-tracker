#!/usr/bin/env python3
"""E22 Temporal analyzer (all 4 videos, 25 windows x 5 keyframes):
- Session recall after 1 / 3 / 5 frames per video & per scene (canonical buildGt)
- AUROC + 1,000x bootstrap 95% CI: temporal_3f, temporal_5f, verb_conf, CV logreg(5f+conf)
- Promotion rule sweep: seen in >=k of n (k in 1..3, n in {3,5}) -> recall, prec, halluc suppression
"""
import json, os, re, unicodedata
from collections import defaultdict
import numpy as np

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.dirname(os.path.abspath(__file__))
MANIFEST = json.load(open('/var/tmp/benchmark-v26/benchmark_manifest.json'))
OVERLAY = json.load(open(os.path.join(BASE, 'e19', 'gt_additions_v27_overlay.json')))
AUDIT = json.load(open(os.path.join(BASE, 'e19', 'e19_scores.json')))
TEMP = json.load(open(os.path.join(OUT_DIR, 'e22_temporal_raw.json')))
REG_SCORES = json.load(open(os.path.join(OUT_DIR, 'e22_regions_scores.json')))

SYN_GROUPS = [
    ['peanut butter', 'beurre de cacahuete', 'pate a tartiner aux cacahuetes', 'cacahuete', 'arachide'],
    ['jam', 'fruit spread', 'confiture de fruits', 'confiture', 'preserve', 'preserves', 'marmelade'],
    ['sausage', 'saucisson', 'dry cured sausage', 'saucisson sec', 'saucisse'],
    ['soy sauce', 'sauce soja', 'soja', 'soya sauce'],
    ['mustard', 'moutarde'], ['honey', 'miel'], ['olive', 'olives', 'olivas'],
    ['yogurt', 'yoghurt', 'yaourt'], ['cheese', 'fromage', 'queso'],
    ['butter', 'beurre'], ['milk', 'lait', 'leche'], ['shrimp', 'prawn', 'crevette', 'crevettes'],
    ['fish', 'poisson', 'pescado', 'colin', 'cod', 'cabillaud'],
    ['chicken', 'poulet', 'pollo'], ['soup', 'soupe', 'sopa', 'minestrone'],
    ['bread', 'pain de mie', 'pain', 'pan'],
    ['biscuit', 'biscuits', 'cookie', 'cookies', 'galette', 'galettes', 'wafer', 'wafers', 'gaufrette', 'gaufrettes'],
    ['ice cream', 'glace', 'batonnet', 'batonnets'],
    ['mushroom', 'mushrooms', 'champignon', 'champignons'],
    ['pepper', 'peppers', 'poivron', 'poivrons'],
    ['leek', 'leeks', 'poireau', 'poireaux'],
]
SYN_MAP = {ph: grp[0] for grp in SYN_GROUPS for ph in grp}
STOP = {'de','la','le','les','au','aux','et','with','in','of','the','pack','bag','jar','box','frozen','sliced','mini','and'}

def norm_u(s):
    s = unicodedata.normalize('NFKC', str(s or '')).lower().strip()
    out = []
    for ch in s:
        if ord(ch) <= 0x24f:
            d = unicodedata.normalize('NFD', ch)
            out.append(''.join(c for c in d if not unicodedata.combining(c)))
        else:
            out.append(ch)
    t = ''.join(out).replace("'", '').replace('\u2019', '').replace('&', ' and ')
    return re.sub(r'\s+', ' ', re.sub(r'[^\w]+', ' ', t, flags=re.UNICODE)).strip()

def canon_tokens(s):
    n = norm_u(s)
    for ph, c in SYN_MAP.items():
        if ph in n: n = n + ' ' + c
    return set(w for w in n.split() if len(w) >= 2 and w not in STOP)

def sem_match(a, b):
    na, nb = norm_u(a), norm_u(b)
    if not na or not nb: return False
    if na == nb or na in nb or nb in na: return True
    ta, tb = canon_tokens(a), canon_tokens(b)
    if not ta or not tb: return False
    inter = len(ta & tb)
    return inter > 0 and ((inter / len(ta | tb)) >= 0.45 or (inter / min(len(ta), len(tb))) >= 0.65)

def auroc_mw(s, y):
    s = np.asarray(s, float); y = np.asarray(y, int)
    pos = s[y == 1]; neg = s[y == 0]
    if not len(pos) or not len(neg): return None
    order = np.argsort(s); ranks = np.empty_like(order, float); i = 0; n = len(s)
    while i < n:
        j = i
        while j + 1 < n and s[order[j+1]] == s[order[i]]: j += 1
        r = 0.5*(i+j)+1.0
        for k in range(i, j+1): ranks[order[k]] = r
        i = j + 1
    return float((ranks[y == 1].sum() - len(pos)*(len(pos)+1)/2.0) / (len(pos)*len(neg)))

def boot_auroc(s, y, n_boot=1000, seed=42):
    rng = np.random.default_rng(seed)
    s = np.asarray(s, float); y = np.asarray(y, int)
    b0 = auroc_mw(s, y)
    if b0 is None: return None, [None, None]
    vals = []
    for _ in range(n_boot):
        idx = rng.integers(0, len(s), size=len(s))
        if y[idx].sum() in (0, len(s)): continue
        vals.append(auroc_mw(s[idx], y[idx]))
    lo, hi = np.percentile(vals, [2.5, 97.5])
    return round(b0, 4), [round(float(lo), 4), round(float(hi), 4)]

def cv_logreg(X_raw, y, n_folds=5, seed=42):
    rng = np.random.default_rng(seed)
    pos = np.where(y == 1)[0]; neg = np.where(y == 0)[0]
    rng.shuffle(pos); rng.shuffle(neg)
    folds = [[] for _ in range(n_folds)]
    for i, ix in enumerate(pos): folds[i % n_folds].append(ix)
    for i, ix in enumerate(neg): folds[i % n_folds].append(ix)
    oof = np.zeros(len(y), float)
    for f in range(n_folds):
        te = np.array(folds[f], int); tr = np.array([ix for k in range(n_folds) if k != f for ix in folds[k]], int)
        mu = X_raw[tr].mean(0); sd = X_raw[tr].std(0); sd[sd < 1e-8] = 1.0
        Xtr = (X_raw[tr]-mu)/sd; Xte = (X_raw[te]-mu)/sd
        w = np.zeros(Xtr.shape[1]); b = 0.0
        for _ in range(400):
            p = 1/(1+np.exp(-np.clip(Xtr @ w + b, -30, 30)))
            w -= 0.25*((Xtr.T @ (p-y[tr]))/len(tr) + 2*w/len(tr))
            b -= 0.25*float(np.mean(p-y[tr]))
        oof[te] = 1/(1+np.exp(-np.clip(Xte @ w + b, -30, 30)))
    return boot_auroc(oof, y)

# Build GT with overlay for error labeling + clean GT for canonical recall
ov_map = defaultdict(list)
for a in OVERLAY.get('additions', []): ov_map[a['frameId']].append(a['proposed_item'])
gt_info = {}
for im in MANIFEST['images']:
    fid = im['image_id']
    if fid == 'FRG_11': continue
    rows = []
    for it in im['items']:
        fn = it['food_name']
        if 'unidentified' in fn.lower(): continue
        aliases = [fn] + (it.get('accepted_aliases') or [])
        if it.get('type_name'): aliases.append(it['type_name'])
        rows.append({'food_name': fn, 'aliases': aliases})
    gt_info[fid] = {'rows': rows, 'overlay': ov_map[fid], 'video': im.get('source_video',''), 'scene': 'shelf' if str(im.get('environment','')).startswith('supermarket') else 'fridge'}

windows = TEMP['windows']
# Build per-center-item temporal features & promotion sweep
t3, t5, vc, ye, vid_list, sc_list = [], [], [], [], [], []
per_win_items = {}
for fid, w in windows.items():
    info = gt_info[fid]
    f_lists = {k: [x['n'] for x in w['frames'][k]['items']] for k in ('m08','m04','p00','p04','p08')}
    center_objs = w['frames']['p00']['items']
    # Gather union of items across 3f and 5f windows for promotion sweep
    def build_pool(tags):
        pool = []
        for tg in tags:
            for obj in w['frames'][tg]['items']:
                if not any(sem_match(obj['n'], p['n']) for p in pool):
                    cnt = sum(1 for t2 in tags if any(sem_match(obj['n'], x['n']) for x in w['frames'][t2]['items']))
                    pool.append({'n': obj['n'], 'c': obj['c'], 'cnt': cnt})
        return pool
    per_win_items[fid] = {'p1': build_pool(['p00']), 'p3': build_pool(['m04','p00','p04']), 'p5': build_pool(['m08','m04','p00','p04','p08'])}
    for obj in center_objs:
        nm = obj['n']
        c3 = sum(1 for k in ('m04','p00','p04') if any(sem_match(nm, x) for x in f_lists[k]))
        c5 = sum(1 for k in ('m08','m04','p00','p04','p08') if any(sem_match(nm, x) for x in f_lists[k]))
        ok = any(any(sem_match(nm, a) for a in r['aliases']) for r in info['rows']) or any(sem_match(nm, ov) for ov in info['overlay'])
        t3.append(c3/3.0); t5.append(c5/5.0); vc.append(float(obj['c'])); ye.append(0 if ok else 1)
        vid_list.append(info['video']); sc_list.append(info['scene'])

au_t3, ci_t3 = boot_auroc([-x for x in t3], ye)
au_t5, ci_t5 = boot_auroc([-x for x in t5], ye)
au_vc, ci_vc = boot_auroc([-x for x in vc], ye)
y_arr = np.array(ye, int)
au_cv3, ci_cv3 = cv_logreg(np.column_stack([[-x for x in t3], [-x for x in vc]]), y_arr)
au_cv5, ci_cv5 = cv_logreg(np.column_stack([[-x for x in t5], [-x for x in vc]]), y_arr)

# Promotion rule sweep: >=k of n
promo = {}
for label, key, k_min in [('1_of_1 (single)', 'p1', 1), ('1_of_3 (union)', 'p3', 1), ('2_of_3', 'p3', 2), ('3_of_3', 'p3', 3), ('1_of_5 (union)', 'p5', 1), ('2_of_5', 'p5', 2), ('3_of_5', 'p5', 3), ('4_of_5', 'p5', 4)]:
    by_vid = defaultdict(lambda: {'hits': 0, 'gt': 0, 'preds': 0, 'tp_preds': 0})
    by_sc = defaultdict(lambda: {'hits': 0, 'gt': 0, 'preds': 0, 'tp_preds': 0})
    for fid, info in gt_info.items():
        if fid not in per_win_items: continue
        kept = [x['n'] for x in per_win_items[fid][key] if x['cnt'] >= k_min]
        hits = sum(1 for r in info['rows'] if any(any(sem_match(p, a) for a in r['aliases']) for p in kept))
        tp_p = sum(1 for p in kept if any(any(sem_match(p, a) for a in r['aliases']) for r in info['rows']) or any(sem_match(p, ov) for ov in info['overlay']))
        for d, kname in ((by_vid, info['video']), (by_sc, info['scene'])):
            d[kname]['hits'] += hits; d[kname]['gt'] += len(info['rows'])
            d[kname]['preds'] += len(kept); d[kname]['tp_preds'] += tp_p
    promo[label] = {
        'by_video': {k: {**v, 'recall': round(v['hits']/v['gt'], 4), 'prec_incl_ov': round(v['tp_preds']/v['preds'], 4) if v['preds'] else 0} for k, v in sorted(by_vid.items())},
        'by_scene': {k: {**v, 'recall': round(v['hits']/v['gt'], 4), 'prec_incl_ov': round(v['tp_preds']/v['preds'], 4) if v['preds'] else 0} for k, v in sorted(by_sc.items())},
    }

out = {
    'mode': TEMP['mode'], 'windows': len(windows), 'n_center_items': len(ye),
    'auroc': {
        'temporal_3f': [au_t3, ci_t3], 'temporal_5f': [au_t5, ci_t5], 'verb_conf': [au_vc, ci_vc],
        'cv_logreg_3f_plus_conf': [au_cv3, ci_cv3], 'cv_logreg_5f_plus_conf': [au_cv5, ci_cv5],
    },
    'promotion_sweep': promo,
}
json.dump(out, open(os.path.join(OUT_DIR, 'e22_temporal_analysis.json'), 'w'), indent=2)

md = [
    f"# E22 Temporal Agreement — `{TEMP['mode']}` Across All 4 Videos (`25` Windows × `5` Keyframes)",
    '',
    f"- **Items evaluated (`p00` center):** **`N = {len(ye)}`** (`live_food.mp4`, `Bread.mp4`, `Biscuit.mp4`, `Frozen.mp4`).",
    f"- **AUROC (Error vs Correct, 1,000× bootstrap 95% CI):**",
    f"  - `temporal_3f`: **`{au_t3}`** (`{ci_t3}`) · CV `+ verb_conf` = **`{au_cv3}`** (`{ci_cv3}`)",
    f"  - **`temporal_5f`:** **`{au_t5}`** (`{ci_t5}`) · CV `+ verb_conf` = **`{au_cv5}`** (`{ci_cv5}`)",
    f"  - `verb_conf` alone: **`{au_vc}`** (`{ci_vc}`)",
    '',
    '## Promotion Rule Sweep (`seen in >= k of n` for `sessionInventory.ts`)',
    '| Rule | `fridge` Recall / Prec | `shelf` Recall / Prec | `live_food` | `Bread` | `Biscuit` | `Frozen` |',
    '|---|---|---|---|---|---|---|',
]
for lbl, v in promo.items():
    sc = v['by_scene']; vd = v['by_video']
    md.append(f"| **`{lbl}`** | {sc['fridge']['hits']}/{sc['fridge']['gt']} (**{sc['fridge']['recall']*100:.1f}%**) / {sc['fridge']['prec_incl_ov']*100:.1f}% | {sc['shelf']['hits']}/{sc['shelf']['gt']} (**{sc['shelf']['recall']*100:.1f}%**) / {sc['shelf']['prec_incl_ov']*100:.1f}% | {vd['live_food.mp4']['recall']*100:.1f}% | {vd['Bread.mp4']['recall']*100:.1f}% | {vd['Biscuit.mp4']['recall']*100:.1f}% | {vd['Frozen.mp4']['recall']*100:.1f}% |")
open(os.path.join(OUT_DIR, 'e22_temporal_report.md'), 'w').write('\n'.join(md) + '\n')
print('\n'.join(md))
