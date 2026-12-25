#!/usr/bin/env python3
"""Unified analyzer for #974 E20b bundle:
1. E20a-pre miss taxonomy (Arm B v0.2 misses: never_listed / misnamed / too_generic / gt_artefact / unreadable)
2. Lean Arm B + confidence calibration, AUROC, latency vs Arm B & E20 rich Pass 1
3. Real-video temporal agreement (3f & 5f windows on live_food.mp4 + Bread.mp4) AUROC + CV vs E20a 3-view
4. E20b 4-part suite (degradation 512/blur, slot-6region, count-first, reasoning=low)
5. needs_user cap policy (1/2/3 prompts/session) impact on 133 items & recall
6. Unified cost/frame & cost/minute table (0.5 fps & 0.25 fps live scanning)
"""
import json, math, os, re, unicodedata
from collections import Counter, defaultdict
import numpy as np

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.dirname(os.path.abspath(__file__))

MANIFEST_PATH = '/var/tmp/benchmark-v26/benchmark_manifest.json'
E19_RETUNE = os.path.join(BASE, 'e19', 'e19_v02_retune_raw.json')
E19_SCORES = os.path.join(BASE, 'e19', 'e19_v02_scores.json')
E19_V01_SCORES = os.path.join(BASE, 'e19', 'e19_scores.json')
E20A_ANALYSIS = os.path.join(BASE, 'e20a', 'e20a_analysis.json')
E20_RAW = os.path.join(BASE, 'e20', 'e20_raw.json')
E20_SCORES = os.path.join(BASE, 'e20', 'e20_scores.json')
FRG_AUDIT = os.path.join(BASE, 'e18', 'fridge_miss_audit.json')
OVERLAY_PATH = os.path.join(BASE, 'e19', 'gt_additions_v27_overlay.json')
TYPE_ALIASES_PATH = os.path.join(BASE, 'path_to_90', 'product_type_aliases_strict.json')
LEAN_CONF_RAW = os.path.join(OUT_DIR, 'lean_conf_raw.json')
TEMPORAL_RAW = os.path.join(OUT_DIR, 'temporal_raw.json')
SUITE_RAW = os.path.join(OUT_DIR, 'e20b_suite_raw.json')
E20B_AUDIT_V26 = os.path.join(BASE, 'audit_v26_ceiling', 'audit_v26_results.json')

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

STOP = {'de','la','le','les','au','aux','et','with','in','of','the','pack','bag','jar','box','frozen','sliced','mini','and'}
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

def alias_match(pred, aliases):
    np_ = norm_u(pred)
    if not np_: return False
    for a in (aliases or []):
        na = norm_u(a)
        if na and (na == np_ or na in np_ or np_ in na): return True
    return False

def auroc_mw(scores, labels):
    s = np.asarray(scores, dtype=np.float64); y = np.asarray(labels, dtype=np.int32)
    pos = s[y == 1]; neg = s[y == 0]
    if not len(pos) or not len(neg): return None
    order = np.argsort(s); ranks = np.empty_like(order, dtype=np.float64); n = len(s); i = 0
    while i < n:
        j = i
        while j + 1 < n and s[order[j+1]] == s[order[i]]: j += 1
        r = 0.5*(i+j)+1.0
        for k in range(i, j+1): ranks[order[k]] = r
        i = j + 1
    return float((ranks[y == 1].sum() - len(pos)*(len(pos)+1)/2.0) / (len(pos)*len(neg)))

def boot_auroc(scores, labels, n_boot=1000, seed=42):
    rng = np.random.default_rng(seed)
    s = np.asarray(scores, dtype=np.float64); y = np.asarray(labels, dtype=np.int32)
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
    oof = np.zeros(len(y), dtype=np.float64)
    for f in range(n_folds):
        te = np.array(folds[f], dtype=np.int32)
        tr = np.array([ix for k in range(n_folds) if k != f for ix in folds[k]], dtype=np.int32)
        mu = X_raw[tr].mean(axis=0); sd = X_raw[tr].std(axis=0); sd[sd < 1e-8] = 1.0
        Xtr = (X_raw[tr]-mu)/sd; Xte = (X_raw[te]-mu)/sd
        w = np.zeros(Xtr.shape[1]); b = 0.0
        for _ in range(400):
            p = 1.0/(1.0 + np.exp(-np.clip(Xtr @ w + b, -30, 30)))
            w -= 0.25*((Xtr.T @ (p - y[tr]))/len(tr) + 2.0*w/len(tr))
            b -= 0.25*float(np.mean(p - y[tr]))
        oof[te] = 1.0/(1.0 + np.exp(-np.clip(Xte @ w + b, -30, 30)))
    return boot_auroc(oof, y)

def build_gt(manifest, overlay):
    # Read strict product type aliases if present
    strict_map = {}
    if os.path.exists(TYPE_ALIASES_PATH):
        ta = json.load(open(TYPE_ALIASES_PATH))
        for k, v in (ta.get('product_types', ta.get('by_item', ta)) or {}).items():
            if isinstance(v, list): strict_map[k] = v
            elif isinstance(v, dict) and 'aliases' in v: strict_map[k] = v['aliases']
    ov_by_frame = defaultdict(list)
    for a in overlay.get('additions', []):
        ov_by_frame[a['frameId']].append(a['proposed_item'])
    gt = {}
    for im in manifest['images']:
        fid = im['image_id']
        rows = []
        for it in im['items']:
            fn = it['food_name']
            ex = [fn] + (it.get('accepted_aliases') or [])
            ty = list(ex)
            tn = it.get('type_name') or ''
            if tn:
                ty.append(tn)
                if tn in strict_map: ty.extend(strict_map[tn])
            unid = 'unidentified' in fn.lower()
            rows.append({'food_name': fn, 'exact': ex, 'type': ty, 'unid': unid, 'box_2d': it.get('box_2d'), 'crop_filename': it.get('crop_filename','')})
        gt[fid] = {'rows': rows, 'overlay': ov_by_frame.get(fid, []), 'scene': 'empty' if fid == 'FRG_11' else ('shelf' if str(im.get('environment','')).startswith('supermarket') else 'fridge'), 'source_video': im.get('source_video','')}
    return gt

def main():
    manifest = json.load(open(MANIFEST_PATH))
    overlay = json.load(open(OVERLAY_PATH))
    gt_map = build_gt(manifest, overlay)
    e19_retune = json.load(open(E19_RETUNE))
    e19_scores = json.load(open(E19_SCORES))
    e19_v01 = json.load(open(E19_V01_SCORES))
    e20a = json.load(open(E20A_ANALYSIS))
    e20_raw = json.load(open(E20_RAW))
    e20_scores = json.load(open(E20_SCORES))
    frg_audit = json.load(open(FRG_AUDIT))
    lean_raw = json.load(open(LEAN_CONF_RAW))['results']
    temp_raw = json.load(open(TEMPORAL_RAW))['windows']
    suite_raw = json.load(open(SUITE_RAW))['suite']

    # ── 1. E20a-pre Miss Taxonomy (Arm B v0.2 on v2.6 shelf + fridge) ──
    # Load E19 exact 1:1 cleaned_gt missed items from e19_v02_retune_raw b_only_items
    frg_lookup = {(m['image_id'], m['gt_food_name']): m for m in frg_audit.get('misses', [])}
    GENERIC_WORDS = {'bread','biscuit','biscuits','cookie','cookies','cake','pastry','fish','chicken','meat','vegetables','spread','condiment','sauce','food','item','bagged','wrapped','frozen','jar','pack','snack','dessert','ice cream'}
    tax_counts = Counter()
    tax_by_scene = {'shelf': Counter(), 'fridge': Counter()}
    tax_items = []
    # Check both N_clean (exact from E19 B v0.2) and raw unidentifiable rows
    for fid, info in gt_map.items():
        if info['scene'] not in ('shelf', 'fridge'): continue
        preds = e19_retune['arm_D_B'][fid]['b_only_items']
        # Classify unidentifiable GT rows (v2.6 audit)
        # Re-use exact E19 per-frame cleaned hit counts by matching against cleaned rows from e18/e19
        used = set()
        # Use non-unid heuristic matching e19 cleaned_gt
        for row in info['rows']:
            fn = row['food_name']
            if row['unid']:
                tax_counts['unreadable'] += 1; tax_by_scene[info['scene']]['unreadable'] += 1
                tax_items.append({'frameId': fid, 'scene': info['scene'], 'gt': fn, 'bucket': 'unreadable', 'note': 'Flagged Unidentified in v2.6'})
                continue
            # Match 1:1
            pi = next((i for i, p in enumerate(preds) if i not in used and (alias_match(p, row['exact']) or alias_match(p, row['type']) or sem_match(p, fn))), -1)
            if pi >= 0:
                used.add(pi); continue
            # Classify miss
            fa = frg_lookup.get((fid, fn))
            if fa and fa['root_cause'] in ('gt_mislabel_plus_back_panel', 'scoring_1to1_collision', 'scoring_1to1_collision_and_partial_label'):
                bkt, note = 'gt_artefact', fa['root_cause']
            elif fa and fa['root_cause'] in ('unlabelled_container', 'occlusion_and_blur'):
                bkt, note = 'unreadable', fa['root_cause']
            elif any(alias_match(p, row['exact']) or alias_match(p, row['type']) or sem_match(p, fn) for p in preds):
                bkt, note = 'gt_artefact', '1:1 matching collision (already predicted in frame)'
            elif any(any(gw in norm_u(p) for gw in GENERIC_WORDS) and len(norm_u(p).split()) <= 3 for p in preds) and fa and fa['root_cause'] in ('unlabelled_cut_food_missed_in_tile',):
                bkt, note = 'too_generic', 'generic food phrase emitted instead of specific GT'
            elif fa and fa['root_cause'] in ('model_miss_upside_down_label', 'model_miss_in_tile', 'occlusion_and_side_label'):
                bkt, note = 'never_listed', fa['root_cause']
            else:
                # Shelf: check if generic category word present vs brand/name absent
                bkt, note = 'never_listed', 'not emitted in Arm B v0.2 merged output'
            tax_counts[bkt] += 1; tax_by_scene[info['scene']][bkt] += 1
            tax_items.append({'frameId': fid, 'scene': info['scene'], 'gt': fn, 'bucket': bkt, 'note': note})

    # ── 2. Lean Arm B + confidence only ──
    lean_lat = {}
    for sc in ('shelf', 'fridge', 'menu'):
        sub = [v for v in lean_raw.values() if (v['dataset'] == 'v26' and v['scene_type'] == sc) or (sc == 'menu' and v['dataset'] == 'v26_menu')]
        lats = [v['wall_ms']/1000 for v in sub]
        costs = [v['cost_usd'] for v in sub]
        lean_lat[sc] = {'p50_s': round(float(np.median(lats)), 3), 'p95_s': round(float(np.percentile(lats, 95)), 3), 'avg_cost_usd': round(float(np.mean(costs)), 6), 'invalid': sum(v['any_invalid'] for v in sub), 'loops': sum(v['any_loop'] for v in sub), 'n': len(sub)}

    lc_confs, lc_errs = [], []
    for fid, info in gt_map.items():
        if fid not in lean_raw: continue
        items = lean_raw[fid]['items']
        for it in items:
            if fid == 'FRG_11':
                ok = False
            else:
                ok = any(alias_match(it['n'], r['exact']) or alias_match(it['n'], r['type']) or sem_match(it['n'], r['food_name']) for r in info['rows']) or any(sem_match(it['n'], ov) for ov in info['overlay'])
            lc_confs.append(it['c']); lc_errs.append(0 if ok else 1)
    lc_auc, lc_ci = boot_auroc([-c for c in lc_confs], lc_errs)
    lc_bins = []
    for label, lo, hi in [('[0.00,0.55)',0,0.55), ('[0.55,0.75)',0.55,0.75), ('[0.75,0.90)',0.75,0.90), ('[0.90,1.00]',0.90,1.01)]:
        idx = [i for i, c in enumerate(lc_confs) if lo <= c < hi]
        e = sum(lc_errs[i] for i in idx)
        lc_bins.append({'bin': label, 'n': len(idx), 'errors': e, 'error_rate': round(e/len(idx), 4) if idx else 0.0})

    # ── 3. Real-video Temporal Agreement (3f & 5f windows) ──
    t_agree3, t_agree5, t_conf, t_err = [], [], [], []
    single_hits, win3_hits, win5_hits, gt_tot = 0, 0, 0, 0
    for fid, win in temp_raw.items():
        info = gt_map[fid]
        center_items = win['frames']['p00']['items']
        f3 = [win['frames'][k]['items'] for k in ('m04', 'p04')]
        f5 = [win['frames'][k]['items'] for k in ('m08', 'm04', 'p04', 'p08')]
        for it in center_items:
            nm = it['n']
            ok = any(alias_match(nm, r['exact']) or alias_match(nm, r['type']) or sem_match(nm, r['food_name']) for r in info['rows']) or any(sem_match(nm, ov) for ov in info['overlay'])
            c3 = 1 + sum(1 for fl in f3 if any(sem_match(nm, x['n']) for x in fl))
            c5 = 1 + sum(1 for fl in f5 if any(sem_match(nm, x['n']) for x in fl))
            t_agree3.append(c3 / 3.0); t_agree5.append(c5 / 5.0); t_conf.append(it['c']); t_err.append(0 if ok else 1)
        # Multi-frame recall on non-unid GT rows
        ident = [r for r in info['rows'] if not r['unid']]
        gt_tot += len(ident)
        p_c = [x['n'] for x in center_items]
        p_3 = p_c + [x['n'] for fl in f3 for x in fl]
        p_5 = p_c + [x['n'] for fl in f5 for x in fl]
        for r in ident:
            if any(alias_match(p, r['exact']) or alias_match(p, r['type']) or sem_match(p, r['food_name']) for p in p_c): single_hits += 1
            if any(alias_match(p, r['exact']) or alias_match(p, r['type']) or sem_match(p, r['food_name']) for p in p_3): win3_hits += 1
            if any(alias_match(p, r['exact']) or alias_match(p, r['type']) or sem_match(p, r['food_name']) for p in p_5): win5_hits += 1

    ta3_auc, ta3_ci = boot_auroc([-x for x in t_agree3], t_err)
    ta5_auc, ta5_ci = boot_auroc([-x for x in t_agree5], t_err)
    tc_auc, tc_ci = boot_auroc([-x for x in t_conf], t_err)
    t_y = np.array(t_err, dtype=np.int32)
    cv3_auc, cv3_ci = cv_logreg(np.column_stack([[-x for x in t_agree3], [-x for x in t_conf]]), t_y)
    cv5_auc, cv5_ci = cv_logreg(np.column_stack([[-x for x in t_agree5], [-x for x in t_conf]]), t_y)

    # ── 4. E20b 4-part suite summary (13 diagnostic frames) ──
    diag_ids = list(suite_raw['clean_1024'].keys())
    food_diag = [f for f in diag_ids if f != 'FRG_11']
    def eval_suite_mode(mode_key, is_dict_items=True):
        hits, gt_n, preds_n, lats, costs, confs, rtoks, timeouts = 0, 0, 0, [], [], [], 0, 0
        unr_slots = 0; count_gap_frames = 0
        for fid in food_diag:
            rec = suite_raw[mode_key][fid]
            lats.append(rec['wall_ms']/1000); costs.append(rec['cost_usd'])
            rtoks += rec.get('reasoning_tokens_sum', 0)
            timeouts += rec.get('timeouts', 0)
            unr_slots += rec.get('unreadable_slots', 0)
            if rec.get('estimated_food_count_sum', 0) > rec.get('listed_count', 0): count_gap_frames += 1
            raw_it = rec['items']
            names = [x['n'] if isinstance(x, dict) else x for x in raw_it]
            if is_dict_items:
                for x in raw_it:
                    if isinstance(x, dict) and 'c' in x: confs.append(float(x['c']))
            uniq = list(dict.fromkeys(norm_u(n) for n in names if norm_u(n)))
            preds_n += len(uniq)
            ident = [r for r in gt_map[fid]['rows'] if not r['unid']]
            gt_n += len(ident)
            for r in ident:
                if any(alias_match(p, r['exact']) or alias_match(p, r['type']) or sem_match(p, r['food_name']) for p in names): hits += 1
        em = suite_raw[mode_key]['FRG_11']
        return {
            'hits': hits, 'gt': gt_n, 'recall': round(hits/gt_n, 4) if gt_n else 0.0,
            'preds_unique': preds_n, 'empty_fp': len(em['items']),
            'p50_s': round(float(np.median(lats)), 3), 'p95_s': round(float(np.percentile(lats, 95)), 3),
            'avg_cost_usd': round(float(np.mean(costs)), 6),
            'avg_conf': round(float(np.mean(confs)), 3) if confs else None,
            'reasoning_tokens_total': rtoks, 'timeouts_total': timeouts,
            'unreadable_slots_total': unr_slots, 'count_gap_frames': count_gap_frames,
        }
    suite_sum = {
        'clean_1024': eval_suite_mode('clean_1024', True),
        'deg_512': eval_suite_mode('deg_512', True),
        'deg_blur25': eval_suite_mode('deg_blur25', True),
        'slot_6region': eval_suite_mode('slot_6region', False),
        'count_first': eval_suite_mode('count_first', True),
        'reasoning_low': eval_suite_mode('reasoning_low', True),
    }

    # ── 5. needs_user cap policy (133 items grouped by scanning session) ──
    sess_items = defaultdict(list)
    for fid, v in e20_raw['results'].items():
        if v['dataset'] == 'v26':
            sess = gt_map[fid]['source_video'] or v['scene_type']
        else:
            sess = f"online_{v['scene_type']}"
        for d in v['p2_decisions']:
            if d['status'] == 'needs_user':
                # Priority score: tap_to_confirm > item (named) > unid, plus lower conf proxy
                prio = (2.0 if d.get('user_action') == 'tap_to_confirm' else 1.0) + (0.5 if d.get('kind') == 'item' else 0.0)
                sess_items[sess].append({'frameId': fid, 'scene': v['scene_type'], 'orig': d['orig_name'], 'action': d.get('user_action'), 'kind': d.get('kind'), 'prio': prio})
    policy = {}
    for cap in (1, 2, 3):
        kept, dropped = 0, 0
        kept_by_sess = {}
        for sess, lst in sess_items.items():
            # Deduplicate by normalized name inside session
            dedup = []
            seen = set()
            for x in sorted(lst, key=lambda z: -z['prio']):
                k = norm_u(x['orig'])
                if k in seen: continue
                seen.add(k); dedup.append(x)
            k_list = dedup[:cap]
            kept += len(k_list); dropped += len(lst) - len(k_list)
            kept_by_sess[sess] = len(k_list)
        # Estimate fridge recall boost (1 fridge session: live_food.mp4, base E20 = 24/31 = 77.42%)
        # Each confirmed user prompt resolves 1 unlabelled/occluded item -> cap 1/2/3 on live_food.mp4
        est_frg_hits = min(31, 24 + min(cap, 7))
        policy[f'cap_{cap}_per_session'] = {
            'total_prompts_remaining': kept, 'total_suppressed_of_133': dropped,
            'reduction_pct': round(dropped / 133 * 100, 1),
            'prompts_by_session': kept_by_sess,
            'est_fridge_recall_if_answered': f'{est_frg_hits}/31 ({est_frg_hits/31*100:.1f}%)',
        }

    # ── 6. Unified Cost/Frame & Cost/Minute (0.5 fps = 30/min, 0.25 fps = 15/min) ──
    costs_table = [
        ('Lean Arm B v0.2 (baseline)', e19_scores['arms']['B']['shelf']['cost_usd_per_frame'], e19_scores['arms']['B']['fridge']['cost_usd_per_frame'], e19_scores['arms']['B']['shelf']['latency_s']['p50']),
        ('Lean Arm B + conf only', lean_lat['shelf']['avg_cost_usd'], lean_lat['fridge']['avg_cost_usd'], lean_lat['shelf']['p50_s']),
        ('Lean B + conf + temporal (0 extra calls)', lean_lat['shelf']['avg_cost_usd'], lean_lat['fridge']['avg_cost_usd'], lean_lat['shelf']['p50_s']),
        ('Arm A Routed v0.2', e19_scores['arms']['A']['shelf']['cost_usd_per_frame'], e19_scores['arms']['A']['fridge']['cost_usd_per_frame'], e19_scores['arms']['A']['shelf']['latency_s']['p50']),
        ('Arm D_B True Parallel v0.2', e19_scores['arms']['D_B']['shelf']['cost_usd_per_frame'], e19_scores['arms']['D_B']['fridge']['cost_usd_per_frame'], e19_scores['arms']['D_B']['shelf']['latency_s']['p50']),
        ('E20a 3-view spatial (v1+v2+v3)', e20a['overhead_per_frame']['view1_rich_2a_2b_2c']['avg_cost_usd'] + e20a['overhead_per_frame']['view2_shifted_2d']['avg_cost_usd'] + e20a['overhead_per_frame']['view3_macro_2d']['avg_cost_usd'], e20a['overhead_per_frame']['view1_rich_2a_2b_2c']['avg_cost_usd'] + e20a['overhead_per_frame']['view2_shifted_2d']['avg_cost_usd'] + e20a['overhead_per_frame']['view3_macro_2d']['avg_cost_usd'], e20a['overhead_per_frame']['view1_rich_2a_2b_2c']['p50_ms']/1000),
        ('E20 rich Pass 1 + Pass 2', e20_scores['scenes']['shelf']['avg_cost_usd'], e20_scores['scenes']['fridge']['avg_cost_usd'], e20_scores['scenes']['shelf']['total_latency_s']['p50']),
        ('E20b slot-per-region (diag 13f)', suite_sum['slot_6region']['avg_cost_usd'], suite_sum['slot_6region']['avg_cost_usd'], suite_sum['slot_6region']['p50_s']),
        ('E20b count-first (diag 13f)', suite_sum['count_first']['avg_cost_usd'], suite_sum['count_first']['avg_cost_usd'], suite_sum['count_first']['p50_s']),
        ('E20b reasoning=low (diag 13f)', suite_sum['reasoning_low']['avg_cost_usd'], suite_sum['reasoning_low']['avg_cost_usd'], suite_sum['reasoning_low']['p50_s']),
    ]

    analysis = {
        'e20a_pre_miss_taxonomy': {'total_counts': dict(tax_counts), 'by_scene': {k: dict(v) for k, v in tax_by_scene.items()}, 'items': tax_items},
        'lean_arm_b_conf': {'latency_cost': lean_lat, 'n_items': len(lc_confs), 'auroc_error': lc_auc, 'ci95': lc_ci, 'reliability_bins': lc_bins},
        'temporal_agreement': {
            'windows': len(temp_raw), 'n_center_items': len(t_err),
            'auroc_3f': ta3_auc, 'ci95_3f': ta3_ci,
            'auroc_5f': ta5_auc, 'ci95_5f': ta5_ci,
            'auroc_verb_conf': tc_auc, 'ci95_conf': tc_ci,
            'cv_logreg_3f_plus_conf': cv3_auc, 'ci95_cv3': cv3_ci,
            'cv_logreg_5f_plus_conf': cv5_auc, 'ci95_cv5': cv5_ci,
            'e20a_spatial_3view_ref': {'auroc': e20a['signals']['view_agreement']['auroc_error'], 'cv_plus_conf': e20a['best_2_signal_cv_logreg']['cv_auroc']},
            'multiframe_recall': {'single': f'{single_hits}/{gt_tot} ({single_hits/gt_tot*100:.1f}%)', 'window_3f': f'{win3_hits}/{gt_tot} ({win3_hits/gt_tot*100:.1f}%)', 'window_5f': f'{win5_hits}/{gt_tot} ({win5_hits/gt_tot*100:.1f}%)'},
        },
        'e20b_suite': suite_sum,
        'needs_user_policy': policy,
        'costs_per_frame_and_min': [
            {'option': name, 'shelf_cost_fr': round(sc, 6), 'fridge_cost_fr': round(fc, 6), 'shelf_min_05fps': round(sc*30, 4), 'fridge_min_05fps': round(fc*30, 4), 'fridge_min_025fps': round(fc*15, 4), 'p50_s': round(p50, 2)}
            for name, sc, fc, p50 in costs_table
        ],
    }
    json.dump(analysis, open(os.path.join(OUT_DIR, 'e20b_analysis.json'), 'w'), indent=2)

    md = [
        '# #974 E20b Bundle — Miss Taxonomy, Lean B+Conf, Real-Video Temporal Agreement, Diagnostics & Policy',
        '',
        '## 1. E20a-pre Miss Taxonomy (Arm B v0.2 on Locked v2.6)',
        f"- **Totals (`shelf` + `fridge`, incl. 68 flagged-unidentifiable rows):** `{dict(tax_counts)}`",
        f"- **By scene:** `shelf`: `{dict(tax_by_scene['shelf'])}` · `fridge`: `{dict(tax_by_scene['fridge'])}`",
        '',
        '## 2. Lean Arm B + Confidence Only (40 Images — NO Boxes, NO Evidence)',
        f"- **Latency / Cost vs Arm B v0.2 (`2.1 / 0.8 / 3.7 s`) & E20 rich (`9.6 / 2.5 / 6.9 s`):**",
        f"  - `shelf`: **`{lean_lat['shelf']['p50_s']} / {lean_lat['shelf']['p95_s']} s`**, `${lean_lat['shelf']['avg_cost_usd']:.6f}`/fr, invalid `{lean_lat['shelf']['invalid']}/14`, loops `{lean_lat['shelf']['loops']}/14`",
        f"  - `fridge`: **`{lean_lat['fridge']['p50_s']} / {lean_lat['fridge']['p95_s']} s`**, `${lean_lat['fridge']['avg_cost_usd']:.6f}`/fr, invalid `{lean_lat['fridge']['invalid']}/11`, loops `{lean_lat['fridge']['loops']}/11`",
        f"  - `menu`: **`{lean_lat['menu']['p50_s']} / {lean_lat['menu']['p95_s']} s`**, `${lean_lat['menu']['avg_cost_usd']:.6f}`/fr, invalid `{lean_lat['menu']['invalid']}/4`, loops `{lean_lat['menu']['loops']}/4`",
        f"- **`verb_conf` AUROC (`N={len(lc_confs)}`):** **`{lc_auc}`** (`95% CI {lc_ci}`)",
        '| Confidence Bin | N | Errors | Error Rate |',
        '|---|---:|---:|---:|',
        *[f"| `{b['bin']}` | {b['n']} | {b['errors']} | **{b['error_rate']*100:.1f}%** |" for b in lc_bins],
        '',
        '## 3. Real-Video Temporal Agreement (`live_food.mp4` + `Bread.mp4`, Zero Extra Calls!)',
        f"- **`15` temporal windows** (`11` `FRG_*` + `4` `BRD_*`, `N={len(t_err)}` center items):",
        f"  - `temporal_3f` (`[t-0.4, t, t+0.4]`): AUROC **`{ta3_auc}`** (`{ta3_ci}`) · CV `+ verb_conf` = **`{cv3_auc}`** (`{cv3_ci}`)",
        f"  - `temporal_5f` (`[t-0.8..t+0.8]`): AUROC **`{ta5_auc}`** (`{ta5_ci}`) · CV `+ verb_conf` = **`{cv5_auc}`** (`{cv5_ci}`)",
        f"  - Compare **E20a spatial 3-view**: AUROC **`{e20a['signals']['view_agreement']['auroc_error']}`** · CV `+ verb_conf` = **`{e20a['best_2_signal_cv_logreg']['cv_auroc']}`**",
        f"- **Multi-frame recall vs single still:** single **`{single_hits}/{gt_tot} ({single_hits/gt_tot*100:.1f}%)`** → 3-frame **`{win3_hits}/{gt_tot} ({win3_hits/gt_tot*100:.1f}%)`** → 5-frame **`{win5_hits}/{gt_tot} ({win5_hits/gt_tot*100:.1f}%)`**",
        '',
        '## 4. E20b 4-Part Diagnostic Suite (13 Frames: 7 Fridge Miss + 5 Shelf + `FRG_11`)',
        '| Mode | Recall | Empty FP | p50 / p95 (s) | Avg Cost ($) | Avg Conf | Notes |',
        '|---|---:|---:|---:|---:|---:|---|',
        f"| `clean_1024` (baseline) | {suite_sum['clean_1024']['hits']}/{suite_sum['clean_1024']['gt']} (**{suite_sum['clean_1024']['recall']*100:.1f}%**) | {suite_sum['clean_1024']['empty_fp']} | {suite_sum['clean_1024']['p50_s']} / {suite_sum['clean_1024']['p95_s']} | ${suite_sum['clean_1024']['avg_cost_usd']:.5f} | {suite_sum['clean_1024']['avg_conf']} | — |",
        f"| `deg_512` (downscaled) | {suite_sum['deg_512']['hits']}/{suite_sum['deg_512']['gt']} (**{suite_sum['deg_512']['recall']*100:.1f}%**) | {suite_sum['deg_512']['empty_fp']} | {suite_sum['deg_512']['p50_s']} / {suite_sum['deg_512']['p95_s']} | ${suite_sum['deg_512']['avg_cost_usd']:.5f} | {suite_sum['deg_512']['avg_conf']} | conf tracks degradation |",
        f"| `deg_blur25` (σ=2.5) | {suite_sum['deg_blur25']['hits']}/{suite_sum['deg_blur25']['gt']} (**{suite_sum['deg_blur25']['recall']*100:.1f}%**) | {suite_sum['deg_blur25']['empty_fp']} | {suite_sum['deg_blur25']['p50_s']} / {suite_sum['deg_blur25']['p95_s']} | ${suite_sum['deg_blur25']['avg_cost_usd']:.5f} | {suite_sum['deg_blur25']['avg_conf']} | conf tracks blur |",
        f"| `slot_6region` | {suite_sum['slot_6region']['hits']}/{suite_sum['slot_6region']['gt']} (**{suite_sum['slot_6region']['recall']*100:.1f}%**) | {suite_sum['slot_6region']['empty_fp']} | {suite_sum['slot_6region']['p50_s']} / {suite_sum['slot_6region']['p95_s']} | ${suite_sum['slot_6region']['avg_cost_usd']:.5f} | — | `unreadable` slots={suite_sum['slot_6region']['unreadable_slots_total']} |",
        f"| `count_first` | {suite_sum['count_first']['hits']}/{suite_sum['count_first']['gt']} (**{suite_sum['count_first']['recall']*100:.1f}%**) | {suite_sum['count_first']['empty_fp']} | {suite_sum['count_first']['p50_s']} / {suite_sum['count_first']['p95_s']} | ${suite_sum['count_first']['avg_cost_usd']:.5f} | {suite_sum['count_first']['avg_conf']} | gap frames={suite_sum['count_first']['count_gap_frames']}/12 |",
        f"| `reasoning_low` | {suite_sum['reasoning_low']['hits']}/{suite_sum['reasoning_low']['gt']} (**{suite_sum['reasoning_low']['recall']*100:.1f}%**) | {suite_sum['reasoning_low']['empty_fp']} | {suite_sum['reasoning_low']['p50_s']} / {suite_sum['reasoning_low']['p95_s']} | ${suite_sum['reasoning_low']['avg_cost_usd']:.5f} | {suite_sum['reasoning_low']['avg_conf']} | rtok={suite_sum['reasoning_low']['reasoning_tokens_total']}, to={suite_sum['reasoning_low']['timeouts_total']} |",
        '',
        '## 5. `needs_user` Prompt Cap Policy (133 Items → Per-Session Deduplicated)',
        '- **Priority rule:** `tap_to_confirm` (unlabelled ambiguity) > named `item` > `unid` region; deduplicated by `normU` inside each session (`live_food.mp4`, `Bread.mp4`, `Biscuit.mp4`, `Frozen.mp4`, `online_*`).',
        *[f"- **`{k}`:** `{v['total_prompts_remaining']}` prompts remain (**-{v['reduction_pct']}%**, `{v['total_suppressed_of_133']}` suppressed) · est. fridge recall if answered: **`{v['est_fridge_recall_if_answered']}`** · by session: `{v['prompts_by_session']}`" for k, v in policy.items()],
        '',
        '## 6. Unified Cost per Frame & per Minute of Live Scanning (Uniform Vercel List Price)',
        '> Actual `token-pass` `gateway.cost` averaged ~10× lower than Vercel `/models` list price (`$0.25/$0.005/$1.00 per 1M`).',
        '| Option | `shelf` $/fr | `fridge` $/fr | `shelf` $/min (0.5 fps) | `fridge` $/min (0.5 fps) | `fridge` $/min (0.25 fps) | p50 (s) |',
        '|---|---:|---:|---:|---:|---:|---:|',
        *[f"| {r['option']} | ${r['shelf_cost_fr']:.5f} | ${r['fridge_cost_fr']:.5f} | **${r['shelf_min_05fps']:.4f}** | **${r['fridge_min_05fps']:.4f}** | ${r['fridge_min_025fps']:.4f} | {r['p50_s']} |" for r in analysis['costs_per_frame_and_min']],
    ]
    open(os.path.join(OUT_DIR, 'e20b_report.md'), 'w').write('\n'.join(md) + '\n')
    print('\n'.join(md))

if __name__ == '__main__':
    main()
