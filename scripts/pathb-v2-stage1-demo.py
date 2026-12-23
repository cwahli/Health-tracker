#!/usr/bin/env python3
"""Contract #934 Step 1 - Path B v2 rebuild: 30fps spotter tracking, context
crops, async VLM two-stage visibility, rendered demo video.

Stages (cached JSON between stages):
  --track   run YOLOE-26n spotter at 15 Hz over the unmodified 1x clip + IoU tracker
  --vlm     serial montage classification through OpenKodo (deepseek-1017 disabled)
  --render  annotated 30fps video with two-stage visibility + Path B v2 HUD
  --score   22-group recall/precision/duplicates/attachment/revisit

No Gemini calls. The OpenKodo key is read from OPENKODO_API_KEY and never printed.
"""
import argparse
import base64
import json
import math
import os
import subprocess
import sys
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

import onnxruntime as ort
from PIL import Image, ImageDraw, ImageFont

ROOT = Path('/home/agentuser/.fleet/runtime-ht')
CLIP = ROOT / '.cache/live-compare/live_food_720p.mp4'
SPOTTER = Path('/tmp/pathb-v2/spotter_512.onnx')
WORK = Path('/tmp/opencode/pathb-stage1')
WORK.mkdir(parents=True, exist_ok=True)
SRC_W, SRC_H, SRC_FPS = 720, 1280, 30
PROC_EVERY = 2                    # 30fps -> 15Hz spotter
PROC_FPS = SRC_FPS // PROC_EVERY
SPOT_THRESHOLD = 0.10
NMS_IOU = 0.45
CONFIRM_HITS = 3
MAX_MISSED = 10                   # 10 detector updates at 15Hz = 0.67s hold
OPENKODO_BASE = (os.environ.get('OPENKODO_BASE_URL') or 'https://api.openkodo.dev/v1').rstrip('/')
OPENKODO_KEY = (os.environ.get('OPENKODO_API_KEY') or '').strip()
VLM_MODEL = 'deepseek-v4.1-flash-1017'
FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
FONT_REG = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'

TRACKS_PATH = WORK / 'tracks.json'
VLM_PATH = WORK / 'vlm-results.json'
VIDEO_OUT = WORK / 'stage1_montage_working_demo.mp4'
SHEET_OUT = WORK / 'stage1_montage_contact_sheet.jpg'
SCORE_PATH = WORK / 'scorecard.json'


def log(*a):
    print('[pathb]', *a, flush=True)


def frames_gray(w, h, fps):
    """Yield (index, PIL RGB image) from the clip at `fps` via ffmpeg."""
    cmd = ['ffmpeg', '-v', 'error', '-i', str(CLIP), '-vf', f'fps={fps},scale={w}:{h}', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    size = w * h * 3
    idx = 0
    try:
        while True:
            buf = proc.stdout.read(size)
            if len(buf) < size:
                break
            yield idx, Image.frombytes('RGB', (w, h), buf)
            idx += 1
    finally:
        proc.kill()



def structural_ok(box):
    """Reject fridge walls / drawer fronts / shelf ledges before tracking."""
    w = box[2] - box[0]
    h = box[3] - box[1]
    if w <= 0 or h <= 0:
        return False
    area = w * h
    if area > 0.22:                                   # oversized structural panel
        return False
    if w > 0.78 and h < 0.30:                         # full-width horizontal bar
        return False
    ar = w / h
    if ar > 5.5 or ar < 0.18:                         # extreme strip
        return False
    edge = box[0] < 0.02 or box[1] < 0.02 or box[2] > 0.98 or box[3] > 0.98
    if edge and (ar > 3.5 or ar < 0.28):              # edge-hugging thin strip
        return False
    return True


def nms(dets, iou_thr=NMS_IOU):
    dets = sorted(dets, key=lambda d: -d['score'])
    kept = []
    for d in dets:
        if all(iou(d['box'], k['box']) < iou_thr for k in kept):
            kept.append(d)
    return kept


def iou(a, b):
    x0 = max(a[0], b[0]); y0 = max(a[1], b[1])
    x1 = min(a[2], b[2]); y1 = min(a[3], b[3])
    iw = max(0.0, x1 - x0); ih = max(0.0, y1 - y0)
    inter = iw * ih
    ua = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1]) + max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


# ─── Stage: track ────────────────────────────────────────────────────────────
def run_track():
    sess = ort.InferenceSession(str(SPOTTER), providers=['CPUExecutionProvider'])
    tracks = []
    finished = []
    next_id = 1
    frame_no = 0
    for idx, img in frames_gray(SRC_W, SRC_H, PROC_FPS):
        frame_no = idx
        small = img.resize((512, 512))
        import numpy as np
        x = np.asarray(small, dtype=np.float32).transpose(2, 0, 1)[None] / 255.0
        out = sess.run(None, {'images': x})[0][0]
        dets = []
        for row in out:
            x1, y1, x2, y2, score = float(row[0]), float(row[1]), float(row[2]), float(row[3]), float(row[4])
            if score < SPOT_THRESHOLD:
                continue
            box = [max(0.0, x1) / 512, max(0.0, y1) / 512, min(512.0, x2) / 512, min(512.0, y2) / 512]
            if box[2] - box[0] < 0.02 or box[3] - box[1] < 0.02:
                continue
            if not structural_ok(box):
                continue
            dets.append({'box': box, 'score': score})
        dets = nms(dets)
        # associate: predicted boxes with velocity, greedy IoU
        for tr in tracks:
            last = tr['boxes'][-1]
            if len(tr['boxes']) >= 2:
                prev = tr['boxes'][-2]
                vel = [(last[k] - prev[k]) for k in range(4)]
            else:
                vel = [0, 0, 0, 0]
            tr['_pred'] = [last[k] + vel[k] * min(1, (idx - tr['last_idx'])) for k in range(4)]
            tr['_matched'] = None
        pairs = []
        for det in dets:
            for tr in tracks:
                if tr['_matched'] is not None:
                    continue
                ov = iou(det['box'], tr['_pred'])
                if ov >= 0.15:
                    pairs.append((ov, tr, det))
        pairs.sort(key=lambda p: -p[0])
        used = set()
        for ov, tr, det in pairs:
            if id(tr) in used or tr['_matched'] is not None or id(det) in used:
                continue
            tr['_matched'] = det
            tr['boxes'].append(det['box'])
            tr['scores'].append(det['score'])
            tr['frames'].append(idx)
            tr['last_idx'] = idx
            tr['hits'] += 1
            used.add(id(det))
        for tr in tracks:
            if tr['_matched'] is None:
                tr['missed'] += 1
        for det in dets:
            if id(det) in used:
                continue
            tracks.append({
                'id': next_id, 'boxes': [det['box']], 'scores': [det['score']], 'frames': [idx],
                'first_idx': idx, 'last_idx': idx, 'hits': 1, 'missed': 0,
            })
            next_id += 1
        still = []
        for tr in tracks:
            if tr['missed'] > MAX_MISSED:
                if tr['hits'] >= CONFIRM_HITS:
                    finished.append(tr)
            else:
                still.append(tr)
        tracks = still
        if idx % 150 == 0:
            log(f'frame {idx} tracks {len(tracks)}')
    finished.extend(tracks)
    confirmed = []
    for tr in finished:
        if tr['hits'] < CONFIRM_HITS:
            continue
        # best crop = max area box
        best = max(range(len(tr['boxes'])), key=lambda i: (tr['boxes'][i][2] - tr['boxes'][i][0]) * (tr['boxes'][i][3] - tr['boxes'][i][1]))
        confirmed.append({
            'trackId': tr['id'],
            'firstFrame': tr['first_idx'],
            'lastFrame': tr['last_idx'],
            'firstSec': round(tr['first_idx'] / PROC_FPS, 2),
            'lastSec': round(tr['last_idx'] / PROC_FPS, 2),
            'hits': tr['hits'],
            'durationSec': round((tr['last_idx'] - tr['first_idx']) / PROC_FPS, 2),
            'bestFrame': tr['frames'][best],
            'bestBox': tr['boxes'][best],
            'bestScore': tr['scores'][best],
            'boxesByProcFrame': {str(tr['frames'][i]): b for i, b in enumerate(tr['boxes'])},
        })
    confirmed.sort(key=lambda t: t['firstFrame'])
    # post-hoc appearance merge: same span + same best-box location = one object
    merged = []
    for t in confirmed:
        hit = None
        for m in merged:
            if abs(m['bestBox'][0] - t['bestBox'][0]) < 0.05 and abs(m['bestBox'][1] - t['bestBox'][1]) < 0.05 \
               and abs(m['firstSec'] - t['firstSec']) < 1.0:
                hit = m
                break
        if hit:
            hit['mergedIds'].append(t['trackId'])
        else:
            t['mergedIds'] = [t['trackId']]
            merged.append(t)
    for i, t in enumerate(merged):
        t['trackId'] = i + 1
    json.dump({'procFps': PROC_FPS, 'frames': frame_no + 1, 'tracks': merged}, open(TRACKS_PATH, 'w'))
    log(f'tracks: {len(confirmed)} confirmed -> {len(merged)} merged, saved {TRACKS_PATH}')



# ─── Stage: vlm (context crops -> numbered montage -> serial OpenKodo) ─────
def extract_frame(sec, long_edge=1024):
    out = WORK / f'frame_{sec:.2f}.jpg'
    if not out.exists():
        subprocess.run(['ffmpeg', '-y', '-v', 'error', '-ss', f'{sec:.3f}', '-i', str(CLIP),
                        '-frames:v', '1', '-vf', f'scale={long_edge}:-2', str(out)], check=True)
    return Image.open(out).convert('RGB')


def context_crop(img, box, margin=0.18):
    W, H = img.size
    x0, y0, x1, y1 = box
    w = x1 - x0; h = y1 - y0
    x0 = max(0.0, x0 - w * margin); y0 = max(0.0, y0 - h * margin)
    x1 = min(1.0, x1 + w * margin); y1 = min(1.0, y1 + h * margin)
    return img.crop((int(x0 * W), int(y0 * H), int(x1 * W), int(y1 * H)))


def build_montage(cells):
    """2x4 numbered 1024x512 montage of context crops."""
    cell_w, cell_h = 256, 256
    sheet = Image.new('RGB', (cell_w * 4, cell_h * 2), (11, 17, 32))
    draw = ImageDraw.Draw(sheet)
    font = ImageFont.truetype(FONT, 22)
    for i, cell in enumerate(cells):
        img = cell['crop'].resize((cell_w, cell_h), Image.LANCZOS)
        col, row = i % 4, i // 4
        sheet.paste(img, (col * cell_w, row * cell_h))
        draw.rectangle([col * cell_w + 4, row * cell_h + 4, col * cell_w + 48, row * cell_h + 32], fill=(15, 23, 42))
        draw.text((col * cell_w + 10, row * cell_h + 6), f'[{i + 1}]', font=font, fill=(248, 250, 252))
    path = WORK / f'montage_{cells[0]["batch"]:02d}.jpg'
    sheet.save(path, quality=88)
    return path


def openkodo_call(montage_path, already_labels):
    b64 = base64.b64encode(montage_path.read_bytes()).decode()
    prompt = (
        'This is a numbered montage of fridge/freezer object crops with 18% shelf context, labeled [1]..[N]. '
        + (f'Already confirmed labels this session: {json.dumps(already_labels)}. Reuse the exact same canonical name when a cell is one of them. ' if already_labels else '')
        + 'For EACH cell return JSON cells[]: {cell, is_food (true only for edible food/drink), '
          'label (specific bilingual name "Local / English"), calories (number or null), '
          'level ("good"|"neutral"|"warning"|"alert")}. '
          'Non-food (water pitcher, kettle, fridge drawer/shelf/panel, wall, hand, utensil) must be is_food:false with empty label. '
          'Return ONLY {"cells":[...]}'
    )
    body = {
        'model': VLM_MODEL,
        'messages': [{'role': 'user', 'content': [
            {'type': 'text', 'text': prompt},
            {'type': 'image_url', 'image_url': {'url': f'data:image/jpeg;base64,{b64}'}},
        ]}],
        'response_format': {'type': 'json_object'},
        'max_tokens': 1500,
        'temperature': 0.1,
        'thinking': {'type': 'disabled'},
    }
    req = urllib.request.Request(OPENKODO_BASE + '/chat/completions',
                                 data=json.dumps(body).encode(),
                                 headers={'Authorization': f'Bearer {OPENKODO_KEY}', 'Content-Type': 'application/json'})
    started = time.time()
    with urllib.request.urlopen(req, timeout=120) as res:
        payload = json.loads(res.read())
    ms = int((time.time() - started) * 1000)
    content = payload.get('choices', [{}])[0].get('message', {}).get('content', '')
    usage = payload.get('usage') or {}
    cells = []
    try:
        text = content.strip()
        if text.startswith('```'):
            text = text.split('```')[1]
            text = text[text.find('{'):]
        cells = json.loads(text).get('cells', [])
    except Exception:
        cells = []
    return {'cells': cells, 'latencyMs': ms, 'usage': usage}


def canonical(label):
    import re
    toks = set(re.findall(r'[a-z0-9à-ÿ]+', str(label).lower()))
    return {t for t in toks if len(t) >= 3 and t not in {'food', 'frozen', 'fresh', 'pack', 'bag', 'container', 'the', 'and', 'with'}}


def same_item(a, b):
    a, b = set(a or []), set(b or [])
    if not a or not b:
        return False
    inter = len(a & b)
    if inter == 0:
        return False
    jac = inter / len(a | b)
    cont = inter / min(len(a), len(b))
    return jac >= 0.5 or cont >= 0.8


def run_vlm():
    if not OPENKODO_KEY:
        raise SystemExit('OPENKODO_API_KEY missing')
    data = json.load(open(TRACKS_PATH))
    all_tracks = data['tracks']
    frame_cache = {}

    def crop_for(tr):
        sec = round(tr['firstSec'], 2)
        if sec not in frame_cache:
            frame_cache[sec] = extract_frame(sec)
        return context_crop(frame_cache[sec], tr['bestBox'])

    def a_hash(crop):
        g = crop.convert('L').resize((8, 8), Image.LANCZOS)
        px = list(g.getdata())
        avg = sum(px) / len(px)
        return ''.join('1' if p >= avg else '0' for p in px)

    def hist_of(crop):
        h = crop.convert('RGB').resize((32, 32)).histogram()
        out = []
        for ch in range(3):
            for b in range(4):
                out.append(sum(h[ch * 256 + b * 64:ch * 256 + (b + 1) * 64]))
        total = sum(out) or 1
        return [v / total for v in out]

    def hist_cos(a, b):
        return sum(x * y for x, y in zip(a, b))

    def hash_dist(a, b):
        return sum(1 for x, y in zip(a, b) if x != y)

    def meta_for(tr):
        if 'crop' not in tr:
            crop = crop_for(tr)
            tr['crop'] = crop
            tr['ahash'] = a_hash(crop)
            tr['hist'] = hist_of(crop)
            hsv = crop.convert('HSV').resize((32, 32))
            px = list(hsv.getdata())
            tr['sat'] = sum(p[1] for p in px) / len(px)
            gp = list(crop.convert('L').resize((32, 32)).getdata())
            edges = 0
            for y in range(31):
                for x in range(31):
                    i = y * 32 + x
                    edges += abs(gp[i] - gp[i + 1]) + abs(gp[i] - gp[i + 32])
            tr['edge'] = edges / (31 * 31 * 2)
        return tr

    def food_priority(tr):
        m = meta_for(tr)
        b = tr['bestBox']
        area = max(0.0, (b[2] - b[0]) * (b[3] - b[1]))
        size_penalty = 0.15 if area > 0.18 else 1.0
        colour = max(0.1, min(2.0, m['sat'] / 40.0))
        texture = max(0.1, min(1.5, m['edge'] / 12.0))
        return tr['durationSec'] * (tr['bestScore'] or 0.1) * size_penalty * colour * texture

    def is_flat_structure(tr):
        m = meta_for(tr)
        return m['sat'] < 28 and m['edge'] < 9

    pending = [t for t in all_tracks if not is_flat_structure(t)]
    pending.sort(key=lambda tr: tr['firstSec'])
    log(f'pending tracks after structural+colour filter: {len(pending)} / {len(all_tracks)}')

    rows = []
    inventory = []
    confirmed = []
    t = 0.0
    batches = 0
    while pending:
        pending_ids = {tr['trackId'] for tr in pending}
        visible = [tr for tr in pending if tr['firstSec'] <= t + 0.01 and tr['lastSec'] >= t - 0.5]
        visible_ids = {tr['trackId'] for tr in visible}
        recent = [tr for tr in pending
                  if tr['trackId'] in pending_ids and tr['trackId'] not in visible_ids
                  and tr['firstSec'] <= t + 0.01 and t - tr['firstSec'] <= 8]
        pool = sorted(visible, key=lambda tr: -food_priority(tr)) + sorted(recent, key=lambda tr: -food_priority(tr))
        batch = []
        for tr in pool:
            m = meta_for(tr)
            dup = None
            for c in confirmed:
                if hash_dist(m['ahash'], c['ahash']) <= 8 or hist_cos(m['hist'], c['hist']) >= 0.985:
                    if iou(tr['bestBox'], c['box']) >= 0.25 or abs(tr['firstSec'] - c['firstSec']) <= 6.0:
                        dup = c
                        break
            if dup:
                rows.append({'trackId': tr['trackId'], 'sec': round(tr['firstSec'], 2), 'tSend': round(t, 2),
                             'tResult': round(t, 2), 'isFood': True, 'label': dup['label'], 'kcal': dup['kcal'],
                             'level': dup['level'], 'objectId': dup['objectId'], 'preDeduped': True})
                pending.remove(tr)
                continue
            if any(hash_dist(m['ahash'], meta_for(q)['ahash']) <= 6 for q in batch):
                pending.remove(tr)
                continue
            batch.append(tr)
            if len(batch) >= 8:
                break
        if not batch:
            if not pending:
                break
            nxt = min(tr['firstSec'] for tr in pending)
            if nxt > t:
                t = nxt
            else:
                t += 0.5
            if t > 200:
                break
            continue
        t_send = max(t, max(tr['firstSec'] for tr in batch))
        cells = [{'batch': batches + 1, 'trackId': tr['trackId'], 'crop': meta_for(tr)['crop'], 'sec': tr['firstSec']}
                 for tr in batch]
        batches += 1
        montage = build_montage(cells)
        res = openkodo_call(montage, [o['label'] for o in inventory][:20])
        t = t_send + res['latencyMs'] / 1000.0
        log(f'batch {batches}: {len(cells)} cells, latency {res["latencyMs"]}ms, t_send {t_send:.1f}s -> t_result {t:.1f}s, tokens {res["usage"].get("total_tokens")}, pending {len(pending)}')
        for k, cell in enumerate(cells):
            tr = next(x for x in batch if x['trackId'] == cell['trackId'])
            answer = next((c for c in res['cells'] if int(c.get('cell', 0)) == k + 1), None)
            row = {'trackId': tr['trackId'], 'sec': round(cell['sec'], 2), 'tSend': round(t_send, 2), 'tResult': round(t, 2),
                   'isFood': bool(answer and answer.get('is_food')), 'label': (answer or {}).get('label') or '',
                   'kcal': (answer or {}).get('calories'), 'level': (answer or {}).get('level') or 'neutral', 'objectId': None}
            if row['isFood'] and row['label']:
                toks = canonical(row['label'])
                hit = next((inv for inv in inventory if same_item(inv['tokens'], toks)), None)
                if hit:
                    row['objectId'] = hit['objectId']
                    row['tResult'] = round(t_send, 2)
                    hit['lastResultSec'] = t
                else:
                    m = meta_for(tr)
                    obj = {'objectId': len(inventory) + 1, 'label': row['label'], 'kcal': row['kcal'], 'level': row['level'],
                           'tokens': sorted(toks), 'firstResultSec': t, 'lastResultSec': t,
                           'ahash': m['ahash'], 'hist': m['hist'], 'box': tr['bestBox'], 'firstSec': tr['firstSec']}
                    inventory.append(obj)
                    confirmed.append(obj)
                    row['objectId'] = obj['objectId']
            rows.append(row)
            pending.remove(tr)
    json.dump({'tracks': rows, 'inventory': inventory, 'model': VLM_MODEL, 'usage': {'calls': batches}},
              open(VLM_PATH, 'w'), ensure_ascii=False, indent=2)
    log(f'vlm done: {len(inventory)} confirmed foods from {batches} batches -> {VLM_PATH}')


# ─── Stage: render (two-stage visibility + Path B v2 HUD/dock) ──────────────
LEVEL_COLOR = {'good': (16, 185, 129), 'neutral': (56, 189, 248), 'warning': (245, 158, 11), 'alert': (239, 68, 68)}


def display_label(label):
    """DejaVu has no CJK: keep the Latin half so no tofu boxes render."""
    import re
    text = re.sub(r'[^\x00-\x7f\u00c0-\u00ff]', '', str(label or ''))
    text = text.replace(' /', ' ').replace('/ ', '').strip(' /|·')
    return text or str(label or '')[:24]
CYAN = (34, 211, 238)
WHITE = (248, 250, 252)


def track_box_at(tr, sec, proc_fps):
    """Latest known box at or before sec (None when stale)."""
    best = None
    best_sec = -1
    for key, box in tr['boxesByProcFrame'].items():
        s = int(key) / proc_fps
        if s <= sec and s > best_sec:
            best = box
            best_sec = s
    return (best, best_sec) if best and sec - best_sec <= 1.0 else (None, best_sec)


def brackets(draw, box, W, H, color, alpha, arm_frac=0.18, width=3, grow=0.0):
    x0, y0, x1, y1 = box[0] * W, box[1] * H, box[2] * W, box[3] * H
    x0 -= grow; y0 -= grow; x1 += grow; y1 += grow
    arm = max(8, min((x1 - x0), (y1 - y0)) * arm_frac)
    c = tuple(int(v * alpha) for v in color)
    for (x, y, dx, dy) in ((x0, y0, 1, 1), (x1, y0, -1, 1), (x1, y1, -1, -1), (x0, y1, 1, -1)):
        draw.line([(x, y), (x + dx * arm, y)], fill=c, width=width)
        draw.line([(x, y), (x, y + dy * arm)], fill=c, width=width)


def render():
    data = json.load(open(TRACKS_PATH))
    proc_fps = data['procFps']
    track_meta = {t['trackId']: t for t in data['tracks']}
    # Pre-sorted box timelines + binary search (per-frame linear lookups were
    # O(rows * boxes * frames)).
    box_times = {
        tid: sorted((int(k) / proc_fps, v) for k, v in t['boxesByProcFrame'].items())
        for tid, t in track_meta.items()
    }

    def box_at(tid, sec):
        arr = box_times.get(tid) or []
        lo, hi = 0, len(arr)
        while lo < hi:
            mid = (lo + hi) // 2
            if arr[mid][0] <= sec:
                lo = mid + 1
            else:
                hi = mid
        if lo == 0:
            return None
        sec0, box = arr[lo - 1]
        return box if sec - sec0 <= 1.0 else None

    vlm = json.load(open(VLM_PATH))
    rows = vlm['tracks']
    inventory = vlm['inventory']
    duration = 66.47
    W, H = 720, 1280
    font_b = ImageFont.truetype(FONT, 20)
    font_s = ImageFont.truetype(FONT_REG, 16)
    font_d = ImageFont.truetype(FONT, 15)
    out = subprocess.Popen(['ffmpeg', '-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}',
                            '-r', '30', '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast',
                            '-crf', '27', '-movflags', '+faststart', str(VIDEO_OUT)], stdin=subprocess.PIPE)
    confirmed_frames = 0
    food_frames = 0
    shots = {}
    shot_times = {1.0: 5.0, 2.0: 15.0, 3.0: 22.0, 4.0: 45.0, 5.0: 63.0, 6.0: 64.5}
    nearest = list(shot_times.values())
    frame_no = 0
    cmd = ['ffmpeg', '-v', 'error', '-i', str(CLIP), '-vf', f'fps=30,scale={W}:{H}', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    size = W * H * 3
    try:
        while True:
            buf = proc.stdout.read(size)
            if len(buf) < size:
                break
            t = frame_no / 30.0
            img = Image.frombytes('RGB', (W, H), buf)
            draw = ImageDraw.Draw(img)
            active_rows = []
            for row in rows:
                tr = track_meta.get(row['trackId'])
                if not tr:
                    continue
                box = box_at(row['trackId'], t)
                if not box:
                    continue
                if t < row['tSend']:
                    # Stage 1: subtle unlabeled dim cyan brackets only.
                    brackets(draw, box, W, H, CYAN, 0.35, width=2)
                elif t < row['tResult']:
                    brackets(draw, box, W, H, CYAN, 0.55, width=2)
                elif row['isFood'] and row['objectId']:
                    color = LEVEL_COLOR.get(row['level'], LEVEL_COLOR['neutral'])
                    since = t - row['tResult']
                    if since <= 0.6:
                        pulse = 0.5 + 0.5 * math.sin(since * 20)
                        brackets(draw, box, W, H, color, 0.6 + 0.4 * pulse, width=4, grow=6 * (1 - since / 0.6))
                    brackets(draw, box, W, H, color, 1.0, width=3)
                    x0, y0 = box[0] * W, box[1] * H
                    label = f"#{row['objectId']} {display_label(row['label'])}"
                    kcal = f" · {int(row['kcal'])} kcal" if row.get('kcal') else ''
                    text = label + kcal
                    tw = draw.textlength(text, font=font_d)
                    px = max(4, min(W - tw - 18, x0))
                    py = max(4, y0 - 26)
                    draw.rounded_rectangle([px, py, px + tw + 14, py + 22], radius=11, fill=(15, 23, 42))
                    draw.ellipse([px + 5, py + 8, px + 11, py + 14], fill=color)
                    draw.text((px + 15, py + 3), text, font=font_d, fill=WHITE)
                    active_rows.append(row)
            if active_rows:
                confirmed_frames += 1
            # HUD
            hud = 'STAGE 1 HYBRID · 30 FPS LOCK · deepseek-1017 (disabled)'
            tw = draw.textlength(hud, font=font_s)
            draw.rounded_rectangle([8, 8, 8 + tw + 16, 34], radius=13, fill=(15, 23, 42))
            draw.text((16, 12), hud, font=font_s, fill=(203, 213, 225))
            clock = f'{t:04.1f}s'
            count = f'{len({r["objectId"] for r in rows if r["isFood"] and r["objectId"] and t >= r["tResult"]})} foods'
            tw2 = draw.textlength(f'{clock} · {count}', font=font_b)
            draw.rounded_rectangle([W - tw2 - 24, 8, W - 8, 36], radius=14, fill=(15, 23, 42))
            draw.text((W - tw2 - 16, 11), f'{clock} · {count}', font=font_b, fill=WHITE)
            # Dock
            dock_rows = [r for r in rows if r['isFood'] and r['objectId'] and t >= r['tResult']]
            seen = {}
            for r in dock_rows:
                seen.setdefault(r['objectId'], r)
            dock_rows = sorted(seen.values(), key=lambda r: r['objectId'])[-5:]
            dock_h = 46 + len(dock_rows) * 26
            dock = Image.new('RGBA', (W, dock_h), (2, 6, 23, 205))
            img.paste(Image.alpha_composite(img.crop((0, H - dock_h, W, H)).convert('RGBA'), dock).convert('RGB'), (0, H - dock_h))
            draw = ImageDraw.Draw(img)
            title = f'LIVE INVENTORY   {len(seen)} confirmed'
            draw.text((12, H - dock_h + 8), title, font=font_b, fill=WHITE)
            for i, r in enumerate(dock_rows):
                y = H - dock_h + 36 + i * 26
                color = LEVEL_COLOR.get(r['level'], LEVEL_COLOR['neutral'])
                draw.ellipse([14, y + 5, 22, y + 13], fill=color)
                draw.text((28, y), f"#{r['objectId']} {display_label(r['label'])}"[:58], font=font_s, fill=WHITE)
                kt = f"{int(r['kcal'])} kcal" if r.get('kcal') else '—'
                draw.text((W - 12 - draw.textlength(kt, font=font_s), y), kt, font=font_s, fill=color)
            for idx, at in enumerate(nearest, start=1):
                if abs(t - at) < 1 / 30 and idx not in shots:
                    shots[idx] = img.copy()
            out.stdin.write(img.tobytes())
            frame_no += 1
    finally:
        proc.kill()
        out.stdin.close()
        out.wait()
    for idx, img in shots.items():
        img.save(WORK / f'shot_{idx}.png')
    log(f'render done: {frame_no} frames, confirmed-box frames {confirmed_frames} ({100.0 * confirmed_frames / max(1, frame_no):.1f}%), video {VIDEO_OUT}')



# ─── Stage: score (22-group ground truth) ────────────────────────────────────
GROUND_TRUTH = [
    ('Mustard jar', ['mustard', 'moutarde']), ('Chili sauce jar', ['chili', 'chilli', 'harissa', 'piment']),
    ('Jam jar', ['jam', 'confiture']), ('Honey jar', ['honey', 'miel']),
    ('Mayonnaise jar', ['mayonnaise', 'mayo', 'aioli', 'aïoli']), ('Cured sausage', ['sausage', 'saucisson', 'salami', 'chorizo']),
    ('Cheese pack', ['cheddar', 'cheese', 'fromage']), ('Blue cheese', ['blue cheese', 'roquefort', 'bleu']),
    ('Cheesecake', ['cheesecake', 'gateau', 'gâteau']), ('Yogurt / cream tub', ['yogurt', 'yaourt', 'tofu', 'creme', 'crème', 'fromage blanc']),
    ('Frozen fish', ['fish', 'poisson']), ('Frozen meat', ['meat', 'viande', 'beef', 'bœuf', 'pork', 'porc']),
    ('Frozen peppers', ['pepper', 'poivron']), ('Frozen peas / green veg', ['peas', 'petits pois', 'épinard', 'spinach', 'green']),
    ('Dumplings / mochi', ['dumpling', 'mochi', 'gyoza', 'ravioli']), ('Shrimp', ['shrimp', 'crevette', 'prawn']),
    ('Mixed vegetables', ['vegetable', 'légume', 'legume', 'ragoût']), ('Cauliflower / rice mix', ['cauliflower', 'chou-fleur', 'rice', 'riz']),
    ('Butter', ['butter', 'beurre']), ('Sauce bottle', ['sauce', 'ketchup', 'soy']),
    ('Condiment jar', ['condiment', 'pickle', 'cornichon', 'olive']), ('Green salad bag', ['salad', 'salade', 'lettuce', 'laitue']),
]
import re as _re


def run_score():
    data = json.load(open(TRACKS_PATH))
    vlm = json.load(open(VLM_PATH))
    inv = vlm['inventory']
    rows = vlm['tracks']
    lower = [(o['objectId'], str(o['label']).lower()) for o in inv]
    matched = [name for name, toks in GROUND_TRUTH if any(any(t in lab for t in toks) for _, lab in lower)]
    missed = [name for name, _ in GROUND_TRUTH if name not in matched]
    water = [o['label'] for o in inv if _re.search(r'carafe|pitcher|water|jug|verre|bouteille d', o['label'], _re.I)]
    drawer = [o['label'] for o in inv if _re.search(r'drawer|tiroir|crisper|bin\b', o['label'], _re.I)]
    dup = 0
    for i in range(len(inv)):
        for j in range(i + 1, len(inv)):
            a, b = set(inv[i]['tokens']), set(inv[j]['tokens'])
            if not a or not b:
                continue
            inter = len(a & b)
            if inter / min(len(a), len(b)) >= 0.8 or inter / len(a | b) >= 0.5:
                dup += 1
    # confirmed-box attachment over 1s bins across the tour
    bins = 66
    covered = [False] * bins
    for r in rows:
        tr = next((t for t in data['tracks'] if t['trackId'] == r['trackId']), None)
        if not tr or not r['isFood'] or not r['objectId']:
            continue
        for b in range(int(r['tResult']), min(bins, int(tr['lastSec']) + 1)):
            covered[b] = True
    attachment = round(100.0 * sum(covered) / bins, 1)
    revisit = {}
    for rev in (60.8, 64.1):
        active = [r for r in rows if (next((t for t in data['tracks'] if t['trackId'] == r['trackId']), None) or {}).get('firstSec', 1e9) <= rev
                  and (next((t for t in data['tracks'] if t['trackId'] == r['trackId']), None) or {}).get('lastSec', -1) >= rev]
        stable = [r for r in active if r['objectId'] and next((o for o in inv if o['objectId'] == r['objectId']), {}).get('firstResultSec', 1e9) < rev]
        revisit[str(rev)] = {'active': len(active), 'stableIds': len(stable),
                             'stabilityPct': round(100.0 * len(stable) / len(active), 1) if active else None}
    out = {
        'inventoryRows': len(inv),
        'recall': {'matched': len(matched), 'total': len(GROUND_TRUTH), 'pct': round(100.0 * len(matched) / len(GROUND_TRUTH), 1),
                   'matchedGroups': matched, 'missedGroups': missed},
        'namingPrecisionPct': round(100.0 * (len(inv) - len(water) - len(drawer)) / max(1, len(inv)), 1),
        'waterPitcherRows': water, 'drawerRows': drawer,
        'duplicatePairs': dup,
        'attachmentPct': attachment,
        'revisit': revisit,
        'inventory': inv,
    }
    json.dump(out, open(SCORE_PATH, 'w'), ensure_ascii=False, indent=2)
    log('SCORE ' + json.dumps({k: out[k] for k in ('inventoryRows', 'recall', 'namingPrecisionPct', 'duplicatePairs', 'attachmentPct', 'revisit')}, ensure_ascii=False)[:900])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--track', action='store_true')
    ap.add_argument('--vlm', action='store_true')
    ap.add_argument('--render', action='store_true')
    ap.add_argument('--score', action='store_true')
    args = ap.parse_args()
    if args.track:
        run_track()
    if args.vlm:
        run_vlm()
    if args.render:
        render()
    if args.score:
        run_score()


if __name__ == '__main__':
    main()
