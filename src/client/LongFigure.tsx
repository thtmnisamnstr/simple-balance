import { Fragment } from "react";
import { ownGroupSeparator } from "./money.js";

/**
 * A figure in a place narrower than some figures are, which may break between
 * its groups of digits and nowhere else while it has any.
 *
 * A balance holds up to twenty-six digits and a clipped one is a wrong one, so
 * the cards and headings let it wrap, and left to break wherever the edge fell
 * it read "…,930,3" over "77.83", which is two numbers. The mark that ends a
 * group stays on the line it ended.
 */
export function LongFigure({ children }: { children: string }) {
  const separator = ownGroupSeparator();
  const groups = separator ? children.split(separator) : [children];
  return groups.map((group, at) => (
    // Its place is what a group is: two of the same digits are two groups.
    <Fragment key={at}>
      {group}
      {at < groups.length - 1 ? (
        <>
          {separator}
          <wbr />
        </>
      ) : null}
    </Fragment>
  ));
}
