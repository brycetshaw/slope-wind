// Beaufort scale from km/h (the unit used everywhere in the app). Names and colours follow
// the reference palette; this is separate from the wind-against-slope hue scale.

const UPPER = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118]; // first km/h of force 1..12

export function beaufort(kmh: number): number {
  const r = Math.round(kmh); // classify what is displayed, so the number and the name agree
  let n = 0;
  while (n < UPPER.length && r >= UPPER[n]!) n++;
  return n;
}

export const BEAUFORT_NAME = [
  "Calm", "Light air", "Light breeze", "Gentle breeze", "Moderate breeze", "Fresh breeze",
  "Strong breeze", "Moderate gale", "Fresh gale", "Strong gale", "Storm", "Violent storm", "Hurricane force",
] as const;

export const BEAUFORT_COLOR = [
  "#ffffff", "#aef1f9", "#96f7dc", "#96f7b4", "#6ff46f", "#73ed12",
  "#f3e58a", "#f2cf3c", "#e9a52a", "#e8949a", "#e0605a", "#c62020", "#9e1020",
] as const;

/** Force 3 to 8 inclusive. */
export const kiteable = (kmh: number): boolean => {
  const n = beaufort(kmh);
  return n >= 3 && n <= 8;
};

/** "Moderate breeze" for a speed in km/h. */
export const beaufortName = (kmh: number): string => BEAUFORT_NAME[beaufort(kmh)]!;
