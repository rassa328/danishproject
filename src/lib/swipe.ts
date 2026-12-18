// Pure, DOM-free gesture maths for the flip mode's swipe-to-grade card
// (FlashcardReviewer.svelte wires the pointer events). Right = knew it (Good),
// left = did not (Again).

/** Horizontal travel (px) past which a released drag commits a grade. */
export const SWIPE_THRESHOLD = 60;
/** Movement (px) before a drag decides whether it is horizontal or vertical. */
export const SWIPE_SLOP = 8;
/** Largest card tilt (degrees) while dragging. */
export const SWIPE_MAX_TILT = 4;

export type SwipeAxis = 'x' | 'y' | null;
export type SwipeSide = 'right' | 'left';

/** Which way a drag is going once it has moved past the slop: 'x' for a
 *  horizontal swipe, 'y' for a mostly vertical drag (left to the page scroll),
 *  null while still undecided. Ties go to 'y' so scrolling wins. */
export function swipeAxis(dx: number, dy: number, slop: number = SWIPE_SLOP): SwipeAxis {
  if (Math.hypot(dx, dy) < slop) return null;
  return Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
}

/** The side a released horizontal drag commits to, or null (spring back). */
export function swipeOutcome(dx: number, threshold: number = SWIPE_THRESHOLD): SwipeSide | null {
  if (dx >= threshold) return 'right';
  if (dx <= -threshold) return 'left';
  return null;
}

/** Card tilt in degrees for a horizontal offset: grows with the drag, capped. */
export function swipeTilt(dx: number, threshold: number = SWIPE_THRESHOLD, max: number = SWIPE_MAX_TILT): number {
  const t = (dx / (threshold * 2)) * max;
  return Math.max(-max, Math.min(max, t)) || 0;
}

/** 0..1 strength of the edge tint: reaches 1 at the commit threshold. */
export function swipeProgress(dx: number, threshold: number = SWIPE_THRESHOLD): number {
  return Math.min(1, Math.abs(dx) / threshold);
}
