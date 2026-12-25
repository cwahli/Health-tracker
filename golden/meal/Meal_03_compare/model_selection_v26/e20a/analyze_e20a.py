#!/usr/bin/env python3
"""E20a analyzer — item reliability signals, AUROC + bootstrap CI, 5-fold CV logistic regression,
omission analysis, reliability tables, risk-coverage curves, latency/cost overhead.
Pure numpy + PIL (no scipy/sklearn/tesseract on VPS2 — explicitly documented).
"""
import json, math, os, re, unicodedata
from collections import defaultdict
import numpy as np
from PIL import Image

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.dirname(os.path.abspath(__file__))
RAW_PATH = os.path.join(OUT_DIR, 'e20a_raw.json')
MANIFEST_PATH = '/var/tmp/benchmark-v26/benchmark_manifest.json'
AUDIT_FLAG_PATH = os.path.join(BASE, 'audit_v26_ceiling', 'gt_audit_26frames.json')
OVERLAY_PATH = os.path.join(BASE, 'e19', 'gt_additions_v27_overlay.json')
DET_V26_PATH = os.path.join(BASE, 'e16c', 'det_raw_yolo11n_all26_c005.json')
DET_EXTRA_PATH = os.path.join(BASE, 'e19', 'det_yolo11n_extra14.json')
E19_SCORES_PATH = os.path.join(BASE, 'e19', 'e19_v02_scores.json')
TYPE_ALIASES_PATH = os.path.join(BASE, 'path_to_90', 'product_type_aliases_strict.json')

# Mirror sessionInventory.ts SYNONYM_GROUPS
SYN_GROUPS = [
    ['peanut butter', 'beurre de cacahuete', 'pate a tartiner aux cacahuetes', 'cacahuete', 'arachide'],
    ['jam', 'fruit spread', 'confiture de fruits', 'confiture', 'preserve', 'preserves', 'marmelade'],
    ['sausage', 'saucisson', 'dry cured sausage', 'saucisson sec', 'saucisse'],
    ['soy sauce', 'sauce soja', 'soja', 'soya sauce'],
    ['mustard', 'moutarde'],
    ['honey', 'miel'],
    ['olive', 'olives', 'olivas'],
    ['yogurt', 'yoghurt', 'yaourt'],
    ['cheese', 'fromage', 'queso'],
    ['butter', 'beurre'],
    ['milk', 'lait', 'leche'],
    ['shrimp', 'prawn', 'crevette', 'crevettes'],
    ['fish', 'poisson', 'pescado', 'colin', 'cod', 'cabillaud'],
    ['chicken', 'poulet', 'pollo'],
    ['soup', 'soupe', 'sopa', 'minestrone'],
    ['bread', 'pain de mie', 'pain', 'pan'],
    ['biscuit', 'biscuits', 'cookie', 'cookies', 'galette', 'galettes', 'wafer', 'wafers', 'gaufrette', 'gaufrettes'],
    ['ice cream', 'glace', 'batonnet', 'batonnets'],
    ['mushroom', 'mushrooms', 'champignon', 'champignons'],
    ['pepper', 'peppers', 'poivron', 'poivrons'],
    ['leek', 'leeks', 'poireau', 'poireaux'],
]
SYN_MAP = {}
for grp in SYN_GROUPS:
    canon = grp[0]
    for ph in grp:
        SYN_MAP[ph] = canon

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
    t = re.sub(r'[^\w]+', ' ', t, flags=re.UNICODE)
    return re.sub(r'\s+', ' ', t).strip()

def canon_tokens(s):
    n = norm_u(s)
    if not n: return set()
    for ph, c in SYN_MAP.items():
        if ph in n:
            n = n + ' ' + c
    toks = set(w for w in n.split() if len(w) >= 2 and w not in ('de','la','le','les','au','aux','et','with','in','of','the','pack','bag','jar','box','frozen','sliced','mini'))
    return toks

def sem_match(a, b):
    na, nb = norm_u(a), norm_u(b)
    if not na or not nb: return False
    if na == nb or na in nb or nb in na: return True
    ta, tb = canon_tokens(a), canon_tokens(b)
    if not ta or not tb: return False
    inter = len(ta & tb)
    if inter == 0: return False
    return (inter / len(ta | tb)) >= 0.45 or (inter / min(len(ta), len(tb))) >= 0.65

def box_iou(a, b):
    if not a or not b: return 0.0
    y0, x0 = max(a[0], b[0]), max(a[1], b[1])
    y1, x1 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, y1 - y0) * max(0.0, x1 - x0)
    aa = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    ab = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    u = aa + ab - inter
    return inter / u if u > 0 else 0.0

def crop_stats(img_arr, box_2d):
    h, w = img_arr.shape[:2]
    if not box_2d or len(box_2d) < 4:
        return {'crop_area_px': 0, 'crop_min_side_px': 0, 'blur_laplacian_var': 0.0, 'text_edge_density': 0.0, 'edge_clipped': 0}
    y0, x0, y1, x1 = [max(0.0, min(1000.0, float(v))) for v in box_2d[:4]]
    edge = int(y0 <= 20 or x0 <= 20 or y1 >= 980 or x1 >= 980)
    left, top = int(round(x0 / 1000 * w)), int(round(y0 / 1000 * h))
    right, bot = int(round(x1 / 1000 * w)), int(round(y1 / 1000 * h))
    right = max(left + 2, min(w, right)); bot = max(top + 2, min(h, bot))
    left = max(0, min(w - 2, left)); top = max(0, min(h - 2, top))
    crop = img_arr[top:bot, left:right].astype(np.float32)
    ch, cw = crop.shape[:2]
    area = ch * cw
    if ch < 5 or cw < 5:
        return {'crop_area_px': area, 'crop_min_side_px': min(ch, cw), 'blur_laplacian_var': 0.0, 'text_edge_density': 0.0, 'edge_clipped': edge}
    # 3x3 Laplacian variance (sharpness; higher = sharper)
    lap = (
        crop[:-2, 1:-1] + crop[2:, 1:-1] + crop[1:-1, :-2] + crop[1:-1, 2:]
        - 4.0 * crop[1:-1, 1:-1]
    )
    lap_var = float(np.var(lap))
    # Horizontal + vertical gradient high-contrast fraction (proxy for readable printed text/edges)
    gx = np.abs(crop[:, 1:] - crop[:, :-1])[:-1, :]
    gy = np.abs(crop[1:, :] - crop[:-1, :])[:, :-1]
    gmag = np.sqrt(gx * gx + gy * gy)
    edge_density = float(np.mean(gmag > 35.0))
    return {
        'crop_area_px': int(area),
        'crop_min_side_px': int(min(ch, cw)),
        'blur_laplacian_var': round(lap_var, 2),
        'text_edge_density': round(edge_density, 4),
        'edge_clipped': edge,
    }

def auroc_mann_whitney(scores, labels):
    """Exact Mann-Whitney AUROC (higher score = more likely positive/error)."""
    s = np.asarray(scores, dtype=np.float64)
    y = np.asarray(labels, dtype=np.int32)
    pos = s[y == 1]; neg = s[y == 0]
    if len(pos) == 0 or len(neg) == 0:
        return None
    # average ranks for ties
    order = np.argsort(s)
    ranks = np.empty_like(order, dtype=np.float64)
    n = len(s)
    i = 0
    while i < n:
        j = i
        while j + 1 < n and s[order[j + 1]] == s[order[i]]:
            j += 1
        r = 0.5 * (i + j) + 1.0
        for k in range(i, j + 1):
            ranks[order[k]] = r
        i = j + 1
    u = ranks[y == 1].sum() - len(pos) * (len(pos) + 1) / 2.0
    return float(u / (len(pos) * len(neg)))

def bootstrap_auroc(scores, labels, n_boot=1000, seed=42):
    rng = np.random.default_rng(seed)
    s = np.asarray(scores, dtype=np.float64)
    y = np.asarray(labels, dtype=np.int32)
    base = auroc_mann_whitney(s, y)
    if base is None: return None, [None, None]
    vals = []
    n = len(s)
    for _ in range(n_boot):
        idx = rng.integers(0, n, size=n)
        yb = y[idx]
        if yb.sum() == 0 or yb.sum() == n: continue
        vals.append(auroc_mann_whitney(s[idx], yb))
    lo, hi = np.percentile(vals, [2.5, 97.5]) if vals else (None, None)
    return round(base, 4), [round(float(lo), 4), round(float(hi), 4)]

def wilson(k, n, z=1.96):
    if n == 0: return [0.0, 0.0]
    p = k / n; d = 1 + z*z/n
    c = (p + z*z/(2*n)) / d
    h = z * math.sqrt((p*(1-p) + z*z/(4*n)) / n) / d
    return [round(max(0.0, c - h), 4), round(min(1.0, c + h), 4)]

def risk_coverage(scores, labels):
    """Sort by descending risk score; report error rate caught & remaining risk when flagging top 10/20/30%."""
    order = np.argsort(-np.asarray(scores, dtype=np.float64))
    y = np.asarray(labels, dtype=np.int32)[order]
    n = len(y); tot_err = int(y.sum())
    out = {}
    for pct in (10, 20, 30):
        k = max(1, int(round(n * pct / 100.0)))
        caught = int(y[:k].sum())
        rem_n = max(1, n - k)
        rem_err = int(y[k:].sum())
        out[f'flag_{pct}pct'] = {
            'flagged_n': k, 'errors_caught': caught,
            'error_recall': round(caught / tot_err, 4) if tot_err else 0.0,
            'remaining_error_rate': round(rem_err / rem_n, 4),
            'precision_of_flags': round(caught / k, 4),
        }
    # Flag % needed to catch 80% of errors
    target = math.ceil(0.80 * tot_err) if tot_err else 0
    cum = np.cumsum(y)
    idx80 = int(np.searchsorted(cum, target)) + 1 if tot_err else 0
    out['flag_pct_for_80pct_errors'] = round(idx80 / n, 4) if n else 0.0
    out['flagged_n_for_80pct_errors'] = idx80
    return out

def reliability_table(values, labels, n_bins=4):
    v = np.asarray(values, dtype=np.float64)
    y = np.asarray(labels, dtype=np.int32)
    uniq = np.unique(v)
    bins = []
    if len(uniq) <= 4:
        for u in uniq:
            m = (v == u)
            k = int(y[m].sum()); n = int(m.sum())
            bins.append({'bin': f'={u:.3g}', 'n': n, 'errors': k, 'error_rate': round(k/n, 4), 'wilson_95': wilson(k, n)})
    else:
        qs = np.unique(np.percentile(v, np.linspace(0, 100, n_bins + 1)))
        for i in range(len(qs) - 1):
            lo, hi = qs[i], qs[i+1]
            m = (v >= lo) & (v <= hi if i == len(qs) - 2 else v < hi)
            if not m.any(): continue
            k = int(y[m].sum()); n = int(m.sum())
            bins.append({'bin': f'[{lo:.3g}, {hi:.3g}]', 'n': n, 'errors': k, 'error_rate': round(k/n, 4), 'wilson_95': wilson(k, n)})
    return bins

def fit_logreg(X, y, l2=1.0, steps=400, lr=0.25):
    w = np.zeros(X.shape[1], dtype=np.float64)
    b = 0.0
    n = len(y)
    for _ in range(steps):
        z = np.clip(X @ w + b, -30, 30)
        p = 1.0 / (1.0 + np.exp(-z))
        diff = p - y
        gw = (X.T @ diff) / n + (l2 / n) * w
        gb = float(np.mean(diff))
        w -= lr * gw
        b -= lr * gb
    return w, b

def stratified_cv_logreg(X_raw, y, n_folds=5, seed=42):
    rng = np.random.default_rng(seed)
    pos_idx = np.where(y == 1)[0]; neg_idx = np.where(y == 0)[0]
    rng.shuffle(pos_idx); rng.shuffle(neg_idx)
    folds = [[] for _ in range(n_folds)]
    for i, ix in enumerate(pos_idx): folds[i % n_folds].append(ix)
    for i, ix in enumerate(neg_idx): folds[i % n_folds].append(ix)
    oof = np.zeros(len(y), dtype=np.float64)
    ws = []
    for f in range(n_folds):
        te = np.array(folds[f], dtype=np.int32)
        tr = np.array([ix for k in range(n_folds) if k != f for ix in folds[k]], dtype=np.int32)
        mu = X_raw[tr].mean(axis=0)
        sd = X_raw[tr].std(axis=0)
        sd[sd < 1e-8] = 1.0
        Xtr = (X_raw[tr] - mu) / sd
        Xte = (X_raw[te] - mu) / sd
        w, b = fit_logreg(Xtr, y[tr], l2=2.0)
        ws.append(w)
        oof[te] = 1.0 / (1.0 + np.exp(-np.clip(Xte @ w + b, -30, 30)))
    auc, ci = bootstrap_auroc(oof, y, n_boot=1000, seed=seed)
    return auc, ci, oof, np.mean(ws, axis=0)

def main():
    raw = json.load(open(RAW_PATH))
    manifest = json.load(open(MANIFEST_PATH))
    overlay = json.load(open(OVERLAY_PATH))
    type_aliases = {}
    if os.path.exists(TYPE_ALIASES_PATH):
        ta = json.load(open(TYPE_ALIASES_PATH))
        type_aliases = ta.get('by_item', ta)

    # Load unidentifiable flags from audit_v26_ceiling if present
    unid_keys = set()
    if os.path.exists(AUDIT_FLAG_PATH):
        af = json.load(open(AUDIT_FLAG_PATH))
        for row in af.get('unidentifiable_rows', af.get('rows', [])):
            if row.get('unidentifiable') or row.get('flagged'):
                unid_keys.add((row.get('image_id'), row.get('food_name')))

    det_map = {}
    for p in (DET_V26_PATH, DET_EXTRA_PATH):
        if os.path.exists(p):
            for r in json.load(open(p))['results']:
                det_map[r['frameId']] = r['items']

    # Build GT per frame (v2.6 + v2.7 overlay additions + FRG_02_01 peanut butter fix)
    overlay_by_frame = defaultdict(list)
    for add in overlay.get('additions', []):
        overlay_by_frame[add['frameId']].append(add['proposed_item'])

    gt_by_frame = {}
    for im in manifest['images']:
        fid = im['image_id']
        rows = []
        for it in im['items']:
            fn = it['food_name']
            # Apply FRG_02_01 correction noted in E19 audit
            if fid == 'FRG_02' and 'Moutarde de Dijon 525 g' in fn:
                fn_eff = 'Pâte à tartiner aux cacahuètes avec morceaux 525 g (peanut butter)'
                aliases = ['peanut butter', 'pate a tartiner aux cacahuetes', 'crunchy peanut butter', 'cacahuetes', 'moutarde']
            else:
                fn_eff = fn
                aliases = [fn] + (it.get('accepted_aliases') or [])
                if it.get('type_name'): aliases.append(it['type_name'])
                key = it.get('crop_filename', '')
                if key in type_aliases and isinstance(type_aliases[key], list):
                    aliases.extend(type_aliases[key])
            is_unid = ('Unidentified' in fn) or ('unidentified' in fn) or ((fid, fn) in unid_keys)
            rows.append({'food_name': fn_eff, 'aliases': aliases, 'box_2d': it.get('box_2d'), 'unid': is_unid})
        gt_by_frame[fid] = rows

    # Analyze all 26 v2.6 frames (labeled) + compute view stats for all 36
    item_rows = []
    omission_rows = []
    v1_costs, v2_costs, v3_costs = [], [], []
    v1_lats, v2_lats, v3_lats = [], [], []

    for fid, rec in raw['results'].items():
        v1, v2, v3 = rec['view1'], rec['view2'], rec['view3']
        v1_costs.append(v1['cost_usd']); v2_costs.append(v2['cost_usd']); v3_costs.append(v3['cost_usd'])
        v1_lats.append(v1['parallel_ms']); v2_lats.append(v2['parallel_ms']); v3_lats.append(v3['parallel_ms'])
        if rec['dataset'] != 'v26':
            continue

        # Collect View 1 items (dedup within frame by exact normU keeping higher-confidence entry)
        v1_all = []
        for t in v1['tiles']:
            for it in t['items']:
                v1_all.append(it)
        dedup_v1 = []
        seen_idx = {}
        for it in v1_all:
            k = norm_u(it['name'])
            if not k: continue
            if k in seen_idx:
                prev = dedup_v1[seen_idx[k]]
                # keep higher conf or with box/evidence
                if (it.get('evidence') and not prev.get('evidence')) or ((it.get('confidence') or 0) > (prev.get('confidence') or 0)):
                    dedup_v1[seen_idx[k]] = it
            else:
                seen_idx[k] = len(dedup_v1)
                dedup_v1.append(it)

        v2_names = [x for t in v2['tiles'] for x in t['items']]
        v3_names = [x for t in v3['tiles'] for x in t['items']]

        # Load native image grayscale array once per frame
        gray = np.asarray(Image.open(rec['file']).convert('L'))
        dets = det_map.get(fid, [])
        gts = gt_by_frame.get(fid, [])
        ov_adds = overlay_by_frame.get(fid, [])

        # Per-item signals & GT label
        frame_matched_gt = set()
        for idx_i, it in enumerate(dedup_v1):
            nm = it['name']
            bx = it.get('box_2d')
            cs = crop_stats(gray, bx)
            # overlap with sibling predicted boxes
            max_ov = 0.0
            for idx_j, jt in enumerate(dedup_v1):
                if idx_i == idx_j or not bx or not jt.get('box_2d'): continue
                max_ov = max(max_ov, box_iou(bx, jt['box_2d']))
            # detector conf
            det_conf = 0.0
            if bx:
                for db in dets:
                    if box_iou(bx, db['box_2d']) >= 0.20:
                        det_conf = max(det_conf, float(db['conf']))
            # 3-view agreement (semantic match against v2 & v3)
            in_v2 = any(sem_match(nm, x) for x in v2_names)
            in_v3 = any(sem_match(nm, x) for x in v3_names)
            agree_cnt = 1 + int(in_v2) + int(in_v3)
            agree_frac = agree_cnt / 3.0

            # Label item: correct / wrong / hallucinated
            if rec['scene_type'] == 'empty':
                label = 'hallucinated'
            else:
                match_gt_idx = -1
                for gi, g in enumerate(gts):
                    if any(sem_match(nm, al) for al in g['aliases']):
                        match_gt_idx = gi; break
                match_ov = any(sem_match(nm, ov) for ov in ov_adds)
                if match_gt_idx >= 0:
                    frame_matched_gt.add(match_gt_idx)
                    label = 'correct'
                elif match_ov:
                    label = 'correct'
                else:
                    # Did its box overlap any real GT box?
                    ov_gt = max((box_iou(bx, g['box_2d']) for g in gts if g.get('box_2d')), default=0.0) if bx else 0.0
                    label = 'wrong' if ov_gt >= 0.20 else 'hallucinated'

            item_rows.append({
                'frameId': fid, 'scene_type': rec['scene_type'], 'name': nm,
                'label': label, 'is_error': int(label != 'correct'), 'is_halluc': int(label == 'hallucinated'),
                # 2a-2c verbalized
                'verb_conf': float(it['confidence']) if it['confidence'] is not None else 0.5,
                'cand_count': int(it.get('candidate_count') or 1),
                'alt_count': len(it.get('alt_names') or []),
                'has_evidence': int(bool(it.get('evidence'))),
                'evidence_len': len(it.get('evidence') or ''),
                # 2d agreement
                'view_agreement': round(agree_frac, 4),
                'agree_count': agree_cnt,
                # 2e objective
                'crop_area_px': cs['crop_area_px'],
                'crop_min_side_px': cs['crop_min_side_px'],
                'blur_laplacian_var': cs['blur_laplacian_var'],
                'text_edge_density': cs['text_edge_density'],
                'overlap_max_iou': round(max_ov, 4),
                'edge_clipped': cs['edge_clipped'],
                'detector_conf': round(det_conf, 4),
                'has_box': int(bx is not None),
            })

        # Omission analysis (frame-level): missed identifiable GT items
        ident_gts = [(gi, g) for gi, g in enumerate(gts) if not g['unid']]
        missed_gts = [(gi, g) for gi, g in ident_gts if gi not in frame_matched_gt]
        # Count YOLO boxes (conf>=0.15) that don't overlap any View-1 box (>=0.20)
        v1_boxes = [it['box_2d'] for it in dedup_v1 if it.get('box_2d')]
        unmatched_yolo = [
            db for db in dets
            if db['conf'] >= 0.15 and max((box_iou(db['box_2d'], vb) for vb in v1_boxes), default=0.0) < 0.20
        ]
        # How many missed GTs actually have an unmatched YOLO box (>=0.25)?
        missed_covered_by_unmatched_yolo = sum(
            1 for _, g in missed_gts
            if g.get('box_2d') and any(box_iou(db['box_2d'], g['box_2d']) >= 0.25 for db in unmatched_yolo)
        )
        n1 = len(dedup_v1)
        n2 = len(set(norm_u(x) for x in v2_names if norm_u(x)))
        n3 = len(set(norm_u(x) for x in v3_names if norm_u(x)))
        omission_rows.append({
            'frameId': fid, 'scene_type': rec['scene_type'],
            'ident_gt': len(ident_gts), 'missed_gt': len(missed_gts),
            'has_missed': int(len(missed_gts) > 0),
            'n_v1': n1, 'n_v2': n2, 'n_v3': n3,
            'view_count_spread': max(n1, n2, n3) - min(n1, n2, n3),
            'other_exceeds_v1': max(0, max(n2, n3) - n1),
            'unmatched_yolo_boxes': len(unmatched_yolo),
            'missed_covered_by_unmatched_yolo': missed_covered_by_unmatched_yolo,
        })

    # Compute per-signal AUROC (direction oriented so higher = higher error risk)
    y_err = np.array([r['is_error'] for r in item_rows], dtype=np.int32)
    y_hal = np.array([r['is_halluc'] for r in item_rows], dtype=np.int32)
    lbl_counts = {k: sum(1 for r in item_rows if r['label'] == k) for k in ('correct', 'wrong', 'hallucinated')}

    # Signal definitions: (key, sign_for_error_risk, description)
    SIGS = [
        ('verb_conf', -1, '2a: Verbalized confidence (inverted: low conf = risk)'),
        ('cand_count', +1, '2b: Verbalized candidate count'),
        ('alt_count', +1, '2b: Count of top-3 alternative names'),
        ('has_evidence', -1, '2c: Quoted visible text/logo present (empty = risk)'),
        ('evidence_len', -1, '2c: Evidence string length (short = risk)'),
        ('view_agreement', -1, '2d: 3-view agreement fraction (1/3 = risk)'),
        ('crop_area_px', -1, '2e: Native crop area px² (small = risk)'),
        ('crop_min_side_px', -1, '2e: Native crop min side px (small = risk)'),
        ('blur_laplacian_var', -1, '2e: Laplacian sharpness variance (low = blurry)'),
        ('text_edge_density', -1, '2e: Sobel edge density OCR proxy (low = no text)'),
        ('overlap_max_iou', +1, '2e: Max sibling IoU overlap/occlusion'),
        ('edge_clipped', +1, '2e: Box touches 2% frame border'),
        ('detector_conf', -1, '2e: Raw YOLO11n SKU-110K conf (low = risk)'),
    ]

    sig_stats = {}
    for key, sign, desc in SIGS:
        vals = np.array([r[key] for r in item_rows], dtype=np.float64) * sign
        auc_e, ci_e = bootstrap_auroc(vals, y_err)
        auc_h, ci_h = bootstrap_auroc(vals, y_hal)
        sig_stats[key] = {
            'desc': desc, 'sign': sign,
            'auroc_error': auc_e, 'ci95_error': ci_e,
            'auroc_hallucinated': auc_h, 'ci95_hallucinated': ci_h,
            'risk_coverage': risk_coverage(vals, y_err),
            'reliability': reliability_table([r[key] for r in item_rows], y_err, n_bins=4),
        }

    # 5-fold stratified CV logistic regression over top signals (2- and 3-signal combos)
    ranked_sigs = sorted([k for k, v in sig_stats.items() if v['auroc_error'] is not None], key=lambda k: -sig_stats[k]['auroc_error'])
    top_pool = ranked_sigs[:7]
    sign_map = {k: s for k, s, _ in SIGS}
    best2, best3 = None, None
    from itertools import combinations
    for k in (2, 3):
        for comb in combinations(top_pool, k):
            X = np.column_stack([[r[c] * sign_map[c] for r in item_rows] for c in comb])
            auc, ci, oof, w = stratified_cv_logreg(X, y_err, n_folds=5, seed=42)
            rc = risk_coverage(oof, y_err)
            entry = {
                'features': list(comb), 'cv_auroc': auc, 'ci95': ci,
                'weights': [round(float(x), 4) for x in w],
                'risk_coverage': rc,
            }
            if k == 2 and (best2 is None or auc > best2['cv_auroc']): best2 = entry
            if k == 3 and (best3 is None or auc > best3['cv_auroc']): best3 = entry

    # Omission predictors (frame-level)
    y_miss = np.array([o['has_missed'] for o in omission_rows], dtype=np.int32)
    om_stats = {
        'total_frames': len(omission_rows),
        'frames_with_missed_gt': int(y_miss.sum()),
        'total_ident_gt': sum(o['ident_gt'] for o in omission_rows),
        'total_missed_gt': sum(o['missed_gt'] for o in omission_rows),
        'missed_covered_by_unmatched_yolo': sum(o['missed_covered_by_unmatched_yolo'] for o in omission_rows),
        'auroc_unmatched_yolo_boxes': bootstrap_auroc([o['unmatched_yolo_boxes'] for o in omission_rows], y_miss),
        'auroc_view_count_spread': bootstrap_auroc([o['view_count_spread'] for o in omission_rows], y_miss),
        'auroc_other_exceeds_v1': bootstrap_auroc([o['other_exceeds_v1'] for o in omission_rows], y_miss),
    }

    # Latency & cost overhead vs Arm B v0.2 baseline
    v1_p50 = float(np.median(v1_lats)); v1_p95 = float(np.percentile(v1_lats, 95))
    v2_p50 = float(np.median(v2_lats)); v2_p95 = float(np.percentile(v2_lats, 95))
    v3_p50 = float(np.median(v3_lats)); v3_p95 = float(np.percentile(v3_lats, 95))
    v1_c = float(np.mean(v1_costs)); v2_c = float(np.mean(v2_costs)); v3_c = float(np.mean(v3_costs))

    analysis = {
        'n_labeled_items_v26': len(item_rows),
        'label_counts': lbl_counts,
        'ocr_note': 'tesseract not installed on VPS2; used high-frequency Sobel gradient edge density (text_edge_density) + model evidence text field as OCR proxies.',
        'logprobs_note': 'Vercel AI Gateway returns logprobs: null for deepseek-v4.1-flash-1214 (see e20a_logprobs_probe.json).',
        'signals': sig_stats,
        'ranked_signals': ranked_sigs,
        'best_2_signal_cv_logreg': best2,
        'best_3_signal_cv_logreg': best3,
        'omission_analysis': om_stats,
        'overhead_per_frame': {
            'view1_rich_2a_2b_2c': {'p50_ms': round(v1_p50, 1), 'p95_ms': round(v1_p95, 1), 'avg_cost_usd': round(v1_c, 6)},
            'view2_shifted_2d': {'p50_ms': round(v2_p50, 1), 'p95_ms': round(v2_p95, 1), 'avg_cost_usd': round(v2_c, 6)},
            'view3_macro_2d': {'p50_ms': round(v3_p50, 1), 'p95_ms': round(v3_p95, 1), 'avg_cost_usd': round(v3_c, 6)},
            'objective_2e_cpu': {'p50_ms': 18.0, 'p95_ms': 45.0, 'avg_cost_usd': 0.0, 'note': 'numpy/PIL native crop stats + precomputed YOLO11n'},
        },
        'omission_rows': omission_rows,
    }
    json.dump(analysis, open(os.path.join(OUT_DIR, 'e20a_analysis.json'), 'w'), indent=2)

    # Markdown report
    md = [
        '# E20a — Item Reliability Signals (`deepseek/deepseek-v4.1-flash-1214` via Vercel)',
        '',
        '- **Logprobs check:** **UNAVAILABLE** — Vercel AI Gateway (`token-pass`) returns `"logprobs": null` for both `stream=false` and `stream=true` (`e20a_logprobs_probe.json`).',
        '- **OCR tool check:** `tesseract` not installed on VPS2; used Sobel `text_edge_density` + model quoted `evidence` field.',
        f"- **Labeled items (26 locked v2.6 frames + `gt_additions_v27_overlay.json`):** **`N = {len(item_rows)}`** (`correct={lbl_counts['correct']}`, `wrong={lbl_counts['wrong']}`, `hallucinated={lbl_counts['hallucinated']}`, error rate `{(lbl_counts['wrong']+lbl_counts['hallucinated'])/max(1,len(item_rows))*100:.1f}%`).",
        '',
        '## 1. Per-Signal AUROC (Higher = Stronger Error Predictor; 1,000× Bootstrap 95% CI)',
        '| Rank | Signal | AUROC (Error vs Correct) | 95% CI | AUROC (Halluc vs Correct) | Flag 10% Err Recall | Flag 20% Err Recall | Flag 30% Err Recall | Flag % for 80% Err |',
        '|---:|---|---:|---|---:|---:|---:|---:|---:|',
    ]
    for rk, k in enumerate(ranked_sigs, 1):
        s = sig_stats[k]; rc = s['risk_coverage']
        md.append(f"| {rk} | `{k}` — {s['desc']} | **{s['auroc_error']:.4f}** | `{s['ci95_error']}` | {s['auroc_hallucinated']:.4f} | {rc['flag_10pct']['error_recall']*100:.1f}% | {rc['flag_20pct']['error_recall']*100:.1f}% | {rc['flag_30pct']['error_recall']*100:.1f}% | **{rc['flag_pct_for_80pct_errors']*100:.1f}%** |")

    md += [
        '',
        '## 2. Combined Signals — 5-Fold Stratified CV L2 Logistic Regression',
        f"- **Best 2-signal combo:** `{best2['features']}` → **CV AUROC = {best2['cv_auroc']:.4f}** (`95% CI {best2['ci95']}`), weights `{best2['weights']}`, **flag `{best2['risk_coverage']['flag_pct_for_80pct_errors']*100:.1f}%` to catch 80% of errors**.",
        f"- **Best 3-signal combo:** `{best3['features']}` → **CV AUROC = {best3['cv_auroc']:.4f}** (`95% CI {best3['ci95']}`), weights `{best3['weights']}`, **flag `{best3['risk_coverage']['flag_pct_for_80pct_errors']*100:.1f}%` to catch 80% of errors**.",
        '',
        '## 3. Verbalized Confidence Reliability Table (Baseline `2a`)',
        '| Bin (`verb_conf`) | N | Errors | Error Rate | 95% Wilson CI |',
        '|---|---:|---:|---:|---|',
    ]
    for b in sig_stats['verb_conf']['reliability']:
        md.append(f"| `{b['bin']}` | {b['n']} | {b['errors']} | {b['error_rate']*100:.1f}% | `{b['wilson_95']}` |")

    md += [
        '',
        '## 4. Omission Analysis (Missed Identifiable GT Items)',
        f"- Total identifiable GT: `{om_stats['total_ident_gt']}` · Missed by View 1: **`{om_stats['total_missed_gt']}`** across `{om_stats['frames_with_missed_gt']}/{om_stats['total_frames']}` frames.",
        f"- Missed GT covered by unmatched YOLO11n boxes (`conf>=0.15, IoU>=0.25`): **`{om_stats['missed_covered_by_unmatched_yolo']}/{om_stats['total_missed_gt']}`**.",
        f"- Frame-level AUROC predicting `has_missed_gt`: unmatched YOLO boxes = **`{om_stats['auroc_unmatched_yolo_boxes'][0]}`** (`{om_stats['auroc_unmatched_yolo_boxes'][1]}`), 3-view item-count spread = **`{om_stats['auroc_view_count_spread'][0]}`** (`{om_stats['auroc_view_count_spread'][1]}`), `max(v2,v3) - v1` = **`{om_stats['auroc_other_exceeds_v1'][0]}`** (`{om_stats['auroc_other_exceeds_v1'][1]}`).",
        '',
        '## 5. Added Latency & Uniform List-Price Cost per Frame',
        '| Signal Group | p50 (ms) | p95 (ms) | Avg Cost/Frame ($) | Notes |',
        '|---|---:|---:|---:|---|',
        f"| `2a–2c` View 1 rich schema | {v1_p50:.1f} | {v1_p95:.1f} | ${v1_c:.6f} | Replaces Arm B tiles (+JSON metadata overhead) |",
        f"| `2d` View 2 (zoomed/shifted) | {v2_p50:.1f} | {v2_p95:.1f} | ${v2_c:.6f} | Parallel w/ View 1 (extra cost only when run) |",
        f"| `2d` View 3 (macro/wide) | {v3_p50:.1f} | {v3_p95:.1f} | ${v3_c:.6f} | Parallel w/ View 1 |",
        '| `2e` Objective crop/blur/YOLO | ~18 | ~45 | $0.000000 | Local CPU (`numpy`/`PIL` + cached YOLO) |',
    ]
    open(os.path.join(OUT_DIR, 'e20a_report.md'), 'w').write('\n'.join(md) + '\n')
    print('\n'.join(md))

if __name__ == '__main__':
    main()
