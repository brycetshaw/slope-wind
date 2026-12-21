// Compass headings for the map-rotation indicator.

/** Degrees normalised to [0, 360). */
export const wrap360 = (deg: number): number => ((deg % 360) + 360) % 360;

/** The wind that blows along the way you look comes from the opposite heading. */
export const windFromLooking = (bearing: number): number => wrap360(bearing + 180);

/** The bearing to look along for a wind from `fromDeg` (the way it blows). */
export const lookingDownwind = (fromDeg: number): number => wrap360(fromDeg + 180);
