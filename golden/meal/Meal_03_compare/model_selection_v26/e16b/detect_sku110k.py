#!/usr/bin/env python3
"""E16b retail-pack shelf detector harness — SKU-110K-trained YOLO11 ONNX.

Runs a SKU-110K YOLO11 ONNX detector on locked Benchmark v2.6 frames (or any
manifest/frames list for the future v2.7 captures). No production code touched.

Usage:
  python detect_sku110k.py --model /var/tmp/e16b/models/sku110k-yolo11-n640.onnx \
    --out scores_raw.json [--frames FRG_02,FRG_05,...] [--conf 0.25] [--iou 0.5]
"""
import argparse, json, os, time
import numpy as np
import onnxruntime as ort
from PIL import Image

MANIFEST = '/var/tmp/benchmark-v26/benchmark_manifest.json'
IMAGES = '/var/tmp/benchmark-v26/images'
TRACK1 = ['FRG_02', 'FRG_05', 'FRG_06', 'BRD_04', 'BSC_04', 'FRZ_04', 'BRD_01', 'BSC_03', 'FRZ_01', 'FRG_11']


def letterbox(img, size=640):
    w, h = img.size
    scale = min(size / w, size / h)
    nw, nh = int(round(w * scale)), int(round(h * scale))
    resized = img.resize((nw, nh), Image.BILINEAR)
    canvas = Image.new('RGB', (size, size), (114, 114, 114))
    pad_x = (size - nw) // 2
    pad_y = (size - nh) // 2
    canvas.paste(resized, (pad_x, pad_y))
    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    arr = arr.transpose(2, 0, 1)[None, ...]
    return arr, scale, pad_x, pad_y, (w, h)


def nms(boxes, scores, iou_thr):
    if not len(boxes):
        return []
    order = scores.argsort()[::-1]
    keep = []
    while order.size:
        i = order[0]
        keep.append(i)
        if order.size == 1:
            break
        rest = order[1:]
        xx1 = np.maximum(boxes[i, 0], boxes[rest, 0])
        yy1 = np.maximum(boxes[i, 1], boxes[rest, 1])
        xx2 = np.minimum(boxes[i, 2], boxes[rest, 2])
        yy2 = np.minimum(boxes[i, 3], boxes[rest, 3])
        inter = np.maximum(0, xx2 - xx1) * np.maximum(0, yy2 - yy1)
        a1 = (boxes[i, 2] - boxes[i, 0]) * (boxes[i, 3] - boxes[i, 1])
        a2 = (boxes[rest, 2] - boxes[rest, 0]) * (boxes[rest, 3] - boxes[rest, 1])
        iou = inter / np.maximum(1e-9, a1 + a2 - inter)
        order = rest[iou <= iou_thr]
    return keep


def detect(session, img_path, conf_thr, iou_thr):
    t0 = time.perf_counter()
    img = Image.open(img_path).convert('RGB')
    arr, scale, pad_x, pad_y, (w, h) = letterbox(img, 640)
    t1 = time.perf_counter()
    out = session.run(None, {session.get_inputs()[0].name: arr})[0]
    t2 = time.perf_counter()
    # [1,5,8400] => cx,cy,w,h,conf
    if out.ndim == 3 and out.shape[1] == 5:
        pred = out[0].T  # [8400,5]
        cx, cy, bw, bh, sc = pred[:, 0], pred[:, 1], pred[:, 2], pred[:, 3], pred[:, 4]
    else:
        # generic [1,N,5+classes]
        pred = out[0]
        cx, cy, bw, bh = pred[:, 0], pred[:, 1], pred[:, 2], pred[:, 3]
        sc = pred[:, 4:].max(axis=1)
    mask = sc >= conf_thr
    cx, cy, bw, bh, sc = cx[mask], cy[mask], bw[mask], bh[mask], sc[mask]
    x1 = np.clip((cx - bw / 2 - pad_x) / scale, 0, w)
    y1 = np.clip((cy - bh / 2 - pad_y) / scale, 0, h)
    x2 = np.clip((cx + bw / 2 - pad_x) / scale, 0, w)
    y2 = np.clip((cy + bh / 2 - pad_y) / scale, 0, h)
    boxes = np.stack([x1, y1, x2, y2], axis=1)
    keep = nms(boxes, sc, iou_thr)
    items = []
    for i in keep:
        b = boxes[i]
        items.append({
            'label': 'retail_product',
            'conf': round(float(sc[i]), 4),
            'box_2d': [round(float(b[1] / h * 1000), 1), round(float(b[0] / w * 1000), 1),
                       round(float(b[3] / h * 1000), 1), round(float(b[2] / w * 1000), 1)],
            'box_px': [round(float(b[0]), 1), round(float(b[1]), 1), round(float(b[2]), 1), round(float(b[3]), 1)],
        })
    t3 = time.perf_counter()
    return items, {
        'preprocess_ms': round((t1 - t0) * 1000, 2),
        'infer_ms': round((t2 - t1) * 1000, 2),
        'postprocess_ms': round((t3 - t2) * 1000, 2),
        'total_ms': round((t3 - t0) * 1000, 2),
        'raw_candidates': int(mask.sum()),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--model', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--manifest', default=MANIFEST)
    ap.add_argument('--images', default=IMAGES)
    ap.add_argument('--frames', default=','.join(TRACK1), help="comma list of image_id or 'all' for every manifest image (reusable for v2.7 captures)")
    ap.add_argument('--conf', type=float, default=0.25)
    ap.add_argument('--iou', type=float, default=0.5)
    ap.add_argument('--threads', type=int, default=4)
    args = ap.parse_args()

    manifest = json.load(open(args.manifest))
    if args.frames.strip().lower() == 'all':
        frames = [x['image_id'] for x in manifest['images']]
    else:
        frames = [f.strip() for f in args.frames.split(',') if f.strip()]
    so = ort.SessionOptions()
    so.intra_op_num_threads = args.threads
    so.inter_op_num_threads = 1
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    session = ort.InferenceSession(args.model, sess_options=so, providers=['CPUExecutionProvider'])
    # warm-up on first frame (discarded)
    first_im = manifest['images'][0]
    first_path = os.path.join(args.images, first_im['image_filename'])
    detect(session, first_path, args.conf, args.iou)

    results = []
    for fid in frames:
        im = manifest['images']
        meta = next(x for x in im if x['image_id'] == fid)
        path = os.path.join(args.images, meta['image_filename'])
        items, timing = detect(session, path, args.conf, args.iou)
        results.append({
            'frameId': fid, 'image_filename': meta['image_filename'],
            'environment': meta.get('environment'), 'density_class': meta.get('density_class'),
            'gt_count': len(meta['items']), 'box_count': len(items),
            'items': items, 'timing': timing,
        })
        print(f"{fid} boxes={len(items)} gt={len(meta['items'])} total={timing['total_ms']}ms (infer {timing['infer_ms']}ms)")

    out = {
        'model_path': args.model,
        'model_sha256': __import__('hashlib').sha256(open(args.model, 'rb').read()).hexdigest(),
        'model_license_note': 'SKU-110K-trained YOLO11 ONNX from HuggingFace chistopat/sku110k-yolo11-object-detector (see README); weights kept outside repo under /var/tmp/e16b/models.',
        'manifest_path': args.manifest,
        'images_dir': args.images,
        'conf_threshold': args.conf,
        'iou_threshold': args.iou,
        'threads': args.threads,
        'note': 'SKU-110K-trained YOLO11 ONNX (single class retail product); letterbox 640; output [1,5,8400] cx,cy,w,h,conf; warm-up discarded before timing; --frames all works on future v2.7 manifests.',
        'results': results,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    json.dump(out, open(args.out, 'w'), indent=2)
    print('wrote', args.out)


if __name__ == '__main__':
    main()
