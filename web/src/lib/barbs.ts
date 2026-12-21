// Standard meteorological wind barbs: half barb 5 kt, full barb 10 kt, pennant 50 kt.
// Pure geometry; the colour (Beaufort) and placement are the caller's.

const KT = 1 / 1.852;

/** Pennants, full and half barbs for a speed in km/h (rounded to the nearest 5 kt). Calm is all zero. */
export function barbCounts(kmh: number): { pennants: number; full: number; half: number } {
  const n = Math.round((Math.max(0, kmh) * KT) / 5); // in units of 5 kt
  const rest = n % 10;
  return { pennants: Math.floor(n / 10), full: Math.floor(rest / 2), half: rest % 2 };
}

/**
 * SVG path (origin at the station point) of a barb whose staff points along the unit vector (dx, dy)
 * on screen, i.e. towards where the wind comes from. Barbs sit on the clockwise side of the staff.
 * Calm is a small circle. Pennants are filled shapes; use fill and stroke together.
 */
export function barbPath(kmh: number, dx: number, dy: number, len = 15): string {
  const { pennants, full, half } = barbCounts(kmh);
  const f = (v: number) => +v.toFixed(1);
  const P = (s: number, o = 0, k = 0) => `${f(dx * (s + k) - dy * o)},${f(dy * (s + k) + dx * o)}`; // along staff s, sideways o (clockwise), tip lean k
  if (pennants + full + half === 0) return `M2,0A2,2 0 1 0 -2,0A2,2 0 1 0 2,0Z`;
  const B = 6, gap = 2.6, lean = B / Math.tan(Math.PI / 3); // feathers at 60 degrees from the staff
  let s = len, d = `M0,0L${P(len)}`;
  for (let i = 0; i < pennants; i++) { d += `M${P(s)}L${P(s, B, lean)}L${P(s - 3.2)}Z`; s -= 3.2 + 1; }
  for (let i = 0; i < full; i++) { d += `M${P(s)}L${P(s, B, lean)}`; s -= gap; }
  if (half) { if (pennants + full === 0) s -= gap; d += `M${P(s)}L${P(s, B / 2, lean / 2)}`; }
  return d;
}
