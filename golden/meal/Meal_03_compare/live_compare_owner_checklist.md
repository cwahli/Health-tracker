# Live Compare — On-Device Android Chrome Owner Checklist (Contract #934 L18)

These are the owner recordings needed to close the on-device gate. Do not log meals
or approve anything during the recordings.

## Before you start
- Phone: Android, latest Chrome, live internet.
- Build/URL: current preview deployment.
- Screen-record (notification shade → Screen recorder) with microphone off.
- Keep clips 30–90 seconds; one continuous clip per demo is ideal.

## Demo A — Restaurant Menu (#937)
1. Open the menu image or point the camera at the printed menu (clear still).
2. Start Live Compare and pan slowly across the menu for ~10 s.
3. Stop moving and hold steady so the scan completes.
4. Tap the top recommendation; open its detail drill-down.
5. Tap a second item to check highlighting switches to only that item.
6. Optional: use Freeze & Compare → Full Analysis.
7. Expected: dish names + prices match the menu; 0 crash; 0 external catalog errors;
   no console error toast.

## Demo B — Grocery Shelf (#938)
1. In a store or pantry aisle, start Live Compare and pan slowly along one shelf.
2. Keep the same item in view for 2–3 s so it confirms.
3. Pan away (so item #1 leaves view) → edge arrow should point back to it.
4. Pan to a section with repeating similar packages → no wrong-item relock; a new-scan
   prompt should appear.
5. Pan back to the first shelf → the same items should re-lock.
6. Briefly toggle airplane mode on/off while scanning → canvas/highlights stay,
   a non-blocking Reconnecting pill shows, then retry recovers.
7. Expected: 0 barcode / Open Food Facts / external catalog calls; 0 ghost boxes;
   0 console errors.

## What to send back
- Upload the screen recordings (or Drive links) and note device model + Chrome version.
- Reply on `cwahli/Health-tracker#934` with: Demo A recording, Demo B recording,
  and any pause/incorrect item timestamps.
