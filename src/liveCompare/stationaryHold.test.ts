import { describe, expect, it } from 'vitest';
import { StationaryBoxHold } from './stationaryHold.js';

describe('StationaryBoxHold (#998 PR C)', () => {
  it('holds last tracked boxes while gyro stays within 3.5 deg and releases on pan or blur', () => {
    const hold = new StationaryBoxHold();
    const boxes = [{ id: 'item_1', x: 0.2, y: 0.3, w: 0.4, h: 0.35, visible: true }];
    hold.noteTracked({ keyframeId: 'kf_1', projected: boxes, gyroAim: { yaw: 120, pitch: -35 } });

    const held = hold.resolve({ tracked: false, overlayBlurred: false, currentGyroAim: { yaw: 122.2, pitch: -34.0 } });
    expect(held.holding).toBe(true);
    expect(held.transitioned).toBe(true);
    expect(held.keyframeId).toBe('kf_1');
    expect(held.projected).toHaveLength(1);

    const stillHeld = hold.resolve({ tracked: false, overlayBlurred: false, currentGyroAim: { yaw: 123.0, pitch: -35.0 } });
    expect(stillHeld.holding).toBe(true);
    expect(stillHeld.transitioned).toBe(false);

    const panned = hold.resolve({ tracked: false, overlayBlurred: false, currentGyroAim: { yaw: 125.0, pitch: -35.0 } });
    expect(panned.holding).toBe(false);
    expect(panned.transitioned).toBe(true);
    expect(panned.projected).toEqual([]);

    // Once released, returning to the same angle must not resurrect stale boxes.
    const returned = hold.resolve({ tracked: false, overlayBlurred: false, currentGyroAim: { yaw: 120, pitch: -35 } });
    expect(returned.holding).toBe(false);
  });

  it('releases cleanly on blur or missing gyro sensor', () => {
    const hold = new StationaryBoxHold();
    hold.noteTracked({
      keyframeId: 'kf_2',
      projected: [{ id: 'a', x: 0.1, y: 0.1, w: 0.2, h: 0.2, visible: true }],
      gyroAim: { yaw: 10, pitch: -10 },
    });
    expect(hold.resolve({ tracked: false, overlayBlurred: true, currentGyroAim: { yaw: 10, pitch: -10 } }).holding).toBe(false);
  });

  it('defers to live tracker when tracked=true', () => {
    const hold = new StationaryBoxHold();
    hold.noteTracked({
      keyframeId: 'kf_3',
      projected: [{ id: 'a', x: 0.1, y: 0.1, w: 0.2, h: 0.2, visible: true }],
      gyroAim: { yaw: 0, pitch: 0 },
    });
    const res = hold.resolve({ tracked: true, overlayBlurred: false, currentGyroAim: { yaw: 0, pitch: 0 } });
    expect(res.holding).toBe(false);
  });
});
