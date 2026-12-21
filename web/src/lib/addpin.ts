// The add-pin modal's direction rows: "Works on" and "Best on". A direction sits in at most one row;
// the pin saved lists every direction in either row as acceptable (best implies works).

import { DIRS, type Dir } from "./provisional";

export interface PinDirs { works: Dir[]; best: Dir[] }
export type Row = keyof PinDirs;

/** Tap a chip: adds the direction to that row (taking it out of the other), or clears it if already there. */
export function toggleDir(d: PinDirs, row: Row, dir: Dir): PinDirs {
  const other: Row = row === "works" ? "best" : "works";
  const has = d[row].includes(dir);
  return { [row]: has ? d[row].filter((x) => x !== dir) : [...d[row], dir], [other]: d[other].filter((x) => x !== dir) } as unknown as PinDirs;
}

/**
 * What the pins API takes: acceptable is both rows together, preferred the best row, each in compass order.
 * Both rows empty gives nothing at all: the directions stay "never set" and the pin borrows the nearest site's.
 */
export function toExtras(d: PinDirs): { acceptable?: Dir[]; preferred?: Dir[] } {
  if (!d.works.length && !d.best.length) return {};
  return { acceptable: DIRS.filter((x) => d.works.includes(x) || d.best.includes(x)), preferred: DIRS.filter((x) => d.best.includes(x)) };
}
