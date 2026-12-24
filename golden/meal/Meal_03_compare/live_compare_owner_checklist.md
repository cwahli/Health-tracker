# Live Compare Owner On-Device Checklist (Android Chrome, L18)

Contract #934 / #974 — evaluation-only (`NON-ADDITIVE`), zero barcode / Open Food Facts / external catalog lookups. The owner must record **Demo A (#937)** and **Demo B (#938)** on a real Android Chrome device and upload screenshots/videos to Drive folder "Work done" (1G7dhvqRy7iOmRg7AfN9a6g8cbIhz14yS). Phone-side rendering is witnessed on-device only.

## Pre-flight
- [ ] Open the deployed Live Compare overlay on Android Chrome with a real camera feed and a configured OpenKodo key (0 Gemini RPD).
- [ ] Confirm the overlay shows no barcode scanner, no Open Food Facts, and no external food catalog calls in DevTools Network.
- [ ] Confirm camera permission granted and sharp-frame capture active (live-pan feedback + non-blocking progressive lock → confirmed pills/dock).

## Demo A — Restaurant Menu (#937)
- [ ] Point the camera at a printed restaurant menu with dish names and prices; hold still until `pass1_complete` renders boxes, then `pass2_complete` patches rank/level/nutrients.
- [ ] Verify every visible dish/drink line is boxed tightly (no packaged grocery items, no whole-page box).
- [ ] Verify printed prices appear in labels and top-3 / traffic-light ranking reflects the patient's fixed target status (sat fat, added sugar, calories, sodium surpluses; protein/fibre deficits).
- [ ] Trigger the voice relay (`compare_live`) and verify `highlight(ids)` highlights the same item ids on screen.
- [ ] Capture: (1) populated box+pill frame, (2) confirmed inventory dock, (3) voice highlight frame. Upload each as one screenshot per proof point.

## Demo B — Grocery Shelf (#938)
- [ ] Pan slowly across a crowded grocery shelf / fridge; verify new area prompt + Rescan flow, confirmed items stay locked across re-scans, and repeated facings of one SKU do not mint duplicate inventory rows.
- [ ] Verify bare generic containers ("Ramekin", "Bottle", "Bowl") are excluded while named foods ("Soy Sauce Bottle", "Mustard Jar") remain candidates.
- [ ] Verify an empty fridge/drawer/panel produces `items: []` with zero false-positive boxes.
- [ ] Verify `data-scan-long-edge`, 0–1000 box scaling on canvas, and no console errors.
- [ ] Capture: (1) populated shelf boxes + traffic-light pills, (2) pan/relock frame, (3) empty-frame zero-FP proof. Upload each as one screenshot per proof point.

## Scoring note for #934 DoD board
- Demo A scored on dish recall, OCR/price accuracy and target-driven ranking (Menu Still track).
- Demo B scored on detection recall, `% >= 0.50` IoU, duplicate pair count, empty-frame FP = 0, and generic-container leak count.
- Live proof is not complete until every proof point above has a populated screenshot in Drive "Work done".
