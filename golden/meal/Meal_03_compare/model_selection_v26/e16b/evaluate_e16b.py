#!/usr/bin/env python3
"""E16b detector scoring — SKU-110K YOLO11 ONNX boxes vs locked Benchmark v2.6 GT.

Reports box recall @IoU>=0.25 / >=0.50 for all GT and cleaned GT (excluding
audit_v26_ceiling/unidentifiable_gt flags), supermarket frames (environment
prefix `supermarket`), per-frame, FRZ_04 per-item matches, FRG_11 FP count, and
per-frame detector latency (median/p95/mean/max, including decode/pre/post).
"""
import argparse, json, statistics

MANIFEST = '/var/tmp/benchmark-v26/benchmark_manifest.json'
FLAGS = '/home/administrator/apps/Health-tracker-wt-model-bench/golden/meal/Meal_03_compare/model_selection_v26/audit_v26_ceiling/unidentifiable_gt.json'
TRACK1 = ['FRG_02', 'FRG_05', 'FRG_06', 'BRD_04', 'BSC_04', 'FRZ_04', 'BRD_01', 'BSC_03', 'FRZ_01', 'FRG_11']


def iou(a, b):
    y0 = max(a[0], b[0]); x0 = max(a[1], b[1])
    y1 = min(a[2], b[2]); x1 = min(a[3], b[3])
    inter = max(0, y1 - y0) * max(0, x1 - x0)
    aa = max(0, a[2] - a[0]) * max(0, a[3] - a[1])
    ab = max(0, b[2] - b[0]) * max(0, b[3] - b[1])
    u = aa + ab - inter
    return inter / u if u > 0 else 0.0


def pct(a, p):
    s = sorted(a)
    return round(s[min(len(s) - 1, max(0, int(len(s) * p + 0.999999) - 1))], 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--det', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--manifest', default=MANIFEST)
    ap.add_argument('--flags', default=FLAGS)
    ap.add_argument('--frames', default=','.join(TRACK1))
    args = ap.parse_args()

    manifest = json.load(open(args.manifest))
    flags = json.load(open(args.flags))['flagged']
    flag_set = {(x['image_id'], x['item_no']) for x in flags}
    frames = [f.strip() for f in args.frames.split(',') if f.strip()]
    det = json.load(open(args.det))
    by_frame = {r['frameId']: r for r in det['results']}

    per_frame = {}
    for fid in frames:
        im = next(x for x in manifest['images'] if x['image_id'] == fid)
        boxes = [x['box_2d'] for x in by_frame[fid]['items']]
        rows = []
        for it in im['items']:
            best = max((iou(b, it['box_2d']) for b in boxes), default=0.0)
            rows.append({
                'item_no': it['item_no'], 'food_name': it['food_name'],
                'box_2d': it['box_2d'], 'cleaned': (fid, it['item_no']) not in flag_set,
                'best_iou': round(best, 4), 'hit_025': best >= 0.25, 'hit_050': best >= 0.5,
            })
        per_frame[fid] = {
            'environment': im.get('environment'),
            'density_class': im.get('density_class'),
            'gt_count': len(im['items']),
            'box_count': len(boxes),
            'hit_025': sum(1 for r in rows if r['hit_025']),
            'hit_050': sum(1 for r in rows if r['hit_050']),
            'cleaned_gt_count': sum(1 for r in rows if r['cleaned']),
            'cleaned_hit_025': sum(1 for r in rows if r['cleaned'] and r['hit_025']),
            'cleaned_hit_050': sum(1 for r in rows if r['cleaned'] and r['hit_050']),
            'timing_ms': by_frame[fid]['timing'],
            'items': rows,
        }

    def aggregate(frame_ids, cleaned=False):
        total = hits25 = hits50 = 0
        for fid in frame_ids:
            pf = per_frame[fid]
            if cleaned:
                total += pf['cleaned_gt_count']; hits25 += pf['cleaned_hit_025']; hits50 += pf['cleaned_hit_050']
            else:
                total += pf['gt_count']; hits25 += pf['hit_025']; hits50 += pf['hit_050']
        return {
            'frames': len(frame_ids), 'gt_total': total,
            'hits_iou025': hits25, 'recall_iou025': round(hits25 / total, 4) if total else 0,
            'hits_iou050': hits50, 'recall_iou050': round(hits50 / total, 4) if total else 0,
        }

    supermarket = [fid for fid in frames if str(per_frame[fid]['environment'] or '').startswith('supermarket')]
    all_timing = [per_frame[fid]['timing_ms']['total_ms'] for fid in frames]
    infer_timing = [per_frame[fid]['timing_ms']['infer_ms'] for fid in frames]
    super_timing = [per_frame[fid]['timing_ms']['total_ms'] for fid in supermarket]
    frz = per_frame.get('FRZ_04')
    frg11 = per_frame.get('FRG_11')
    frz_clean = [r for r in (frz['items'] if frz else []) if r['cleaned']]
    gates = {
        'supermarket_box_recall_ge_80_at_iou050_cleaned': aggregate(supermarket, True)['recall_iou050'] >= 0.80,
        'supermarket_box_recall_ge_80_at_iou050_all_gt': aggregate(supermarket, False)['recall_iou050'] >= 0.80,
        'FRZ_04_clean_items_all_localized_at_iou050': bool(frz_clean) and all(r['hit_050'] for r in frz_clean),
        'FRZ_04_clean_box_recall_at_iou050': (sum(1 for r in frz_clean if r['hit_050']) / len(frz_clean)) if frz_clean else 0,
        'FRG_11_zero_fp': bool(frg11) and frg11['box_count'] == 0,
        'detector_median_lt_200ms_per_frame': statistics.median(all_timing) < 200,
        'detector_p95_lt_200ms_per_frame': pct(all_timing, 0.95) < 200,
    }
    out = {
        'experiment': 'E16b-detector',
        'det_file': args.det,
        'model_path': det.get('model_path'),
        'model_sha256': det.get('model_sha256'),
        'conf_threshold': det.get('conf_threshold'),
        'iou_threshold': det.get('iou_threshold'),
        'threads': det.get('threads'),
        'frames': frames,
        'supermarket_frames': supermarket,
        'overall_all_track1': {'all_gt': aggregate(frames, False), 'cleaned_gt': aggregate(frames, True)},
        'supermarket': {'all_gt': aggregate(supermarket, False), 'cleaned_gt': aggregate(supermarket, True)},
        'per_frame': per_frame,
        'timing_ms': {
            'all_frames_total': {'n': len(all_timing), 'median': round(statistics.median(all_timing), 1), 'p95': pct(all_timing, 0.95), 'mean': round(statistics.mean(all_timing), 1), 'max': round(max(all_timing), 1)},
            'all_frames_infer': {'n': len(infer_timing), 'median': round(statistics.median(infer_timing), 1), 'p95': pct(infer_timing, 0.95), 'mean': round(statistics.mean(infer_timing), 1), 'max': round(max(infer_timing), 1)},
            'supermarket_total': {'n': len(super_timing), 'median': round(statistics.median(super_timing), 1), 'p95': pct(super_timing, 0.95), 'mean': round(statistics.mean(super_timing), 1), 'max': round(max(super_timing), 1)},
        },
        'controls': {
            'FRZ_04': {'box_count': frz['box_count'] if frz else None, 'gt_count': frz['gt_count'] if frz else None,
                       'cleaned_items': [{'item_no': r['item_no'], 'food_name': r['food_name'], 'best_iou': r['best_iou'], 'hit_050': r['hit_050']} for r in frz_clean],
                       'all_items': [{'item_no': r['item_no'], 'food_name': r['food_name'], 'best_iou': r['best_iou'], 'hit_050': r['hit_050'], 'cleaned': r['cleaned']} for r in (frz['items'] if frz else [])]},
            'FRG_11': {'box_count': frg11['box_count'] if frg11 else None, 'gt_count': frg11['gt_count'] if frg11 else None},
        },
        'gates': gates,
    }
    json.dump(out, open(args.out, 'w'), indent=2)
    print('wrote', args.out)
    print('supermarket clean', aggregate(supermarket, True))
    print('supermarket all  ', aggregate(supermarket, False))
    print('timing', out['timing_ms']['all_frames_total'])
    print('gates', gates)


if __name__ == '__main__':
    main()
