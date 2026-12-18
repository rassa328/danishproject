import { describe, it, expect } from 'vitest';
import {
  SWIPE_THRESHOLD,
  SWIPE_MAX_TILT,
  swipeAxis,
  swipeOutcome,
  swipeTilt,
  swipeProgress,
} from './swipe.ts';

describe('swipeAxis', () => {
  it('stays undecided inside the slop', () => {
    expect(swipeAxis(0, 0)).toBeNull();
    expect(swipeAxis(4, 4)).toBeNull();
  });
  it('locks horizontal for mostly sideways drags', () => {
    expect(swipeAxis(20, 5)).toBe('x');
    expect(swipeAxis(-20, -5)).toBe('x');
  });
  it('leaves mostly vertical drags (and ties) to the page scroll', () => {
    expect(swipeAxis(5, 20)).toBe('y');
    expect(swipeAxis(-3, -40)).toBe('y');
    expect(swipeAxis(10, 10)).toBe('y');
  });
});

describe('swipeOutcome', () => {
  it('commits right / left at the threshold', () => {
    expect(SWIPE_THRESHOLD).toBe(60);
    expect(swipeOutcome(60)).toBe('right');
    expect(swipeOutcome(150)).toBe('right');
    expect(swipeOutcome(-60)).toBe('left');
    expect(swipeOutcome(-200)).toBe('left');
  });
  it('springs back below the threshold', () => {
    expect(swipeOutcome(0)).toBeNull();
    expect(swipeOutcome(59)).toBeNull();
    expect(swipeOutcome(-59)).toBeNull();
  });
});

describe('swipeTilt', () => {
  it('is zero at rest and follows the drag direction', () => {
    expect(swipeTilt(0)).toBe(0);
    expect(swipeTilt(-0)).toBe(0);
    expect(swipeTilt(30)).toBeGreaterThan(0);
    expect(swipeTilt(-30)).toBeLessThan(0);
    expect(swipeTilt(30)).toBe(-swipeTilt(-30));
  });
  it('is capped', () => {
    expect(swipeTilt(10_000)).toBe(SWIPE_MAX_TILT);
    expect(swipeTilt(-10_000)).toBe(-SWIPE_MAX_TILT);
  });
});

describe('swipeProgress', () => {
  it('grows to 1 at the threshold and stays there', () => {
    expect(swipeProgress(0)).toBe(0);
    expect(swipeProgress(30)).toBeCloseTo(0.5);
    expect(swipeProgress(-30)).toBeCloseTo(0.5);
    expect(swipeProgress(60)).toBe(1);
    expect(swipeProgress(-500)).toBe(1);
  });
});
