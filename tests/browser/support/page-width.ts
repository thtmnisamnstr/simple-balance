import type { Page } from "@playwright/test";

/**
 * How far a page runs past the width it was laid out in, which is nothing when
 * it does not scroll sideways.
 *
 * Against the document's own box and not the window's, because the two differ
 * by a scrollbar. `html` keeps room for one whether or not it is drawn, and
 * headless Chromium hides them, so on Linux `clientWidth` and `innerWidth` are
 * both 15px wider than the page: a page that fits measured -15, and one 15px
 * too wide measured 0. A Mac's scrollbars take no room, so none of it showed
 * there.
 */
export const sidewaysBy = (page: Page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth - document.documentElement.getBoundingClientRect().width,
  );

/**
 * Lays the page out at exactly this width, for what is promised from 320px up.
 * A 320px window on Linux leaves the page 305px. Not for a width near a
 * breakpoint, because a media query counts the scrollbar's room.
 */
export async function layOutAt(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  const given = await page.evaluate(() => document.documentElement.getBoundingClientRect().width);
  if (given < width) await page.setViewportSize({ width: 2 * width - given, height });
}
