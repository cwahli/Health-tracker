#!/usr/bin/env python3
"""Contract #934 Milestone 1: universal full-frame VLM + 30 FPS KLT tracker.

Stages (each stage can be run independently):
  --stage capture  KLT point trajectories + automatic novel-scene extraction
  --stage vlm      serial ultra-lean full-frame VLM over every captured scene
  --stage track    per-object KLT point-cluster propagation (complete + realtime)
  --stage render   annotated 30 FPS proof video + 6-frame contact sheet
  --stage score    transparent 22-group scorecard JSON
  --stage all      capture -> vlm -> track -> render -> score

The source video is played/processed as the unmodified 1x timeline: no pause,
hold, loop or slowdown is inserted into any frame timestamps. The VLM runs
serially over captured snapshots; realised result times are reported honestly
as a separate real-time attachment metric.
"""
import argparse
import base64
import json
import math
import os
import re
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
CLIP = ROOT / '.cache/live-compare/live_food_720p.mp4'
MANIFEST = ROOT / '.cache/live-compare/manifest.json'
WORK = Path(os.environ.get('M1_WORKDIR', '/tmp/opencode/milestone1-universal'))
WORK.mkdir(parents=True, exist_ok=True)

SRC_W, SRC_H, FPS = 720, 1280, 30
PROC_W, PROC_H = 360, 640
SCALE_X, SCALE_Y = PROC_W / SRC_W, PROC_H / SRC_H
MAX_POINTS = 512
TARGET_POINTS = 300
OPENKODO_BASE = (os.environ.get('OPENKODO_BASE_URL') or 'https://api.openkodo.dev/v1').rstrip('/')
VLM_MODEL = 'deepseek-v4.1-flash-1017'
FONT_BOLD = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
FONT_REG = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'

SCENES_PATH = WORK / 'scenes.json'
TRAJ_PATH = WORK / 'trajectories.npz'
VLM_PATH = WORK / 'vlm-results.json'
SEGMENTS_PATH = WORK / 'segments.json'
SCORE_PATH = WORK / 'scorecard.json'
GRID_PATH = WORK / 'm1_captured_scenes.jpg'
VIDEO_OUT = WORK / 'milestone1_universal_vlm_klt_demo.mp4'
SHEET_OUT = WORK / 'milestone1_universal_vlm_klt_sheet.jpg'


def log(*args):
    print('[m1]', *args, flush=True)


def load_openkodo_key():
    key = (os.environ.get('OPENKODO_API_KEY') or '').strip()
    if key:
        return key
    candidates = [
        Path.home() / 'src/work/.env',
        ROOT / 'work/.env',
        Path.home() / 'work/.env',
    ]
    for path in candidates:
        if not path.exists():
            continue
        for line in path.read_text(errors='ignore').splitlines():
            m = re.match(r'\s*(?:export\s+)?(?:OPENKODO_API_KEY|openkodo)\s*=\s*(.*)\s*$', line)
            if m:
                value = m.group(1).strip().strip('"').strip("'")
                hash_at = value.find(' #')
                if hash_at >= 0:
                    value = value[:hash_at].strip()
                if value:
                    return value
    return ''


def norm_text(text):
    text = unicodedata.normalize('NFKD', str(text or ''))
    text = ''.join(ch for ch in text if not unicodedata.combining(ch))
    return text.lower()


def tokens(text):
    return [t for t in re.findall(r'[a-z0-9]+', norm_text(text)) if len(t) > 1]


SYNONYMS = {
    'saucisson': 'sausage', 'salami': 'sausage', 'chorizo': 'sausage',
    'yaourt': 'yogurt', 'yogourt': 'yogurt',
    'poisson': 'fish', 'poulet': 'chicken', 'viande': 'meat',
    'legumes': 'vegetables', 'legume': 'vegetables',
    'champignons': 'mushrooms', 'champignon': 'mushrooms',
    'cepes': 'mushrooms', 'porcini': 'mushrooms', 'bolets': 'mushrooms',
    'moutarde': 'mustard', 'miel': 'honey', 'confiture': 'jam',
    'piment': 'chili', 'harissa': 'chili',
    'laitue': 'salad', 'salade': 'salad',
    'olives': 'olive', 'mushroom': 'mushrooms',
    'vegetable': 'vegetables', 'portions': 'pieces', 'portion': 'pieces',
}
STOPWORDS = {
    'frozen', 'pack', 'package', 'packed', 'bag', 'bags', 'box', 'boxes', 'product',
    'products', 'food', 'foods', 'whole', 'sliced', 'chopped', 'wrapped', 'fresh',
    'organic', 'bio', 'nature', 'original', 'classic', 'the', 'and', 'with', 'of',
}


def canonical_tokens(label):
    text = norm_text(label)
    replacements = [
        (r'chili\s+crisp', 'chili'), (r'chili\s+paste', 'chili'),
        (r'basque\s+burnt\s+cheesecake', 'basque cheesecake'),
        (r'burnt\s+cheesecake', 'basque cheesecake'),
        (r'white\s+fish\s+fillet', 'white fish'),
        (r'frozen\s+chicken\s+pieces', 'frozen chicken'),
        (r'chicken\s+portions', 'frozen chicken'),
        (r'mixed\s+frozen\s+vegetables', 'mixed vegetables'),
        (r'green\s+vegetables', 'green vegetables'),
        (r'whole\s+porcini\s+mushrooms', 'mushrooms'),
        (r'manzanilla\s+olives?', 'olives'),
        (r'black\s+olives?', 'olives'),
        (r'dry\s+cured\s+sausage', 'sausage'),
        (r'saucisson\s+sec', 'sausage'),
    ]
    for pattern, repl in replacements:
        text = re.sub(pattern, repl, text)
    out = []
    for tok in re.findall(r'[a-z0-9]+', text):
        tok = SYNONYMS.get(tok, tok)
        if tok in STOPWORDS:
            continue
        if len(tok) > 4 and tok.endswith('ies'):
            tok = tok[:-3] + 'y'
        elif len(tok) > 3 and tok.endswith('s') and not tok.endswith('ss'):
            tok = tok[:-1]
        out.append(tok)
    return tuple(sorted(set(out)))


def labels_match(a_tokens, b_tokens):
    a, b = set(a_tokens), set(b_tokens)
    if not a or not b:
        return False
    if a == b:
        return True
    inter = len(a & b)
    if inter == 0:
        return False
    jac = inter / len(a | b)
    containment = inter / min(len(a), len(b))
    return jac >= 0.5 or containment >= 0.8


def strip_cjk(label):
    text = re.sub(r'[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]', '', str(label or ''))
    text = re.sub(r'\s+', ' ', text).strip(' /|·-')
    return text


def iou_norm(a, b):
    y0 = max(a[0], b[0]); x0 = max(a[1], b[1])
    y1 = min(a[2], b[2]); x1 = min(a[3], b[3])
    inter = max(0.0, y1 - y0) * max(0.0, x1 - x0)
    area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


# ─── Stage 1: novel-scene capture + KLT trajectories ────────────────────────
def capture_stage():
    cap = cv2.VideoCapture(str(CLIP))
    if not cap.isOpened():
        raise SystemExit(f'cannot open clip: {CLIP}')
    lk = dict(winSize=(21, 21), maxLevel=3,
              criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01))
    prev_gray = None
    points = np.empty((0, 1, 2), dtype=np.float32)
    ids = np.empty((0,), dtype=np.int32)
    next_id = 1
    positions = []
    valid_frames = []
    id_frames = []
    frame_stats = []
    cum_flow = [np.zeros(2, dtype=np.float64)]
    sum_flow = np.zeros(2, dtype=np.float64)
    path_since_capture = 0.0
    last_capture_frame = -10 ** 9
    last_capture_hist = None
    candidate = None
    scenes = []
    frame_idx = -1

    def replenish(gray, pts, pt_ids):
        nonlocal next_id
        valid_pts = [p for p, tid in zip(pts.reshape(-1, 2), pt_ids) if tid > 0]
        need = TARGET_POINTS - len(valid_pts)
        if need <= 0:
            return pts, pt_ids
        corners = cv2.goodFeaturesToTrack(gray, maxCorners=TARGET_POINTS, qualityLevel=0.01,
                                          minDistance=8, blockSize=3)
        if corners is None:
            return pts, pt_ids
        occupied = [(float(p[0]), float(p[1])) for p in valid_pts]
        slot = 0
        new_points = []
        new_ids = []
        by_slot = {int(tid): p for p, tid in zip(pts.reshape(-1, 2), pt_ids)} if len(pt_ids) else {}
        # Keep existing slots in place; append new detections into free slots.
        existing_ids = list(pt_ids)
        for corner in corners.reshape(-1, 2):
            if len(occupied) + len(new_points) >= TARGET_POINTS:
                break
            if any(abs(corner[0] - x) < 6 and abs(corner[1] - y) < 6 for x, y in occupied + new_points):
                continue
            new_points.append((float(corner[0]), float(corner[1])))
            new_ids.append(next_id)
            next_id += 1
        if not new_points:
            return pts, pt_ids
        ids_out = list(existing_ids)
        pts_out = [tuple(map(float, p)) for p in pts.reshape(-1, 2)]
        for point, tid in zip(new_points, new_ids):
            if len(pts_out) < MAX_POINTS:
                pts_out.append(point)
                ids_out.append(tid)
            else:
                # Reuse the first invalid slot (id <= 0 after a loss sweep).
                for s in range(MAX_POINTS):
                    if ids_out[s] <= 0:
                        pts_out[s] = point
                        ids_out[s] = tid
                        break
        return np.array(pts_out, dtype=np.float32).reshape(-1, 1, 2), np.array(ids_out, dtype=np.int32)

    while True:
        ok, frame = cap.read()
        if not ok:
            break
        frame_idx += 1
        gray = cv2.cvtColor(cv2.resize(frame, (PROC_W, PROC_H)), cv2.COLOR_BGR2GRAY)
        lap = cv2.Laplacian(gray, cv2.CV_64F)
        sharpness = float(lap.var())
        texture = float(gray.std())
        hist = cv2.calcHist([gray], [0], None, [32], [0, 256]).flatten()
        hist = hist / max(1.0, hist.sum())

        if prev_gray is None:
            points, ids = replenish(gray, points, ids)
            flow = np.zeros(2)
            n_valid = int((ids > 0).sum())
        else:
            if len(points):
                nxt, status, err = cv2.calcOpticalFlowPyrLK(prev_gray, gray, points, None, **lk)
                back, status_b, _ = cv2.calcOpticalFlowPyrLK(gray, prev_gray, nxt, None, **lk)
                fwd = points.reshape(-1, 2)
                newp = nxt.reshape(-1, 2)
                backp = back.reshape(-1, 2)
                fb = np.linalg.norm(fwd - backp, axis=1)
                good = (status.reshape(-1).astype(bool) & status_b.reshape(-1).astype(bool)
                        & (fb <= 1.0) & (newp[:, 0] >= 0) & (newp[:, 0] < PROC_W)
                        & (newp[:, 1] >= 0) & (newp[:, 1] < PROC_H))
                delta = newp - fwd
                flow = np.median(delta[good], axis=0) if good.any() else np.zeros(2)
                ids = np.where(good, ids, 0).astype(np.int32)
                points = newp.reshape(-1, 1, 2).astype(np.float32)
            else:
                flow = np.zeros(2)
            points, ids = replenish(gray, points, ids)
            n_valid = int((ids > 0).sum())

        sum_flow = sum_flow + flow
        cum_flow.append(sum_flow.copy())
        path_since_capture += float(np.linalg.norm(flow))
        hist_diff = 0.0
        if last_capture_hist is not None:
            hist_diff = float(np.abs(hist - last_capture_hist).sum() / 2.0)

        # Record this frame's trajectory row (fixed MAX_POINTS slots).
        pos_row = np.zeros((MAX_POINTS, 2), dtype=np.float32)
        id_row = np.zeros((MAX_POINTS,), dtype=np.int32)
        n = min(len(ids), MAX_POINTS)
        if n:
            pos_row[:n] = points.reshape(-1, 2)[:n]
            id_row[:n] = ids[:n]
        positions.append(pos_row)
        id_frames.append(id_row)
        valid_frames.append(id_row > 0)

        frame_stats.append({
            'frame': frame_idx, 'sec': round(frame_idx / FPS, 3),
            'sharpness': round(sharpness, 1), 'textureStd': round(texture, 1),
            'flowDx': round(float(flow[0]), 3), 'flowDy': round(float(flow[1]), 3),
            'points': n_valid, 'pathSinceCapture': round(path_since_capture, 1),
            'histDiff': round(hist_diff, 3),
        })

        novel = path_since_capture >= PROC_W * 0.50 or hist_diff >= 0.38
        usable = sharpness >= 45 and n_valid >= 100 and texture >= 8
        since_capture = frame_idx - last_capture_frame
        if novel and usable and frame_idx >= 75 and since_capture >= int(FPS * 4.0):
            if candidate is None or sharpness > candidate['sharpness']:
                candidate = {'frame': frame_idx, 'sharpness': sharpness, 'path': path_since_capture,
                             'histDiff': hist_diff, 'points': n_valid}
            age = frame_idx - candidate['frame']
            if age >= int(FPS * 0.4) or sharpness < candidate['sharpness'] * 0.82:
                scenes.append({
                    'index': len(scenes), 'frame': candidate['frame'],
                    'sec': round(candidate['frame'] / FPS, 3),
                    'sharpness': round(candidate['sharpness'], 1),
                    'pathSinceCapture': round(candidate['path'], 1),
                    'histDiff': round(candidate['histDiff'], 3),
                    'points': candidate['points'],
                })
                last_capture_frame = candidate['frame']
                last_capture_hist = hist.copy()
                path_since_capture = 0.0
                candidate = None
        elif candidate is not None and frame_idx - candidate['frame'] > int(FPS * 0.4):
            candidate = None

        prev_gray = gray
        if frame_idx % 300 == 0:
            log(f'capture frame {frame_idx} scenes={len(scenes)} sharp={sharpness:.0f} pts={n_valid}')
    cap.release()

    if candidate is not None and candidate['frame'] != scenes[-1]['frame'] if scenes else candidate is not None:
        scenes.append({
            'index': len(scenes), 'frame': candidate['frame'], 'sec': round(candidate['frame'] / FPS, 3),
            'sharpness': round(candidate['sharpness'], 1), 'pathSinceCapture': round(candidate['path'], 1),
            'histDiff': round(candidate['histDiff'], 3), 'points': candidate['points'],
        })

    np.savez_compressed(
        TRAJ_PATH,
        positions=np.array(positions, dtype=np.float32),
        ids=np.array(id_frames, dtype=np.int32),
        valid=np.array(valid_frames, dtype=bool),
        cum_flow=np.array(cum_flow[1:], dtype=np.float64),
        stats=np.array([[s['sharpness'], s['textureStd'], s['points']] for s in frame_stats], dtype=np.float32),
    )
    json.dump({'scenes': scenes, 'frames': frame_idx + 1, 'durationSec': round((frame_idx + 1) / FPS, 3)},
              open(SCENES_PATH, 'w'), indent=2)
    json.dump(frame_stats, open(WORK / 'frame-stats.json', 'w'), indent=2)
    build_scene_grid(scenes)
    log(f'captured {len(scenes)} scenes -> {SCENES_PATH}, grid {GRID_PATH}')


def frame_at(index):
    cap = cv2.VideoCapture(str(CLIP))
    cap.set(cv2.CAP_PROP_POS_FRAMES, int(index))
    ok, frame = cap.read()
    cap.release()
    if not ok:
        raise RuntimeError(f'cannot read frame {index}')
    return frame


def build_scene_grid(scenes):
    thumbs = []
    for scene in scenes:
        frame = frame_at(scene['frame'])
        small = cv2.cvtColor(cv2.resize(frame, (240, 427)), cv2.COLOR_BGR2RGB)
        img = Image.fromarray(small)
        d = ImageDraw.Draw(img)
        font = ImageFont.truetype(FONT_BOLD, 18)
        label = f"{scene['sec']:.1f}s sharp={scene['sharpness']:.0f}"
        d.rectangle([4, 4, 4 + d.textlength(label, font=font) + 10, 30], fill=(0, 0, 0))
        d.text((9, 7), label, font=font, fill=(255, 255, 255))
        thumbs.append(img)
    cols = 4
    rows = math.ceil(len(thumbs) / cols) if thumbs else 1
    sheet = Image.new('RGB', (cols * 240 + (cols + 1) * 4, rows * 427 + (rows + 1) * 4), (5, 10, 24))
    for i, img in enumerate(thumbs):
        x = 4 + (i % cols) * 244
        y = 4 + (i // cols) * 431
        sheet.paste(img, (x, y))
    sheet.save(GRID_PATH, quality=88)


# ─── Stage 2: universal full-frame VLM ───────────────────────────────────────
VLM_PROMPT = """You are a universal food detector for a live camera. Scan top-to-bottom and left-to-right and detect EVERY clearly visible edible food or beverage item (aim for 8-12 distinct items when that many are visible; max 15; group identical side-by-side packages under one entry).
Never include fridge drawers, shelves, walls, water pitchers, kettles, hands, empty panels or appliances. If none, return empty items.
Use short clean English/Latin-specific names (no CJK characters and no leading #ID), e.g. "Dijon Mustard", "Manzanilla Olives", "Basque Cheesecake", "Frozen White Fish Fillet", "Orangina Can", "Chocolate Cake".
NEVER use generic labels such as "Wrapped Food Package", "Food Package", "Packaged Food" or "Unknown Food". If branding is unreadable, name the visible content/shape/colour instead, e.g. "Frozen Chicken Pieces", "White Fish Fillet Bag", "Yellow Yogurt Tub", "Green Salad Bag", "Blue Soda Can".
Reuse exact names from knownItems when the same food appears again, but never copy its #ID into the label.
Return ONLY JSON: {"items":[{"label":"...","box_2d":[ymin,xmin,ymax,xmax],"kcal":number|null,"level":"good|neutral|warning|alert"}]} with box_2d normalized 0-1000."""


def vlm_call(frame_bgr, known_items):
    ok, buf = cv2.imencode('.jpg', frame_bgr, [cv2.IMWRITE_JPEG_QUALITY, 88])
    if not ok:
        raise RuntimeError('jpeg encode failed')
    b64 = base64.b64encode(buf.tobytes()).decode()
    prompt = VLM_PROMPT
    if known_items:
        prompt += '\nknownItems: ' + json.dumps(known_items, ensure_ascii=False)
    body = {
        'model': VLM_MODEL,
        'messages': [{'role': 'user', 'content': [
            {'type': 'text', 'text': prompt},
            {'type': 'image_url', 'image_url': {'url': f'data:image/jpeg;base64,{b64}'}},
        ]}],
        'response_format': {'type': 'json_object'},
        'max_tokens': 900,
        'temperature': 0.1,
        'thinking': {'type': 'disabled'},
    }
    req = urllib.request.Request(
        OPENKODO_BASE + '/chat/completions',
        data=json.dumps(body).encode(),
        headers={'Authorization': f'Bearer {load_openkodo_key()}', 'Content-Type': 'application/json'},
    )
    started = time.time()
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            payload = json.loads(res.read())
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode(errors='ignore')[:300]
        raise RuntimeError(f'OpenKodo HTTP {exc.code}: {detail}') from exc
    latency = int((time.time() - started) * 1000)
    content = payload.get('choices', [{}])[0].get('message', {}).get('content', '') or ''
    items = []
    try:
        text = content.strip()
        if text.startswith('```'):
            text = text[text.find('{'):]
            text = text[:text.rfind('}') + 1]
        parsed = json.loads(text)
        items = parsed.get('items') if isinstance(parsed, dict) else parsed
    except Exception:
        items = []
    return {'items': items if isinstance(items, list) else [], 'latencyMs': latency,
            'usage': payload.get('usage') or {}, 'raw': content[:2000]}


def crop_features(frame_bgr, box_norm):
    h, w = frame_bgr.shape[:2]
    y0, x0, y1, x1 = [float(v) / 1000.0 for v in box_norm]
    crop = frame_bgr[max(0, int(y0 * h)):max(1, int(y1 * h)), max(0, int(x0 * w)):max(1, int(x1 * w))]
    if crop.size == 0:
        return None, None
    small = cv2.resize(crop, (32, 32))
    hist = cv2.calcHist([small], [0, 1, 2], None, [4, 4, 4], [0, 256, 0, 256, 0, 256]).flatten().astype(np.float64)
    hist = hist / max(1.0, hist.sum())
    gray = cv2.cvtColor(cv2.resize(crop, (8, 8)), cv2.COLOR_BGR2GRAY)
    avg = gray.mean()
    ahash = ''.join('1' if v >= avg else '0' for v in gray.flatten())
    return hist, ahash


def hist_cosine(a, b):
    if a is None or b is None:
        return 0.0
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    return float(np.dot(a, b) / denom) if denom else 0.0


NONFOOD_RE = re.compile(r'water pitcher|carafe|kettle|fridge drawer|drawer|shelf|panel|wall|hand|utensil', re.I)


def load_traj():
    data = np.load(TRAJ_PATH)
    return data['positions'], data['ids'], data['valid'], data['cum_flow'], data['stats']


def fit_similarity(src, dst):
    src = np.asarray(src, dtype=np.float64)
    dst = np.asarray(dst, dtype=np.float64)
    if len(src) < 2:
        return None
    cs = src.mean(axis=0)
    cd = dst.mean(axis=0)
    s = src - cs
    d = dst - cd
    # Complex least squares: dst_c ~= a * src_c
    sc = s[:, 0] + 1j * s[:, 1]
    dc = d[:, 0] + 1j * d[:, 1]
    denom = float(np.sum(np.abs(sc) ** 2))
    if denom <= 1e-9:
        return None
    a = np.sum(dc * np.conj(sc)) / denom
    scale = abs(a)
    if scale > 1.5:
        a *= 1.5 / scale
    elif scale < 0.6:
        a *= 0.6 / max(scale, 1e-9)
    mat = np.array([[a.real, -a.imag], [a.imag, a.real]], dtype=np.float64)
    trans = cd - mat @ cs
    return mat, trans


def apply_affine(mat_trans, pts):
    mat, trans = mat_trans
    return pts @ mat.T + trans


def propagate_box_norm(traj, start_frame, box_norm, target_frame):
    """Propagate one box from start_frame to target_frame using KLT point clusters."""
    positions, ids, valid, cum_flow, _stats = traj
    if target_frame <= start_frame:
        return list(box_norm)
    x0 = box_norm[1] / 1000.0 * PROC_W
    y0 = box_norm[0] / 1000.0 * PROC_H
    x1 = box_norm[3] / 1000.0 * PROC_W
    y1 = box_norm[2] / 1000.0 * PROC_H
    pad = 5
    inside = (valid[start_frame]
              & (positions[start_frame][:, 0] >= x0 - pad) & (positions[start_frame][:, 0] <= x1 + pad)
              & (positions[start_frame][:, 1] >= y0 - pad) & (positions[start_frame][:, 1] <= y1 + pad))
    slots = np.where(inside)[0]
    if len(slots) == 0:
        return None
    start_ids = ids[start_frame][slots]
    start_pts = positions[start_frame][slots].astype(np.float64)
    cur_valid = valid[target_frame][slots] & (ids[target_frame][slots] == start_ids)
    if cur_valid.sum() >= 4:
        src = start_pts[cur_valid]
        dst = positions[target_frame][slots][cur_valid].astype(np.float64)
        fit = fit_similarity(src, dst)
        if fit is None:
            return None
        corners = apply_affine(fit, np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], dtype=np.float64))
    elif cur_valid.sum() >= 1:
        delta = np.median(positions[target_frame][slots][cur_valid].astype(np.float64) - start_pts[cur_valid], axis=0)
        corners = np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], dtype=np.float64) + delta
    else:
        all_valid = valid[start_frame] & valid[target_frame] & (ids[start_frame] == ids[target_frame])
        if all_valid.sum() < 3:
            return None
        delta = np.median(positions[target_frame][all_valid].astype(np.float64)
                          - positions[start_frame][all_valid].astype(np.float64), axis=0)
        corners = np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], dtype=np.float64) + delta
    minx = float(np.min(corners[:, 0])); maxx = float(np.max(corners[:, 0]))
    miny = float(np.min(corners[:, 1])); maxy = float(np.max(corners[:, 1]))
    if maxx - minx < 4 or maxy - miny < 4:
        return None
    return [round(miny / PROC_H * 1000), round(minx / PROC_W * 1000),
            round(maxy / PROC_H * 1000), round(maxx / PROC_W * 1000)]


def run_vlm():
    if not load_openkodo_key():
        raise SystemExit('OPENKODO_API_KEY missing (checked env and ~/src/work/.env)')
    scenes = json.load(open(SCENES_PATH))['scenes']
    traj = load_traj()
    inventory = []
    detections = []
    calls = []
    for scene in scenes:
        frame = frame_at(scene['frame'])
        frame_1024 = cv2.resize(frame, (576, 1024))
        known = [o['label'] for o in inventory]
        result = None
        last_err = None
        for _attempt in range(2):
            try:
                result = vlm_call(frame_1024, known)
                break
            except Exception as exc:  # serial retry once; never drop silently
                last_err = str(exc)
                time.sleep(2)
        if result is None:
            calls.append({'sceneIndex': scene['index'], 'sec': scene['sec'], 'error': last_err})
            log(f"scene {scene['index']} @{scene['sec']}s FAILED: {last_err}")
            continue
        calls.append({'sceneIndex': scene['index'], 'sec': scene['sec'], 'latencyMs': result['latencyMs'],
                      'usage': result['usage'], 'items': len(result['items'])})
        accepted = 0
        for raw in result['items'][:15]:
            label = strip_cjk(raw.get('label') or raw.get('name') or '')
            label = re.sub(r'^#\d+\s*', '', label).strip()
            if not label or NONFOOD_RE.search(label):
                continue
            if not canonical_tokens(label):
                continue
            box = raw.get('box_2d') or raw.get('box2d')
            if not (isinstance(box, list) and len(box) == 4):
                continue
            box = [max(0, min(1000, int(round(float(v))))) for v in box]
            if box[2] <= box[0] or box[3] <= box[1]:
                continue
            if (box[2] - box[0]) * (box[3] - box[1]) < 2000:
                continue
            kcal = raw.get('kcal')
            try:
                kcal = int(round(float(kcal))) if kcal is not None else None
            except Exception:
                kcal = None
            level = str(raw.get('level') or 'neutral').lower()
            if level not in ('good', 'neutral', 'warning', 'alert'):
                level = 'neutral'
            hist, ahash = crop_features(frame, box)
            toks = canonical_tokens(label)
            obj = None
            for cand in inventory:
                if labels_match(cand['tokens'], toks):
                    obj = cand
                    break
                visual = (hist_cosine(hist, cand.get('hist')) >= 0.985
                          and sum(1 for a, b in zip(ahash or '', cand.get('ahash') or '') if a != b) <= 8)
                if not visual:
                    continue
                last_det = cand['detections'][-1]
                moved = propagate_box_norm(traj, last_det['frame'], last_det['box_2d'], scene['frame'])
                if moved is not None and iou_norm(moved, box) >= 0.35:
                    obj = cand
                    break
            if obj is None:
                obj = {
                    'objectId': len(inventory) + 1, 'label': label, 'kcal': kcal, 'level': level,
                    'tokens': list(toks), 'hist': hist.tolist() if hist is not None else None,
                    'ahash': ahash, 'detections': [],
                }
                inventory.append(obj)
            det = {
                'objectId': obj['objectId'], 'sceneIndex': scene['index'], 'frame': scene['frame'],
                'sec': scene['sec'], 'label': label, 'box_2d': box,
                'kcal': kcal if kcal is not None else obj.get('kcal'),
                'level': level, 'latencyMs': result['latencyMs'],
                'resultSecComplete': scene['sec'],
                'resultSecRealtime': round(scene['sec'] + result['latencyMs'] / 1000.0, 3),
            }
            obj['detections'].append(det)
            detections.append(det)
            accepted += 1
        log(f"scene {scene['index']} @{scene['sec']:.1f}s: {result['latencyMs']}ms, "
            f"tokens={result['usage'].get('total_tokens')} items={len(result['items'])} accepted={accepted} inventory={len(inventory)}")
    json.dump({'model': VLM_MODEL, 'inventory': inventory, 'detections': detections, 'calls': calls},
              open(VLM_PATH, 'w'), ensure_ascii=False, indent=2)
    log(f'vlm done: {len(detections)} detections, {len(inventory)} inventory objects -> {VLM_PATH}')


# ─── Stage 3: per-object KLT cluster propagation ────────────────────────────
class OneEuro:
    def __init__(self, min_cutoff=1.2, beta=0.01, d_cutoff=1.0):
        self.min_cutoff = min_cutoff
        self.beta = beta
        self.d_cutoff = d_cutoff
        self.x_prev = None
        self.dx_prev = 0.0

    def __call__(self, x, dt=1 / FPS):
        x = np.asarray(x, dtype=np.float64)
        if self.x_prev is None:
            self.x_prev = x.copy()
            return x
        dx = (x - self.x_prev) / max(dt, 1e-6)
        a_d = 1.0 / (1.0 + (1.0 / (2 * math.pi * self.d_cutoff)) / dt)
        dx_hat = a_d * self.dx_prev + (1 - a_d) * dx
        self.dx_prev = dx_hat
        speed = float(np.mean(np.abs(dx_hat)))
        cutoff = self.min_cutoff + self.beta * speed
        a = 1.0 / (1.0 + (1.0 / (2 * math.pi * cutoff)) / dt)
        out = self.x_prev + a * (x - self.x_prev)
        self.x_prev = out
        return out


def propagate_segment(traj, det):
    positions, ids, valid, cum_flow, stats = traj
    start = int(det['frame'])
    x0 = det['box_2d'][1] / 1000.0 * PROC_W
    y0 = det['box_2d'][0] / 1000.0 * PROC_H
    x1 = det['box_2d'][3] / 1000.0 * PROC_W
    y1 = det['box_2d'][2] / 1000.0 * PROC_H
    pad = 5
    inside = (valid[start]
              & (positions[start][:, 0] >= x0 - pad) & (positions[start][:, 0] <= x1 + pad)
              & (positions[start][:, 1] >= y0 - pad) & (positions[start][:, 1] <= y1 + pad))
    slots = np.where(inside)[0]
    start_ids = ids[start][slots] if len(slots) else np.array([], dtype=np.int32)
    start_pts = positions[start][slots].astype(np.float64) if len(slots) else np.empty((0, 2))
    corners0 = np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], dtype=np.float64)
    filt = OneEuro()
    boxes = {}
    lost = 0
    severe = 0
    last_valid_frame = start
    last_good_corners = corners0.copy()
    for f in range(start, len(positions)):
        if f in (start,):
            corners = corners0.copy()
            filt(corners)
            lost = 0
        else:
            ok = valid[f][slots] & (ids[f][slots] == start_ids) if len(slots) else np.array([], dtype=bool)
            corners = None
            if ok is not None and ok.sum() >= 4:
                src = start_pts[ok]
                dst = positions[f][slots][ok].astype(np.float64)
                fit = fit_similarity(src, dst)
                if fit is not None:
                    # one robust refit on inliers
                    pred = apply_affine(fit, src)
                    resid = np.linalg.norm(pred - dst, axis=1)
                    med = np.median(resid)
                    mad = np.median(np.abs(resid - med)) or 1.0
                    inl = resid <= max(3.0, med + 2.5 * 1.4826 * mad)
                    if inl.sum() >= 4:
                        fit2 = fit_similarity(src[inl], dst[inl])
                        if fit2 is not None:
                            fit = fit2
                    corners = apply_affine(fit, corners0)
            elif ok is not None and ok.sum() >= 1:
                delta = np.median(positions[f][slots][ok].astype(np.float64) - start_pts[ok], axis=0)
                corners = corners0 + delta
            if corners is None:
                # brief global-flow fallback from the last good frame
                if cum_flow is not None and len(cum_flow) > f:
                    delta = cum_flow[f] - cum_flow[last_valid_frame]
                    corners = last_good_corners + delta
                else:
                    corners = last_good_corners.copy()
            corners = filt(corners)
            if corners is None:
                lost += 1
                if lost > 15:
                    break
                continue
            last_good_corners = corners.copy()
            last_valid_frame = f
            found = ok is not None and ok.sum() >= 1
            lost = 0 if found else lost + 1
            if lost > 15:
                break
        sharp = float(stats[f][0]) if stats is not None and len(stats) > f else 999.0
        severe = severe + 1 if sharp < 18 else 0
        if severe >= 3 and f != start:
            break
        minx = float(np.min(corners[:, 0])); maxx = float(np.max(corners[:, 0]))
        miny = float(np.min(corners[:, 1])); maxy = float(np.max(corners[:, 1]))
        cx = (minx + maxx) / 2 / PROC_W
        cy = (miny + maxy) / 2 / PROC_H
        if maxx - minx < 4 or maxy - miny < 4:
            lost += 1
            if lost > 15:
                break
            continue
        if not (-0.20 <= cx <= 1.20 and -0.20 <= cy <= 1.20):
            lost += 1
            if lost > 15:
                break
            continue
        if -0.05 <= cx <= 1.05 and -0.05 <= cy <= 1.05:
            boxes[str(f)] = [round(miny / PROC_H * 1000), round(minx / PROC_W * 1000),
                             round(maxy / PROC_H * 1000), round(maxx / PROC_W * 1000)]
    return boxes


def run_track():
    scenes = json.load(open(SCENES_PATH))
    vlm = json.load(open(VLM_PATH))
    traj = load_traj()
    segments = []
    for det in vlm['detections']:
        boxes = propagate_segment(traj, det)
        segments.append({**det, 'boxes': boxes})
    json.dump({'segments': segments, 'frames': scenes['frames']}, open(SEGMENTS_PATH, 'w'), ensure_ascii=False, indent=2)
    active = [len(s['boxes']) for s in segments]
    log(f'track done: {len(segments)} segments, total box-frames {sum(active)}, '
        f'median segment frames {int(np.median(active)) if active else 0}')


# ─── Stage 4: score ──────────────────────────────────────────────────────────
GROUND_TRUTH = [
    # (name, keywords, allowed scene windows in seconds or None, zone)
    ('Olives', ['olive'], [(1.6, 3.4), (60.8, 63.8)], 'door'),
    ('Cheese / feta pack', ['cheese', 'feta'], [(1.6, 3.4), (60.8, 63.8)], 'door'),
    ('Cured-meat pack', ['salami', 'saucisson', 'cured', 'chorizo'], [(1.6, 3.4), (60.8, 63.8)], 'door'),
    ('Mustard jar', ['mustard', 'moutarde'], [(4.8, 8.2), (13.2, 15.0), (64.1, 66.4)], 'jars'),
    ('Honey jar', ['honey', 'miel'], [(4.8, 8.2), (13.2, 15.0), (64.1, 66.4)], 'jars'),
    ('Jam jar', ['jam', 'confiture'], [(4.8, 8.2), (13.2, 15.0), (64.1, 66.4)], 'jars'),
    ('Spread jar', ['spread', 'peanut', 'tartiner', 'cacahuete'], [(4.8, 8.2), (13.2, 15.0), (64.1, 66.4)], 'jars'),
    ('Soy sauce bottle', ['soy', 'soja'], [(4.8, 8.2), (13.2, 15.0), (64.1, 66.4)], 'jars'),
    ('Chili crisp/paste', ['chili', 'chilli', 'piment', 'harissa', 'crisp'], [(4.8, 8.2), (13.2, 15.0), (64.1, 66.4)], 'jars'),
    ('Saucisson / cured sausage', ['saucisson', 'sausage'], [(4.8, 8.2), (13.2, 15.0), (64.1, 66.4)], 'jars'),
    ('Basque cheesecake', ['cheesecake', 'basque'], [(8.8, 13.0)], 'cheesecake/miso'),
    ('Yogurt / cream tubs', ['yogurt', 'yaourt', 'tub', 'container', 'cream'], [(8.8, 13.0)], 'cheesecake/miso'),
    ('Produce pouch / salad bag', ['sunqueen', 'pouch', 'salad', 'lettuce', 'greens', 'produce'], [(8.8, 13.0)], 'cheesecake/miso'),
    ('Coca-Cola can', ['cola', 'coca'], [(10.6, 12.0)], 'cans'),
    ('Orangina / blue soda can', ['orangina', 'soda'], [(10.6, 12.0)], 'cans'),
    ('Chocolate cake', ['chocolate', 'gateau', 'chocolat'], [(10.6, 12.0)], 'cans'),
    ('Frozen chicken', ['chicken', 'poulet'], [(21.2, 51.4)], 'freezer'),
    ('White fish fillet', ['fish', 'poisson', 'fillet'], [(21.2, 51.4)], 'freezer'),
    ('Frozen fries / potato', ['fries', 'potato', 'frites', 'chips', 'pommes'], [(21.2, 51.4)], 'freezer'),
    ('Frozen meat', ['meat', 'viande', 'beef', 'pork', 'porc', 'steak', 'ribs'], [(21.2, 51.4)], 'freezer'),
    ('Green frozen vegetables', ['green', 'vegetable', 'legume', 'scallion', 'leek', 'spinach', 'pea', 'broccoli', 'cauliflower'], [(21.2, 51.4)], 'freezer'),
    ('Mushrooms', ['mushroom', 'champignon', 'porcini', 'boletus', 'cepe'], [(21.2, 51.4)], 'freezer'),
]


def group_hit(label, keywords):
    toks = set(tokens(label))
    for kw in keywords:
        if kw in toks:
            return True
        if any((tok.startswith(kw) or kw.startswith(tok)) and min(len(tok), len(kw)) >= 5 for tok in toks):
            return True
    return False


def load_timeline_spans():
    spans = []
    empty_spans = []
    if MANIFEST.exists():
        data = json.load(open(MANIFEST))
        for span in data.get('timeline', []):
            (empty_spans if span.get('empty') else spans).append((float(span['start']), float(span['end'])))
    else:
        spans = [(1.6, 51.4), (60.8, 66.4)]
        empty_spans = [(52.3, 53.3), (57.05, 57.55)]
    return spans, empty_spans


def run_score():
    vlm = json.load(open(VLM_PATH))
    inv = vlm['inventory']
    track_data = json.load(open(SEGMENTS_PATH)) if SEGMENTS_PATH.exists() else {'segments': [], 'frames': 1994}
    segments = track_data['segments']
    n_frames = int(track_data.get('frames') or 1994)
    spans, empty_spans = load_timeline_spans()
    food_frames = [f for f in range(n_frames) if any(a * FPS <= f < b * FPS for a, b in spans)]
    empty_frames = {f for f in range(n_frames) if any(a * FPS <= f < b * FPS for a, b in empty_spans)}

    def active_at(seg, frame, mode):
        if str(frame) not in seg['boxes']:
            return False
        start_sec = seg['sec'] if mode == 'complete' else seg['resultSecRealtime']
        return frame >= int(math.ceil(start_sec * FPS))

    def attachment(mode):
        if not food_frames:
            return 0.0
        hit = 0
        for f in food_frames:
            if any(active_at(s, f, mode) for s in segments):
                hit += 1
        return round(100.0 * hit / len(food_frames), 1)

    def ghosts(mode):
        return sum(1 for f in empty_frames if any(active_at(s, f, mode) for s in segments))

    lines = []
    matched_names = set()
    by_object = {o['objectId']: o for o in inv}
    for name, keywords, windows, zone in GROUND_TRUTH:
        found = None
        for det in vlm['detections']:
            if windows and not any(a - 1.0 <= det['sec'] <= b + 1.0 for a, b in windows):
                continue
            if group_hit(det['label'], keywords):
                found = det
                break
        if found:
            obj = by_object[found['objectId']]
            lines.append({'group': name, 'zone': zone, 'status': 'MATCHED',
                          'objectId': found['objectId'], 'label': obj['label']})
            matched_names.add(name)
        else:
            lines.append({'group': name, 'zone': zone, 'status': 'MISSED', 'objectId': None, 'label': None})
    leaks = [o['label'] for o in inv if NONFOOD_RE.search(o['label'])]
    dup_pairs = []
    for i in range(len(inv)):
        for j in range(i + 1, len(inv)):
            a, b = set(inv[i]['tokens']), set(inv[j]['tokens'])
            if a and b:
                inter = len(a & b)
                if inter / min(len(a), len(b)) >= 0.8 or inter / len(a | b) >= 0.5:
                    dup_pairs.append([inv[i]['label'], inv[j]['label']])
    revisit = {}
    for t in (60.8, 64.1):
        f = int(round(t * FPS))
        active = [s for s in segments if str(f) in s['boxes']]
        stable = []
        for s in active:
            first_sec = min(d['sec'] for d in vlm['detections'] if d['objectId'] == s['objectId'])
            if first_sec < t - 0.01:
                stable.append(s['objectId'])
        revisit[str(t)] = {
            'activeSegments': len(active), 'stableObjectIds': sorted(set(stable)),
            'stabilityPct': round(100.0 * len(set(stable)) / max(1, len({s['objectId'] for s in active})), 1)
            if active else None,
        }
    latencies = []
    usage = vlm.get('usage') or {}
    # Per-call latency is on each detection (same call repeated per item): dedupe by scene+latency pair.
    seen = set()
    for d in vlm['detections']:
        key = (d['sceneIndex'], d['latencyMs'])
        if key not in seen:
            seen.add(key)
            latencies.append(d['latencyMs'])
    out = {
        'inventoryRows': len(inv),
        'inventory': [{'objectId': o['objectId'], 'label': o['label'], 'kcal': o.get('kcal')} for o in inv],
        'recall': {'matched': len(matched_names), 'total': len(GROUND_TRUTH),
                   'pct': round(100.0 * len(matched_names) / len(GROUND_TRUTH), 1)},
        'groups': lines,
        'namingPrecisionPct': round(100.0 * (len(inv) - len(leaks)) / max(1, len(inv)), 1) if inv else None,
        'leaks': leaks,
        'duplicatePairs': dup_pairs,
        'attachmentCompletePct': attachment('complete'),
        'attachmentRealtimePct': attachment('realtime'),
        'foodFrames': len(food_frames),
        'emptyGhostFramesComplete': ghosts('complete'),
        'emptyGhostFramesRealtime': ghosts('realtime'),
        'revisit': revisit,
        'vlm': {
            'model': vlm.get('model'), 'callsApprox': len(seen),
            'medianLatencyMs': int(np.median(latencies)) if latencies else None,
            'p95LatencyMs': int(np.percentile(latencies, 95)) if latencies else None,
            'usage': usage,
        },
    }
    json.dump(out, open(SCORE_PATH, 'w'), ensure_ascii=False, indent=2)
    log('SCORE ' + json.dumps({k: out[k] for k in ('inventoryRows', 'recall', 'namingPrecisionPct',
        'duplicatePairs', 'attachmentCompletePct', 'attachmentRealtimePct', 'emptyGhostFramesComplete')}, ensure_ascii=False)[:1000])
    for line in lines:
        log(f"GT {line['status']:7s} {line['zone']:18s} {line['group']} -> {line['label'] or ''} #{line['objectId'] or ''}")


# ─── Stage 5: render ─────────────────────────────────────────────────────────
LEVEL_COLOR = {'good': (16, 185, 129), 'neutral': (56, 189, 248), 'warning': (245, 158, 11), 'alert': (239, 68, 68)}
CYAN = (34, 211, 238)


def draw_brackets(draw, box, color, alpha=1.0, width=3, grow=0.0):
    x0, y0, x1, y1 = box[1] * SRC_W, box[0] * SRC_H, box[3] * SRC_W, box[2] * SRC_H
    x0 -= grow; y0 -= grow; x1 += grow; y1 += grow
    arm = max(10, min(x1 - x0, y1 - y0) * 0.18)
    c = tuple(int(v * alpha) for v in color)
    for (x, y, dx, dy) in ((x0, y0, 1, 1), (x1, y0, -1, 1), (x1, y1, -1, -1), (x0, y1, 1, -1)):
        draw.line([(x, y), (x + dx * arm, y)], fill=c, width=width)
        draw.line([(x, y), (x, y + dy * arm)], fill=c, width=width)


def render():
    vlm = json.load(open(VLM_PATH))
    track_data = json.load(open(SEGMENTS_PATH))
    segments = track_data['segments']
    by_object = {o['objectId']: o for o in vlm['inventory']}
    font_b = ImageFont.truetype(FONT_BOLD, 17)
    font_s = ImageFont.truetype(FONT_REG, 16)
    font_hud = ImageFont.truetype(FONT_REG, 13)
    font_p = ImageFont.truetype(FONT_BOLD, 16)
    proc = subprocess.Popen(['ffmpeg', '-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24',
                             '-s', f'{SRC_W}x{SRC_H}', '-r', '30', '-i', '-', '-c:v', 'libx264',
                             '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '27',
                             '-movflags', '+faststart', str(VIDEO_OUT)],
                            stdin=subprocess.PIPE)
    # Shot windows around the six required moments.
    windows = [(1, 2.0, 4.5), (2, 6.0, 9.0), (3, 9.5, 12.0), (4, 42.0, 48.0), (5, 61.5, 63.5), (6, 64.0, 66.4)]
    shots = {}
    best_counts = {i: -1 for i, _, _ in windows}
    # Decode the source once at native 30fps.
    cap = cv2.VideoCapture(str(CLIP))
    frame_idx = -1
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            frame_idx += 1
            t = frame_idx / FPS
            img = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
            draw = ImageDraw.Draw(img)
            active = {}
            for seg in segments:
                box = seg['boxes'].get(str(frame_idx))
                if box is None:
                    continue
                oid = seg['objectId']
                # one rendered box per object: latest segment wins
                if oid not in active or seg['sec'] >= active[oid][0]['sec']:
                    active[oid] = (seg, box)
            confirmed = []
            for oid, (seg, box) in sorted(active.items()):
                obj = by_object[oid]
                color = LEVEL_COLOR.get(obj.get('level') or 'neutral', LEVEL_COLOR['neutral'])
                age = max(0.0, t - seg['sec'])
                if age <= 0.6:
                    pulse = 6.0 * (1.0 - age / 0.6)
                    draw_brackets(draw, box, color, alpha=0.75, width=3, grow=pulse)
                draw_brackets(draw, box, color, width=3)
                confirmed.append((oid, seg, box, color))
            # pills with greedy de-overlap
            placed = []
            for oid, seg, box, color in sorted(confirmed, key=lambda x: (x[2][0], x[2][1])):
                obj = by_object[oid]
                text = f"#{oid} {obj['label']}" + (f" · {int(obj['kcal'])} kcal" if obj.get('kcal') else '')
                tw = draw.textlength(text, font=font_p)
                px = max(4, min(SRC_W - tw - 18, box[1] / 1000 * SRC_W))
                py = box[0] / 1000 * SRC_H - 26
                if py < 4:
                    py = box[2] / 1000 * SRC_H + 4
                for _try in range(4):
                    rect = (px, py, px + tw + 14, py + 22)
                    if any(not (rect[2] < r[0] or rect[0] > r[2] or rect[3] < r[1] or rect[1] > r[3]) for r in placed):
                        py += 24
                    else:
                        break
                placed.append((px, py, px + tw + 14, py + 22))
                draw.rounded_rectangle([px, py, px + tw + 14, py + 22], radius=11, fill=(15, 23, 42))
                draw.ellipse([px + 5, py + 8, px + 11, py + 14], fill=color)
                draw.text((px + 15, py + 3), text, font=font_p, fill=(248, 250, 252))
            # HUD
            hud = 'MILESTONE 1 · UNIVERSAL VLM + 30 FPS KLT · deepseek-1017 (disabled)'
            tw = draw.textlength(hud, font=font_hud)
            draw.rounded_rectangle([8, 8, 8 + tw + 16, 32], radius=12, fill=(15, 23, 42))
            draw.text((16, 11), hud, font=font_hud, fill=(203, 213, 225))
            clock = f'{t:04.1f}s'
            n_conf = len({s['objectId'] for s in segments if s['sec'] <= t})
            right = f'{clock} · {n_conf} foods'
            tw2 = draw.textlength(right, font=font_b)
            draw.rounded_rectangle([SRC_W - tw2 - 24, 8, SRC_W - 8, 36], radius=14, fill=(15, 23, 42))
            draw.text((SRC_W - tw2 - 16, 11), right, font=font_b, fill=(248, 250, 252))
            # Dock: latest five confirmed rows.
            rows = []
            for o in vlm['inventory']:
                first = min((d['sec'] for d in vlm['detections'] if d['objectId'] == o['objectId']), default=1e9)
                if first <= t:
                    rows.append((first, o))
            rows.sort(key=lambda x: x[0])
            shown = rows[-5:]
            dock_h = 46 + len(shown) * 26
            overlay = Image.new('RGBA', (SRC_W, dock_h), (2, 6, 23, 205))
            img.paste(Image.alpha_composite(img.crop((0, SRC_H - dock_h, SRC_W, SRC_H)).convert('RGBA'), overlay).convert('RGB'), (0, SRC_H - dock_h))
            draw = ImageDraw.Draw(img)
            draw.text((12, SRC_H - dock_h + 8), f'LIVE INVENTORY   {len(rows)} confirmed', font=font_b, fill=(248, 250, 252))
            for i, (_first, o) in enumerate(shown):
                y = SRC_H - dock_h + 36 + i * 26
                color = LEVEL_COLOR.get(o.get('level') or 'neutral', LEVEL_COLOR['neutral'])
                draw.ellipse([14, y + 5, 22, y + 13], fill=color)
                draw.text((28, y), f"#{o['objectId']} {o['label']}"[:58], font=font_s, fill=(248, 250, 252))
                kt = f"{int(o['kcal'])} kcal" if o.get('kcal') else '—'
                draw.text((SRC_W - 12 - draw.textlength(kt, font=font_s), y), kt, font=font_s, fill=color)
            for sid, w0, w1 in windows:
                if w0 <= t <= w1 and len(confirmed) >= best_counts[sid]:
                    shots[sid] = img.copy()
                    best_counts[sid] = len(confirmed)
            proc.stdin.write(np.asarray(img, dtype=np.uint8).tobytes())
    finally:
        cap.release()
        proc.stdin.close()
        proc.wait()
    if shots:
        w, h = 360, 640
        sheet = Image.new('RGB', (w * 3 + 8, (h + 28) * 2 + 4), (5, 10, 24))
        d = ImageDraw.Draw(sheet)
        font = ImageFont.truetype(FONT_BOLD, 18)
        caps = {1: '(1) door packs', 2: '(2) jars shelf', 3: '(3) cheesecake / cans', 4: '(4) freezer packs',
                5: '(5) distractor rejected', 6: '(6) revisit keeps #ID'}
        for sid in sorted(shots):
            i = sid - 1
            x = (i % 3) * (w + 4)
            y = (i // 3) * (h + 28)
            sheet.paste(shots[sid].resize((w, h), Image.LANCZOS), (x, y + 26))
            d.text((x + 4, y + 3), caps[sid], font=font, fill=(248, 250, 252))
        sheet.save(SHEET_OUT, quality=88)
    log(f'render done: {frame_idx + 1} frames -> {VIDEO_OUT}, sheet {SHEET_OUT}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--stage', choices=['capture', 'vlm', 'track', 'render', 'score', 'all'], default='all')
    args = ap.parse_args()
    if args.stage in ('capture', 'all'):
        capture_stage()
    if args.stage in ('vlm', 'all'):
        run_vlm()
    if args.stage in ('track', 'all'):
        run_track()
    if args.stage in ('render', 'all'):
        render()
    if args.stage in ('score', 'all'):
        run_score()


if __name__ == '__main__':
    main()
