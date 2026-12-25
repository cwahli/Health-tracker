#!/usr/bin/env python3
"""Run SKU-110K YOLO11n ONNX on the 4 menu stills + 10 v27_online_candidates."""
import hashlib, json, os, sys, time
import numpy as np
import onnxruntime as ort
from PIL import Image

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'e16b'))
from detect_sku110k import detect

WT = '/home/administrator/apps/Health-tracker-wt-model-bench'
MODEL = '/var/tmp/e16b/models/sku110k-yolo11-n640.onnx'
ONLINE_DIR = '/var/tmp/v27_online_candidates'
OUT = os.path.join(os.path.dirname(__file__), 'det_yolo11n_extra14.json')

targets = [
    ('MENU_S3_P1', 'menu', os.path.join(WT, 'golden/meal/Meal_03_compare/set3_restaurant_menu_page1.jpg')),
    ('MENU_S3_P2', 'menu', os.path.join(WT, 'golden/meal/Meal_03_compare/set3_restaurant_menu_page2.jpg')),
    ('MENU_S4_BEV', 'menu', os.path.join(WT, 'golden/meal/Meal_03_compare/set4_juice_and_beverage_list.jpg')),
    ('MENU_S5_BANNER', 'menu', os.path.join(WT, 'golden/meal/Meal_03_compare/set5_restaurant_banner_menu.jpg')),
]
for s in json.load(open(os.path.join(ONLINE_DIR, 'sources.json'))):
    fid = os.path.splitext(s['file'])[0]
    targets.append((fid, s['scene_type'], os.path.join(ONLINE_DIR, s['file'])))

so = ort.SessionOptions()
so.intra_op_num_threads = 2
so.inter_op_num_threads = 1
so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
session = ort.InferenceSession(MODEL, sess_options=so, providers=['CPUExecutionProvider'])

# warm-up discarded
detect(session, targets[0][2], 0.05, 0.5)

results = []
for fid, scene, path in targets:
    items, timing = detect(session, path, 0.05, 0.5)
    results.append({
        'frameId': fid, 'scene_type': scene, 'image_path': path,
        'box_count': len(items), 'items': items, 'timing': timing,
    })
    print(f"{fid:16} scene={scene:6} boxes={len(items):3d} total={timing['total_ms']}ms")

out = {
    'model_path': MODEL,
    'model_sha256': hashlib.sha256(open(MODEL, 'rb').read()).hexdigest(),
    'conf_threshold': 0.05, 'iou_threshold': 0.5, 'threads': 2,
    'results': results,
}
json.dump(out, open(OUT, 'w'), indent=2)
print(f"Wrote {OUT} ({len(results)} images)")
