// Compass headings for the map-rotation indicator.

const NAMES = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];

/** Degrees normalised to [0, 360). */
export const wrap360 = (deg: number): number => ((deg % 360) + 360) % 360;

/** 16-point name of a compass bearing (0 and 360 are both N). */
export const compassName = (deg: number): string => NAMES[Math.round(wrap360(deg) / 22.5) % 16];

/** The wind that blows along the way you look comes from the opposite heading. */
export const windFromLooking = (bearing: number): number => wrap360(bearing + 180);

/** The bearing to look along for a wind from `fromDeg` (the way it blows). */
export const lookingDownwind = (fromDeg: number): number => wrap360(fromDeg + 180);
