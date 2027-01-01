/**
 * FlashList keeps the previously visible rows in place when a row is inserted at the top
 * (maintainVisibleContentPosition). If the user was already at the top, that pushes the new
 * top row above the viewport. This decides when the list should be moved back to offset 0.
 */
export const CHATS_TOP_PIN_TOLERANCE = 2;

export function isAtListTop(offsetY: number): boolean {
  return offsetY <= CHATS_TOP_PIN_TOLERANCE;
}

export function shouldRevealPrependedTopRow(
  previousFirstId: string | undefined,
  nextFirstId: string | undefined,
  pinnedToTop: boolean,
): boolean {
  if (!previousFirstId || !nextFirstId) return false;
  return previousFirstId !== nextFirstId && pinnedToTop;
}
