import { describe, expect, it } from 'vitest';
import { MediaClock } from './clock';

describe('MediaClock', () => {
  it('joins a trusted live timestamp to the synthetic timeline after a cached zero-PTS frame', () => {
    let now = 0;
    const clock = new MediaClock({ now: () => now });
    clock.next(0);
    now += 1000;
    clock.next(9_000_000);
    now += 1000;
    clock.next(9_090_000);
    now += 1000;
    const transition = clock.next(9_180_000);
    expect(transition.ptsRelative).toBe(transition.dts);
    now += 1000;
    expect(clock.next(9_270_000).ptsRelative - transition.ptsRelative).toBe(90_000);
  });
});
