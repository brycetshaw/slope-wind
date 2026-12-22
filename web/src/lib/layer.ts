// MapLibre custom layer: the slope-wind field, computed per pixel on the GPU.
//
//   upslope = -(u * de + v * dn) * 3.6   km/h
//
// (u, v) is true-north wind (m/s) sampled bilinearly from the 2 km wind grid,
// (de, dn) the 30 m downslope unit vector. The hue is the angle between the wind and
// straight upslope (green = up the slope, red = across it, blue = down it, where snow loads);
// transparency and darkness show the total wind speed. See lib/slopecolor.ts.
//
// Cross-slope mode shows the component along the contour instead:
//   cross = -u * dn + v * de   (+ = crossing from your left as you face uphill)
// orange = from the left, teal = from the right.
// Flat ground (below the flat threshold) is green, scaled by total wind: lakes and
// meadows kite in any direction, so the kite filter only checks wind speed there.
// On slopes it passes wind near enough to upslope, and slopes shallow enough to kite up against the wind
// blowing down them (lib/upwind.ts).
//
// Snow-transport mode (comp 2): windA/windB hold where snow was blown over the last 24 h and the
// week before (see lib/snow.ts); slopes are loading (lee), cross-loading or scouring (windward),
// and reverse loading (loaded now, scoured the week before) is striped yellow.
//
// Wind stripes: terrain that passes the kite filter carries short dashes along the wind, dark and
// pointed at the downwind end and fading upwind. They sit in a square lattice fixed to the map whose cells double or halve
// with zoom (and with distance when tilted). Each cell has one direction, the wind at its centre, and
// its dashes stay inside the cell's circle, so a turning wind never bends or cuts a dash at a cell edge.

import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap, OverscaledTileID } from "maplibre-gl";
import { mapShaderChain, type MapUniforms } from "./pipeline";
import { EXTENT, MESH, gridMesh, hidden, meshRows, overlaps } from "./relief";
import { slopeColorGlsl } from "./slopecolor";
import { upwindGlsl, type UpwindLimits } from "./upwind";
import { LEE_COS, PRIOR_MIN, SNOW_FULL, SNOW_MIN_SLOPE } from "./snow";
import { normBounds, toNorm } from "./data";
import type { Field } from "./tiles";
import type { NormBounds, Tile } from "./types";

const VS = `#version 300 es
in vec2 a_pos;
uniform mat4 u_matrix;
uniform vec4 u_bounds;      // tile, normalized mercator: x0, y0(north), x1, y1
uniform vec4 u_wbounds;     // wind grid, same units
out vec2 v_tuv;
out vec2 v_wuv;
out vec2 v_pos;
uniform vec4 u_cells;       // this quad in stripe cells: origin, cells per a_pos unit
out vec2 v_cell;
void main() {
  vec2 p = mix(u_bounds.xy, u_bounds.zw, a_pos);
  v_pos = p;
  v_cell = u_cells.xy + a_pos * u_cells.zw;
  v_tuv = a_pos;
  v_wuv = (p - u_wbounds.xy) / (u_wbounds.zw - u_wbounds.xy);
  gl_Position = u_matrix * vec4(p, 0.0, 1.0);
}`;

// 3D terrain: MapLibre's terrain grid for one terrain tile, lifted by the same raster-dem tile with the same
// arithmetic as MapLibre's get_elevation and projectTileFor3D, so it lands on MapLibre's surface.
const VS3D = `#version 300 es
in vec2 a_pos;              // tile units, 0..8192
uniform mat4 u_matrix;      // the terrain tile's matrix (tile units -> clip)
uniform vec4 u_tile;        // tile origin (normalized mercator) and normalized mercator per tile unit
uniform vec4 u_bounds;
uniform vec4 u_wbounds;
uniform sampler2D u_dem;
uniform float u_dem_dim;
uniform mat4 u_dem_matrix;
uniform vec4 u_dem_unpack;
uniform float u_dem_exag;
out vec2 v_tuv;
out vec2 v_wuv;
out vec2 v_pos;
uniform vec4 u_cells;       // as in the flat shader
out vec2 v_cell;
float ele(vec2 pos) {
  vec4 rgb = (texture(u_dem, pos) * 255.0) * u_dem_unpack;
  return rgb.r + rgb.g + rgb.b - u_dem_unpack.a;
}
float elevation(vec2 pos) {
  vec2 coord = (u_dem_matrix * vec4(pos, 0.0, 1.0)).xy * u_dem_dim + 1.0;
  vec2 f = fract(coord);
  vec2 c = (floor(coord) + 0.5) / (u_dem_dim + 2.0);
  float d = 1.0 / (u_dem_dim + 2.0);
  float tl = ele(c);
  float tr = ele(c + vec2(d, 0.0));
  float bl = ele(c + vec2(0.0, d));
  float br = ele(c + vec2(d, d));
  return mix(mix(tl, tr, f.x), mix(bl, br, f.x), f.y) * u_dem_exag;
}
void main() {
  vec2 p = u_tile.xy + a_pos * u_tile.zw;
  v_pos = p;
  v_cell = u_cells.xy + a_pos * u_cells.zw;
  v_tuv = (p - u_bounds.xy) / (u_bounds.zw - u_bounds.xy);
  v_wuv = (p - u_wbounds.xy) / (u_wbounds.zw - u_wbounds.xy);
  gl_Position = u_matrix * vec4(a_pos, elevation(a_pos), 1.0);
}`;

const FS = (clip: boolean) => `#version 300 es
precision highp float;${clip ? "\n#define CLIP" : ""}
in vec2 v_tuv;
in vec2 v_wuv;
in vec2 v_pos;
in vec2 v_cell;               // position in the coarsest stripe cells, from an origin near the map centre
out vec4 o;
uniform vec4 u_holes[48];     // finer tiles drawn on top: skip them in the coarse pass
uniform int u_nholes;
uniform sampler2D u_terrain;  // de, dn, slope, hillshade
uniform sampler2D u_elev;
uniform int u_nodata;         // 1: this tile has pixels with no DEM (de = dn = byte 0), drawn transparent
uniform sampler2D u_windA;    // u10, v10, u700, v700 (m/s)
uniform sampler2D u_windB;
uniform sampler2D u_validA;   // 1 where windA's cells are loaded (tiles), 0 where not
uniform sampler2D u_validB;
uniform int u_mode;           // 0 = field of A, 1 = A - B
uniform int u_comp;           // 0 = up/down slope, 1 = cross-slope, 2 = snow transport
uniform float u_snowFull;     // snow transport units at full colour
uniform float u_snowMinSlope;
uniform float u_leeCos;
uniform float u_priorMin;
uniform vec2 u_elevEnc;       // offset, step
uniform vec4 u_filt;          // wind min, max (km/h), slope min, max (deg)
uniform float u_cosOff;       // cos(max angle off straight upslope)
uniform vec4 u_upwind;        // the kite filter's limits against the wind (upwindLimits)
uniform int u_filter;         // 0 off, 1 on
uniform float u_scale;        // km/h at full colour
uniform float u_opacity;
uniform float u_flat;
uniform int u_stripes;        // 1 = wind stripes on terrain that passes the kite filter
uniform vec4 u_lattice;       // stripe lattice in wind-grid uv: origin, size of a coarsest cell
uniform float u_cellPx;       // a coarsest cell's size on screen (CSS px) times clip w
uniform sampler2D u_elev0;    // the overview's elevation, so a cell gets one direction whichever tile draws it
uniform vec4 u_bounds0;       // the overview's bounds in wind-grid uv

// The wind corrections, generated from lib/pipeline.ts (one definition for the map, arrows, snow and the point view).
${mapShaderChain()}

// The map's wind; snow transport (comp 2) mixes the heights but takes no speed scale.
vec2 windAt(sampler2D t, float elev) {
  St st = chain(texture(t, v_wuv), elev);
  return (u_comp == 2 ? 1.0 : st.k) * mix(st.s, st.f, st.w);
}

const vec3 NEUTRAL = vec3(0.80);
const vec3 MORE = vec3(0.45, 0.22, 0.78);   // violet: A more upslope than B
const vec3 LESS = vec3(0.05, 0.55, 0.30);   // green: A less upslope than B
const vec3 FROM_LEFT = vec3(0.93, 0.47, 0.08);  // orange
const vec3 FROM_RIGHT = vec3(0.0, 0.58, 0.55);  // teal
const vec3 LOAD = vec3(0.62, 0.10, 0.52);       // magenta-purple: loading (lee)
const vec3 XLOAD = vec3(0.93, 0.60, 0.10);      // amber: cross-loading
const vec3 SCOUR = vec3(0.45, 0.62, 0.80);      // pale steel blue: scouring (windward)
const vec3 REVERSE = vec3(1.0, 0.86, 0.10);     // yellow stripes: reverse loading

// Hue by angle off upslope, darkness and opacity by total wind, generated from lib/slopecolor.ts.
${slopeColorGlsl()}

// Sine of the steepest slope to kite against v km/h blowing down it, generated from lib/upwind.ts.
${upwindGlsl()}

float comp(vec2 w, vec2 d) {
  return u_comp == 1 ? -w.x * d.y + w.y * d.x : -dot(w, d);
}

vec3 diverge(float v, vec3 neg, vec3 pos) {
  float t = clamp(v / u_scale, -1.0, 1.0);
  return t >= 0.0 ? mix(NEUTRAL, pos, pow(t, 0.75)) : mix(NEUTRAL, neg, pow(-t, 0.75));
}

const float CELL = 38.0;      // stripe cell size on screen, CSS px (between CELL / 1.41 and CELL * 1.41)

// Wind stripes of one lattice level (n cells per coarsest cell, each px wide on screen) at this pixel:
// x = the dark dash, y = the dash with its light edge. dx, dy: v_cell's change per device pixel.
vec2 dashes(float n, float px, vec2 dx, vec2 dy) {
  vec2 g = v_cell * n;
  vec2 c = floor(g) + 0.5;
  vec2 q = g - c;
  if (dot(q, q) > 0.25) return vec2(0.0);
  vec2 uv = u_lattice.xy + c / n * u_lattice.zw;
  if (textureLod(u_validA, uv, 0.0).r < 0.99) return vec2(0.0);
  float elev = u_elevEnc.x + textureLod(u_elev0, (uv - u_bounds0.xy) / (u_bounds0.zw - u_bounds0.xy), 0.0).r * 255.0 * u_elevEnc.y;
  St st = chain(textureLod(u_windA, uv, 0.0), elev);
  vec2 w = st.k * mix(st.s, st.f, st.w) * 3.6;
  float spd = length(w);
  float on = smoothstep(4.0, 8.0, spd);       // direction means little in a near calm
  if (on == 0.0) return vec2(0.0);
  vec2 a = vec2(w.x, -w.y) / spd;             // downwind on the map (y runs south)
  vec2 b = vec2(-a.y, a.x);
  // two dashes side by side, staggered along the wind
  float x = dot(q, a), y = dot(q, b);
  float side = y < 0.0 ? -1.0 : 1.0;
  float s = (x - side * 0.05) / 0.4;         // -1 at the upwind end, 1 at the downwind end
  float r = (abs(y) - 0.2) * px;             // CSS px off the dash's axis
  float tail = clamp(0.5 * s + 0.5, 0.0, 1.0);
  // antialias by the pixel's footprint across and along the dash, in CSS px
  float fr = max(1e-3, (abs(dot(dx, b)) + abs(dot(dy, b))) * n * px);
  float fs = max(1e-3, (abs(dot(dx, a)) + abs(dot(dy, a))) * n * px);
  float end = clamp((1.0 - abs(s)) * 0.4 * px / fs + 0.5, 0.0, 1.0);
  // a thin shaft with a small pointed head (the last 6 px): a plain wedge reads as pointing upwind
  float left = (1.0 - s) * 0.4 * px;
  float hw = left < 6.0 ? 0.42 * max(left, 0.0) : 0.75;
  vec2 hws = vec2(hw, hw + 1.0);
  vec2 cov = clamp((hws + 0.5 * fr - abs(r)) / fr, 0.0, 1.0) * min(vec2(1.0), 2.0 * hws / fr);
  return cov * end * on * smoothstep(0.0, 0.85, tail) * smoothstep(12.0, 22.0, px);
}

void main() {
  vec2 cdx = dFdx(v_cell), cdy = dFdy(v_cell);
#ifdef CLIP
  // 3D: the terrain grid spans more than this tile.
  if (v_tuv.x < 0.0 || v_tuv.y < 0.0 || v_tuv.x >= 1.0 || v_tuv.y >= 1.0) discard;
#endif
  for (int i = 0; i < 48; i++) {
    if (i >= u_nholes) break;
    vec4 b = u_holes[i];
    if (v_pos.x >= b.x && v_pos.x < b.z && v_pos.y >= b.y && v_pos.y < b.w) discard;
  }
  // wind cells not loaded (yet) draw nothing, never calm: the mask is 1 only where all four cells are
  if (texture(u_validA, v_wuv).r < 0.99) discard;
  bool validB = texture(u_validB, v_wuv).r >= 0.99;
  if (u_mode == 1 && !validB) discard;
  vec4 t = texture(u_terrain, v_tuv);
  float eb = texture(u_elev, v_tuv).r;
  if (u_nodata == 1) {
    // No DEM here (ocean, outside Canada): nothing. Next to it, the nearest pixel instead of blending
    // with the no-data mark (which would bend the slope direction along the coast).
    ivec2 sz = textureSize(u_terrain, 0);
    ivec2 pn = clamp(ivec2(floor(v_tuv * vec2(sz))), ivec2(0), sz - 1);
    vec4 tn = texelFetch(u_terrain, pn, 0);
    if (tn.r + tn.g < 0.5 / 255.0) discard;
    ivec2 p0 = clamp(ivec2(floor(v_tuv * vec2(sz) - 0.5)), ivec2(0), sz - 1);
    ivec2 p1 = min(p0 + 1, sz - 1);
    vec4 a = texelFetch(u_terrain, p0, 0), b = texelFetch(u_terrain, ivec2(p1.x, p0.y), 0);
    vec4 c = texelFetch(u_terrain, ivec2(p0.x, p1.y), 0), e = texelFetch(u_terrain, p1, 0);
    if (min(min(a.r + a.g, b.r + b.g), min(c.r + c.g, e.r + e.g)) < 0.5 / 255.0) {
      t = tn;
      eb = texelFetch(u_elev, pn, 0).r;
    }
  }
  vec2 d = t.rg * (255.0 / 127.5) - 1.0;
  float dl = length(d);
  d = dl > 0.01 ? d / dl : vec2(0.0);
  float slope = t.b * 90.0;
  float relief = 0.45 + 0.75 * t.a, shade = relief;
  float elev = u_elevEnc.x + eb * 255.0 * u_elevEnc.y;

  vec2 wa = windAt(u_windA, elev) * 3.6;
  float upA = -dot(wa, d);
  vec3 col;
  float spd = length(wa);
  // Flat ground (lakes, meadows, valley flats): direction doesn't matter, only total wind.
  bool byAngle = u_mode == 0 && u_comp == 0;    // the up/down slope view
  // By angle, ground with no fall line (slope stored as 0, as in offUpslope) is flat whatever the threshold:
  // there is nothing to measure the angle from.
  bool isFlat = slope < u_flat || (byAngle && (dl <= 0.01 || t.b < 0.5 / 255.0));
  float cosUp = isFlat || spd < 0.01 ? 1.0 : upA / spd;
  float alpha = u_opacity;
  if (u_comp == 2) {
    vec2 q = windAt(u_windA, elev);             // transport units, not m/s
    float m = length(q);
    col = NEUTRAL;
    if (slope >= u_snowMinSlope && m >= 0.1) {
      float c = dot(q / m, d);
      vec3 cls = c > u_leeCos ? LOAD : (c < -u_leeCos ? SCOUR : XLOAD);
      col = mix(NEUTRAL, cls, sqrt(clamp(m / u_snowFull, 0.0, 1.0)));
      vec2 qp = windAt(u_windB, elev);
      float mp = length(qp);
      if (validB && c > u_leeCos && m >= 0.5 && mp >= u_priorMin && dot(qp / mp, d) < -0.3
          && mod(gl_FragCoord.x + gl_FragCoord.y, 9.0) < 3.0) col = REVERSE;
    }
    col *= shade;
    o = vec4(col * u_opacity, u_opacity);
    return;
  }
  if (u_mode == 1) {
    vec2 wb = windAt(u_windB, elev) * 3.6;
    col = isFlat ? diverge(spd - length(wb), LESS, MORE) : diverge(comp(wa, d) - comp(wb, d), LESS, MORE);
  } else if (byAngle) {
    col = slopeColor(cosUp, slopeStrength(spd, u_filt.x, u_scale));
    alpha *= slopeAlpha(spd, u_filt.x, u_scale);
    shade = 0.72 + 0.39 * t.a;                  // gentler relief: here darkness means wind
  } else if (isFlat) {
    col = mix(NEUTRAL, slopeColor(1.0, 0.5), pow(clamp(spd / u_scale, 0.0, 1.0), 0.75));
  } else {
    col = diverge(comp(wa, d), FROM_RIGHT, FROM_LEFT);
  }
  bool stripe = false;
  if (u_filter == 1 && u_mode == 0) {
    // the kite filter: flat ground only needs the wind range; a slope passes in wind near enough to upslope,
    // or when it is shallow enough to kite against the part of the wind blowing down it
    bool windOk = spd >= u_filt.x && spd <= u_filt.y;
    bool ok = isFlat ? windOk
            : windOk && ((slope >= u_filt.z && slope <= u_filt.w && spd > 0.0 && cosUp >= u_cosOff)
                || sin(radians(slope)) <= upwindSin(max(0.0, -upA), u_upwind));
    // By angle, only terrain with enough wind turns grey: below the minimum the colour has already faded out.
    if (!ok && !(byAngle && spd < u_filt.x)) {
      col = mix(col, vec3(0.93), 0.82);
      alpha = 0.55 * u_opacity * (byAngle ? slopeOnset(spd, u_filt.x, u_scale) : 1.0);
      shade = relief;
    }
    stripe = ok && u_stripes == 1;
  }
  col *= shade;
  if (byAngle) col = min(col, 1.0);
  vec4 px = vec4(col * alpha, alpha);           // premultiplied
  if (stripe) {
    // the lattice level for this pixel's scale; around a doubling the two levels cross-fade
    float px0 = u_cellPx * gl_FragCoord.w;
    float lod = max(0.0, log2(px0 / CELL));
    float f = smoothstep(0.42, 0.58, fract(lod)), n = exp2(floor(lod));
    vec2 m = vec2(0.0);
    if (f < 1.0) m += (1.0 - f) * dashes(n, px0 / n, cdx, cdy);
    if (f > 0.0) m += f * dashes(2.0 * n, 0.5 * px0 / n, cdx, cdy);
    // the dashes keep the full opacity where the colour under them is nearly transparent
    float edge = byAngle ? 0.5 + 0.25 * slopeStrength(spd, u_filt.x, u_scale) : 0.5;   // brighter on dark colours
    px = mix(px, vec4(vec3(1.0), 1.0) * u_opacity, edge * (m.y - m.x));
    px = mix(px, vec4(vec3(0.07), 1.0) * u_opacity, 0.88 * m.x);
  }
  o = px;
}`;

function compile(gl: WebGL2RenderingContext, type: GLenum, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
  return s;
}

/** An uploaded terrain tile. */
export interface TileHandle {
  key: string;
  rank: number;
  bounds: NormBounds;
  tex: WebGLTexture;
  etex: WebGLTexture;
  /** Some pixels have no DEM. */
  nodata?: boolean;
}

/** Up to this many finer tiles cut holes in one tile (the shader's u_holes). */
export const MAX_HOLES = 48;

/**
 * The finer tiles that cut holes in tile t: coarser ones first, leaving out any that lies inside one
 * already listed (a 30 m tile inside a 90 m hole changes nothing), so a large pyramid stays within MAX_HOLES.
 */
export function holesOf<T extends Pick<TileHandle, "rank" | "bounds">>(t: T, tiles: readonly T[]): T[] {
  const inside = (a: NormBounds, h: NormBounds) => {
    const tol = (h[2] - h[0]) * 2e-3;
    return a[0] >= h[0] - tol && a[1] >= h[1] - tol && a[2] <= h[2] + tol && a[3] <= h[3] + tol;
  };
  const out: T[] = [];
  for (const x of tiles.filter((x) => x.rank > t.rank && overlaps(x.bounds, t.bounds)).sort((a, b) => a.rank - b.rank)) {
    if (!out.some((h) => inside(x.bounds, h.bounds))) out.push(x);
  }
  return out.slice(0, MAX_HOLES);
}

export type Compare = "off" | "swipe" | "diff";

export interface LayerParams {
  /** The wind corrections' uniforms (lib/pipeline mapUniforms). */
  chain: MapUniforms;
  comp: 0 | 1 | 2;
  elevEnc: [number, number];
  filt: [number, number, number, number];
  maxOff: number;
  /** The kite filter's limits against the wind. */
  upwind: UpwindLimits;
  filter: boolean;
  scale: number;
  diffScale: number;
  opacity: number;
  flat: number;
  compare: Compare;
  /** Wind stripes on terrain that passes the kite filter. */
  stripes: boolean;
}

interface Prog {
  prog: WebGLProgram;
  loc: Record<string, WebGLUniformLocation | null>;
  vao: WebGLVertexArrayObject;
}

/** What render() needs from MapLibre's terrain (internal API, typed loosely on purpose). */
interface TerrainTile { tileID: OverscaledTileID }
interface TerrainLike {
  tileManager: { getRenderableTiles(): (TerrainTile | undefined)[] };
  getTerrainData(id: OverscaledTileID): {
    u_terrain_dim: number; u_terrain_matrix: ArrayLike<number>; u_terrain_unpack: ArrayLike<number>;
    u_terrain_exaggeration: number; texture: WebGLTexture;
  };
}

/** A wind texture and its mask, reused from one time step to the next; rects: the patches last written. */
interface WindSlot {
  nx: number;
  ny: number;
  tex: WebGLTexture;
  mask: WebGLTexture;
  rects: { x0: number; y0: number; w: number; h: number }[];
}

let zeroBuf = new Uint8Array(0);
/** n zero bytes (a shared buffer, grown as needed). */
function zeros(n: number): Uint8Array {
  if (zeroBuf.length < n) zeroBuf = new Uint8Array(n);
  return zeroBuf.subarray(0, n);
}

export class SlopeWindLayer implements CustomLayerInterface {
  readonly id = "slope-wind";
  readonly type = "custom" as const;
  tiles: TileHandle[] = [];   // drawn in order (coarse first)
  windA: WebGLTexture | null = null;
  windB: WebGLTexture | null = null;
  validA: WebGLTexture | null = null;   // R8 masks: which cells of windA / windB are loaded
  validB: WebGLTexture | null = null;
  private slotA: WindSlot | null = null;
  private slotB: WindSlot | null = null;
  wbounds: NormBounds | null = null;    // the wind textures' grid (full, or the overview)
  params: Partial<LayerParams> = {};
  split = 0.5;                // swipe position, fraction of canvas width
  map: MapLibreMap | null = null;
  gl: WebGL2RenderingContext | null = null;
  private flat!: Prog;        // one quad per tile (no terrain): the 2D map
  private relief!: Prog;      // MapLibre's terrain grid per terrain tile (3D terrain on)

  /** "3d" while MapLibre's terrain is on: MapLibre then hands render() its 3D depth range, LEQUAL, with the terrain's depth in the buffer. */
  get renderingMode(): "2d" | "3d" {
    return this.map?.terrain ? "3d" : "2d";
  }

  private program(gl: WebGL2RenderingContext, vs: string, fs: string, verts: Float32Array, index?: Uint16Array): Prog {
    const p = gl.createProgram()!;
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "link");
    const loc: Record<string, WebGLUniformLocation | null> = {};
    const n: number = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i)!.name;
      loc[name] = gl.getUniformLocation(p, name);
    }
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(p, "a_pos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    if (index) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW);
    }
    gl.bindVertexArray(null);
    return { prog: p, loc, vao };
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    if (!(gl instanceof WebGL2RenderingContext)) throw new Error("WebGL2 is required");
    this.map = map;
    this.gl = gl;
    this.flat = this.program(gl, VS, FS(false), new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]));
    const mesh = gridMesh();
    this.relief = this.program(gl, VS3D, FS(true), mesh.pos, mesh.index);
  }

  private tex(internal: GLenum, format: GLenum, type: GLenum, w: number, h: number, data: ArrayBufferView | null, filter: GLenum): WebGLTexture {
    const gl = this.gl!;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  /**
   * Upload a decoded terrain tile; returns a handle for setTiles().
   * rank: 0 = coarsest; finer tiles are drawn later and cut holes in coarser ones.
   */
  addTile(tile: Tile, rank = 0): TileHandle {
    const gl = this.gl!;
    return {
      key: tile.key,
      rank,
      bounds: tile.bounds,
      tex: this.tex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, tile.w, tile.h, tile.rgba, gl.LINEAR),
      etex: this.tex(gl.R8, gl.RED, gl.UNSIGNED_BYTE, tile.w, tile.h, tile.elev, gl.LINEAR),
      nodata: tile.nodata,
    };
  }

  dropTile(h: TileHandle): void {
    this.gl?.deleteTexture(h.tex);
    this.gl?.deleteTexture(h.etex);
  }

  setTiles(handles: TileHandle[]): void {
    this.tiles = handles;
    this.map?.triggerRepaint();
  }

  /**
   * Fill a slot's full-size wind texture and mask where the field has patches (texSubImage2D per tile).
   * The textures are kept while the grid's size stays (every time step would otherwise free and allocate
   * several MB of GPU memory: on phones that churn ends in a lost WebGL context); only the mask of the
   * previous patches is cleared (the shader discards where the mask is 0, so stale wind there is unseen).
   */
  private fillWind(slot: WindSlot | null, f: Field | null): WindSlot | null {
    const gl = this.gl!;
    if (!f) { this.dropWind(slot); return null; }
    const { nx, ny } = f.grid;
    if (!slot || slot.nx !== nx || slot.ny !== ny) {
      this.dropWind(slot);
      slot = {
        nx, ny, rects: [],
        tex: this.tex(gl.RGBA16F, gl.RGBA, gl.FLOAT, nx, ny, null, gl.LINEAR),
        mask: this.tex(gl.R8, gl.RED, gl.UNSIGNED_BYTE, nx, ny, null, gl.LINEAR),
      };
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, slot.mask);
    for (const r of slot.rects) gl.texSubImage2D(gl.TEXTURE_2D, 0, r.x0, r.y0, r.w, r.h, gl.RED, gl.UNSIGNED_BYTE, zeros(r.w * r.h));
    for (const p of f.patches) gl.texSubImage2D(gl.TEXTURE_2D, 0, p.x0, p.y0, p.w, p.h, gl.RED, gl.UNSIGNED_BYTE, p.ok);
    gl.bindTexture(gl.TEXTURE_2D, slot.tex);
    for (const p of f.patches) gl.texSubImage2D(gl.TEXTURE_2D, 0, p.x0, p.y0, p.w, p.h, gl.RGBA, gl.FLOAT, p.data);
    slot.rects = f.patches.map(({ x0, y0, w, h }) => ({ x0, y0, w, h }));
    return slot;
  }

  private dropWind(slot: WindSlot | null): void {
    if (slot) { this.gl?.deleteTexture(slot.tex); this.gl?.deleteTexture(slot.mask); }
  }

  /** The wind (or snow transport) fields to draw: A, and B for compare / the prior week. Both on the same grid. */
  setWind(a: Field | null, b: Field | null): void {
    this.slotA = this.fillWind(this.slotA, a);
    this.slotB = this.fillWind(this.slotB, b);
    this.windA = this.slotA?.tex ?? null;
    this.validA = this.slotA?.mask ?? null;
    this.windB = this.slotB?.tex ?? null;
    this.validB = this.slotB?.mask ?? null;
    const g = (a ?? b)?.grid;
    this.wbounds = g ? normBounds(g) : null;
    this.map?.triggerRepaint();
  }

  setParams(p: Partial<LayerParams>): void {
    Object.assign(this.params, p);
    this.map?.triggerRepaint();
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const P = this.params as LayerParams;
    if (!(gl instanceof WebGL2RenderingContext) || !this.tiles.length || !this.windA || !this.wbounds) return;
    const terrain = this.map?.terrain as unknown as TerrainLike | null | undefined;
    const pr = terrain ? this.relief : this.flat;
    const snow = P.comp === 2;
    const swipe = !snow && P.compare === "swipe" && this.windB;
    const diff = !snow && P.compare === "diff" && this.windB;
    gl.useProgram(pr.prog);
    gl.bindVertexArray(pr.vao);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const L = pr.loc;
    if (!terrain) gl.uniformMatrix4fv(L.u_matrix, false, args.defaultProjectionData.mainMatrix as Float32Array); // takes 0..1 mercator coordinates
    gl.uniform4fv(L.u_wbounds, this.wbounds);
    for (const [n, v] of Object.entries(P.chain.ints)) gl.uniform1i(L[n], v);
    for (const [n, v] of Object.entries(P.chain.floats)) {
      const f = [gl.uniform1fv, gl.uniform2fv, gl.uniform3fv, gl.uniform4fv][v.length - 1];
      f.call(gl, L[n], v);
    }
    gl.uniform2fv(L.u_elevEnc, P.elevEnc);
    gl.uniform4fv(L.u_filt, P.filt);
    gl.uniform1f(L.u_cosOff, Math.cos((P.maxOff * Math.PI) / 180));
    gl.uniform4fv(L.u_upwind, P.upwind);
    gl.uniform1i(L.u_filter, P.filter ? 1 : 0);
    gl.uniform1f(L.u_scale, diff ? P.diffScale : P.scale);
    gl.uniform1f(L.u_opacity, P.opacity);
    gl.uniform1f(L.u_flat, P.flat);
    gl.uniform1i(L.u_mode, diff ? 1 : 0);
    gl.uniform1i(L.u_comp, P.comp || 0);
    gl.uniform1f(L.u_snowFull, SNOW_FULL);
    gl.uniform1f(L.u_snowMinSlope, SNOW_MIN_SLOPE);
    gl.uniform1f(L.u_leeCos, LEE_COS);
    gl.uniform1f(L.u_priorMin, PRIOR_MIN);
    gl.uniform1i(L.u_terrain, 0);
    gl.uniform1i(L.u_elev, 1);
    gl.uniform1i(L.u_windA, 2);
    gl.uniform1i(L.u_windB, 3);
    gl.uniform1i(L.u_validA, 5);
    gl.uniform1i(L.u_validB, 6);

    // Wind stripes: a lattice of square cells, 2^level to the world's width. The coarsest level is five
    // doublings below the one at the map centre (far ground when tilted); its origin is a cell corner near
    // the centre, because 32-bit floats from the world's corner jitter when zoomed in.
    const tr = this.map!.transform, centre = tr.center;
    const o0 = this.tiles.find((t) => t.rank === 0);
    const stripes = !!(P.stripes && P.filter && !snow && !diff && o0);
    const level = Math.max(0, Math.round(tr.zoom) - 1), cells = 2 ** level;
    const [cx, cy] = toNorm(centre.lng, centre.lat).map((v) => Math.floor(v * cells));
    const cellsOf = (x: number, y: number, w: number, h: number) =>
      gl.uniform4f(L.u_cells, x * cells - cx, y * cells - cy, w * cells, h * cells);
    const toWind = ([x0, y0, x1, y1]: NormBounds): NormBounds => {
      const [a, b, c, d] = this.wbounds!;
      return [(x0 - a) / (c - a), (y0 - b) / (d - b), (x1 - a) / (c - a), (y1 - b) / (d - b)];
    };
    gl.uniform1i(L.u_stripes, stripes ? 1 : 0);
    gl.uniform1i(L.u_elev0, 7);
    if (o0 && stripes) {
      const [u0, v0, u1, v1] = toWind([cx / cells, cy / cells, (cx + 1) / cells, (cy + 1) / cells]);
      gl.uniform4f(L.u_lattice, u0, v0, u1 - u0, v1 - v0);
      gl.uniform1f(L.u_cellPx, (tr.worldSize / cells) * tr.cameraToCenterDistance);
      gl.uniform4fv(L.u_bounds0, toWind(o0.bounds));
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, o0.etex);
    }

    // finer tiles drawn later cut holes in coarser ones
    const holes = this.tiles.map((t) => holesOf(t, this.tiles));
    const useTile = (i: number) => {
      const t = this.tiles[i], h = holes[i];
      gl.uniform1i(L.u_nholes, h.length);
      gl.uniform1i(L.u_nodata, t.nodata ? 1 : 0);
      if (h.length) gl.uniform4fv(L["u_holes[0]"], h.flatMap((x) => x.bounds));
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, t.etex);
      gl.uniform4fv(L.u_bounds, t.bounds);
    };

    const drawFlat = () => {
      for (let i = 0; i < this.tiles.length; i++) {
        useTile(i);
        const [x0, y0, x1, y1] = this.tiles[i].bounds;
        cellsOf(x0, y0, x1 - x0, y1 - y0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    };

    // 3D: for each of MapLibre's terrain tiles, the rows of its grid under each of our tiles.
    const drawRelief = (terrain: TerrainLike) => {
      gl.uniform1i(L.u_dem, 4);
      for (const tt of terrain.tileManager.getRenderableTiles()) {
        if (!tt) continue;
        const pd = tr.getProjectionData({ overscaledTileID: tt.tileID, applyTerrainMatrix: false, applyGlobeMatrix: true });
        const [x0, y0, unit] = pd.tileMercatorCoords;
        const span = unit * EXTENT;
        const tb: NormBounds = [x0, y0, x0 + span, y0 + span];
        let first = true;
        for (let i = 0; i < this.tiles.length; i++) {
          const b = this.tiles[i].bounds;
          if (!overlaps(b, tb) || hidden(tb, b, holes[i].map((h) => h.bounds))) continue;
          const rows = meshRows(y0, span, b[1], b[3]);
          if (!rows) continue;
          if (first) {
            first = false;
            const td = terrain.getTerrainData(tt.tileID);
            gl.uniformMatrix4fv(L.u_matrix, false, pd.mainMatrix as Float32Array);
            gl.uniform4f(L.u_tile, x0, y0, unit, unit);
            cellsOf(x0, y0, unit, unit);
            gl.uniform1f(L.u_dem_dim, td.u_terrain_dim);
            gl.uniformMatrix4fv(L.u_dem_matrix, false, Float32Array.from(td.u_terrain_matrix));
            gl.uniform4fv(L.u_dem_unpack, Float32Array.from(td.u_terrain_unpack));
            gl.uniform1f(L.u_dem_exag, td.u_terrain_exaggeration);
            gl.activeTexture(gl.TEXTURE4);
            gl.bindTexture(gl.TEXTURE_2D, td.texture);
          }
          useTile(i);
          gl.drawElements(gl.TRIANGLES, (rows[1] - rows[0]) * MESH * 6, gl.UNSIGNED_SHORT, rows[0] * MESH * 6 * 2);
        }
      }
    };

    if (terrain) {
      // MapLibre set its 3D depth mode (LEQUAL, 3D range) and the terrain's depth is in the buffer: draw the
      // same surface, a hair nearer, without writing depth; cull like MapLibre's terrain so hidden faces stay hidden.
      gl.depthMask(false);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.frontFace(gl.CCW);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(-1, -2);
    }
    const pass = (windTex: WebGLTexture | null, valid: WebGLTexture | null) => {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, windTex);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.windB || windTex);
      gl.activeTexture(gl.TEXTURE5);
      gl.bindTexture(gl.TEXTURE_2D, valid);
      gl.activeTexture(gl.TEXTURE6);
      gl.bindTexture(gl.TEXTURE_2D, this.validB || valid);
      if (terrain) drawRelief(terrain); else drawFlat();
    };

    if (swipe) {
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const sx = Math.round(this.split * w);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, sx, h);
      pass(this.windA, this.validA);
      gl.scissor(sx, 0, w - sx, h);
      pass(this.windB, this.validB);
      gl.disable(gl.SCISSOR_TEST);
    } else {
      pass(this.windA, this.validA);
    }
    if (terrain) {
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.disable(gl.CULL_FACE);
    }
    gl.bindVertexArray(null);
  }
}
