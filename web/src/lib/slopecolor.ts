// The colour of the wind against a slope, defined once: the map's shader (slopeColorGlsl, generated from the same
// constants), the pin and cursor arrows, the up/down numbers and the legend. public/how/course.js, a plain file
// outside the bundle, carries a copy of the two colour tables; the spec checks it.
//
//   hue      = the angle between the wind and straight upslope, and nothing else:
//              0° green (up the slope), 90° red (across it, from either side), 180° blue (down it).
//              Flat ground is the green of 0°: easy going in any direction.
//   strength = the total wind speed: nearly transparent below the kite filter's minimum, then more solid and
//              darker up to the "Full colour at" speed.
//
// The hues run evenly round OKLCH's circle, where equal lightness looks equally bright, so blue doesn't read as
// stronger than yellow. Yellow and orange get some extra lightness: at the others' they turn brown.

export type Rgb = [number, number, number];

/** OKLCH hue (degrees) at 0°, 90° and 180° off upslope: green, red, blue (counted down through magenta). */
const HUES = [148, 27, -98] as const;
const YELLOW = { hue: 84, width: 36, lift: 0.3 };
const CHROMA = 0.21;
/** OKLCH lightness at the kite filter's minimum wind, and at full strength. */
const WEAK_L = 0.7, STRONG_L = 0.5;
/** Table steps from 0° to 180° (15° each). */
const STEPS = 12;

/** How solid the colour is (share of the Opacity setting) in the air just below the minimum, and just above it. */
const FAINT = 0.08, CLEAR = 0.55;
/** Full strength is at least this far above the minimum wind, km/h. */
const MIN_SPAN = 5;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

function oklch(L: number, C: number, h: number): Rgb {
  const a = C * Math.cos((h * Math.PI) / 180), b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** The hue for an angle off upslope at a lightness, as sRGB 0..1: as vivid as the screen allows, up to CHROMA. */
function hueAt(deg: number, L: number): Rgb {
  const x = deg / 90;
  const h = x <= 1 ? HUES[0] + (HUES[1] - HUES[0]) * x : HUES[1] + (HUES[2] - HUES[1]) * (x - 1);
  const light = L + YELLOW.lift * (1 - L) * Math.exp(-(((h - YELLOW.hue) / YELLOW.width) ** 2));
  let lo = 0, hi = CHROMA;
  for (let i = 0; i < 16; i++) {
    const c = (lo + hi) / 2;
    if (oklch(light, c, h).every((v) => v >= 0 && v <= 1)) lo = c; else hi = c;
  }
  return oklch(light, lo, h).map((v) => {
    const u = clamp01(v);
    return Math.round((u <= 0.0031308 ? 12.92 * u : 1.055 * u ** (1 / 2.4) - 0.055) * 1000) / 1000;
  }) as Rgb;
}

const table = (L: number): Rgb[] => Array.from({ length: STEPS + 1 }, (_, i) => hueAt((180 * i) / STEPS, L));
/** Colours from straight upslope to straight downslope, at the minimum wind and at full strength. */
export const WEAK = table(WEAK_L), STRONG = table(STRONG_L);

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t) as Rgb;
export const css = (c: Rgb, alpha = 1): string => `rgba(${c.map((v) => Math.round(v * 255)).join(", ")}, ${+alpha.toFixed(2)})`;

/**
 * Angle (0..180°) between the wind and straight upslope, from its uphill part and total speed. Calm counts as 0, and
 * so does ground of slope 0, which has no fall line (its stored direction is only rounding).
 */
export const offUpslope = (up: number, speed: number, slope: number): number =>
  speed > 0.01 && slope > 0 ? (Math.acos(Math.min(1, Math.max(-1, up / speed))) * 180) / Math.PI : 0;

/** The colour for an angle off upslope (either side) at a strength 0..1. */
export function slopeColor(deg: number, strength: number): Rgb {
  const x = (Math.min(180, Math.abs(deg)) / 180) * STEPS, i = Math.min(STEPS - 1, Math.floor(x));
  return mix(mix(WEAK[i], WEAK[i + 1], x - i), mix(STRONG[i], STRONG[i + 1], x - i), clamp01(strength));
}

/** Where full strength is reached: the "Full colour at" speed, or just above the minimum if that is higher. */
export const fullSpeed = (min: number, scale: number): number => Math.max(scale, min + MIN_SPAN);

/** 0 at the minimum wind, 1 at full strength: how dark the colour is. */
export const slopeStrength = (speed: number, min: number, scale: number): number => clamp01((speed - min) / (fullSpeed(min, scale) - min));

/** 0 well below the minimum wind, 1 once clearly above it. */
export const slopeOnset = (speed: number, min: number, scale: number): number =>
  smoothstep(0.8 * min, min + 0.2 * (fullSpeed(min, scale) - min), speed);

/** How solid the colour is, as a share of the Opacity setting. */
export function slopeAlpha(speed: number, min: number, scale: number): number {
  const faint = FAINT * clamp01(speed / Math.max(min, 1));
  return faint + (CLEAR + (1 - CLEAR) * slopeStrength(speed, min, scale) - faint) * slopeOnset(speed, min, scale);
}

/** An arrow's colour: always opaque, and never as pale as the map's weakest wind, so it reads on its white ring. */
export const arrowColor = (deg: number, speed: number, min: number, scale: number): string =>
  css(slopeColor(deg, 0.5 + 0.5 * slopeStrength(speed, min, scale)));

/** The same hue, light enough for text on the dark panels. */
export const slopeText = (deg: number): string => css(hueAt(Math.min(180, Math.abs(deg)), 0.76));

/** The same functions for the layer's shader. */
export function slopeColorGlsl(): string {
  const f = (v: number) => v.toFixed(3);
  const arr = (name: string, t: Rgb[]) => `const vec3 ${name}[${t.length}] = vec3[${t.length}](${t.map((c) => `vec3(${c.map(f).join(", ")})`).join(", ")});`;
  return [
    arr("SLOPE_WEAK", WEAK),
    arr("SLOPE_STRONG", STRONG),
    "// c = cosine of the angle off upslope, s = strength 0..1",
    "vec3 slopeColor(float c, float s) {",
    `  float x = acos(clamp(c, -1.0, 1.0)) / 3.14159265 * ${f(STEPS)};`,
    `  int i = min(int(x), ${STEPS - 1});`,
    "  float k = x - float(i);",
    "  return mix(mix(SLOPE_WEAK[i], SLOPE_WEAK[i + 1], k), mix(SLOPE_STRONG[i], SLOPE_STRONG[i + 1], k), s);",
    "}",
    `float slopeSpan(float lo, float scale) { return max(scale - lo, ${f(MIN_SPAN)}); }`,
    "float slopeStrength(float v, float lo, float scale) { return clamp((v - lo) / slopeSpan(lo, scale), 0.0, 1.0); }",
    "float slopeOnset(float v, float lo, float scale) { return smoothstep(0.8 * lo, lo + 0.2 * slopeSpan(lo, scale), v); }",
    "float slopeAlpha(float v, float lo, float scale) {",
    `  float faint = ${f(FAINT)} * clamp(v / max(lo, 1.0), 0.0, 1.0);`,
    `  return mix(faint, mix(${f(CLEAR)}, 1.0, slopeStrength(v, lo, scale)), slopeOnset(v, lo, scale));`,
    "}",
  ].join("\n");
}
