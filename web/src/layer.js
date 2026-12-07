// MapLibre custom layer: the slope-wind field, computed per pixel on the GPU.
//
//   upslope = -(u * de + v * dn) * 3.6   km/h
//
// (u, v) is true-north wind (m/s) sampled bilinearly from the 2 km wind grid,
// (de, dn) the 30 m downslope unit vector. Red = wind blowing uphill,
// blue = downhill (lee, where snow loads), grey = flat (< 2°).
//
// Cross-slope mode shows the component along the contour instead:
//   cross = -u * dn + v * de   (+ = crossing from your left as you face uphill)
// orange = from the left, teal = from the right.
// Flat ground (below the flat threshold) is gold, scaled by total wind: lakes and
// meadows kite in any direction, so the kite filter only checks wind speed there.

const VS = `#version 300 es
in vec2 a_pos;
uniform mat4 u_matrix;
uniform vec4 u_bounds;      // tile, normalized mercator: x0, y0(north), x1, y1
uniform vec4 u_wbounds;     // wind grid, same units
out vec2 v_tuv;
out vec2 v_wuv;
out vec2 v_pos;
void main() {
  vec2 p = mix(u_bounds.xy, u_bounds.zw, a_pos);
  v_pos = p;
  v_tuv = a_pos;
  v_wuv = (p - u_wbounds.xy) / (u_wbounds.zw - u_wbounds.xy);
  gl_Position = u_matrix * vec4(p, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 v_tuv;
in vec2 v_wuv;
in vec2 v_pos;
out vec4 o;
uniform vec4 u_holes[48];     // finer tiles drawn on top: skip them in the coarse pass
uniform int u_nholes;
uniform sampler2D u_terrain;  // de, dn, slope, hillshade
uniform sampler2D u_elev;
uniform sampler2D u_windA;    // u10, v10, u700, v700 (m/s)
uniform sampler2D u_windB;
uniform int u_mode;           // 0 = field of A, 1 = A - B
uniform int u_comp;           // 0 = up/down slope, 1 = cross-slope
uniform int u_level;          // 0 = 10 m, 1 = 700 hPa, 2 = blend
uniform vec2 u_blend;         // elevation (m) where blend goes 10 m -> 700 hPa
uniform vec2 u_elevEnc;       // offset, step
uniform vec4 u_filt;          // wind min, max (km/h), slope min, max (deg)
uniform float u_cosOff;       // cos(max angle off straight upslope)
uniform int u_filter;         // 0 off, 1 on
uniform float u_scale;        // km/h at full colour
uniform float u_opacity;
uniform float u_flat;

vec2 windAt(sampler2D t, float elev) {
  vec4 w = texture(t, v_wuv);
  if (u_level == 0) return w.xy;
  if (u_level == 1) return w.zw;
  return mix(w.xy, w.zw, smoothstep(u_blend.x, u_blend.y, elev));
}

const vec3 NEUTRAL = vec3(0.80);
const vec3 UP = vec3(0.86, 0.17, 0.15);     // red
const vec3 DOWN = vec3(0.10, 0.39, 0.80);   // blue
const vec3 MORE = vec3(0.45, 0.22, 0.78);   // violet: A more upslope than B
const vec3 LESS = vec3(0.05, 0.55, 0.30);   // green: A less upslope than B
const vec3 FROM_LEFT = vec3(0.93, 0.47, 0.08);  // orange
const vec3 FROM_RIGHT = vec3(0.0, 0.58, 0.55);  // teal
const vec3 FLAT = vec3(0.98, 0.76, 0.0);        // gold: flat ground, by total wind

float comp(vec2 w, vec2 d) {
  return u_comp == 1 ? -w.x * d.y + w.y * d.x : -dot(w, d);
}

vec3 diverge(float v, vec3 neg, vec3 pos) {
  float t = clamp(v / u_scale, -1.0, 1.0);
  return t >= 0.0 ? mix(NEUTRAL, pos, pow(t, 0.75)) : mix(NEUTRAL, neg, pow(-t, 0.75));
}

void main() {
  for (int i = 0; i < 48; i++) {
    if (i >= u_nholes) break;
    vec4 b = u_holes[i];
    if (v_pos.x >= b.x && v_pos.x < b.z && v_pos.y >= b.y && v_pos.y < b.w) discard;
  }
  vec4 t = texture(u_terrain, v_tuv);
  vec2 d = t.rg * (255.0 / 127.5) - 1.0;
  float dl = length(d);
  d = dl > 0.01 ? d / dl : vec2(0.0);
  float slope = t.b * 90.0;
  float shade = 0.45 + 0.75 * t.a;
  float elev = u_elevEnc.x + texture(u_elev, v_tuv).r * 255.0 * u_elevEnc.y;

  vec2 wa = windAt(u_windA, elev) * 3.6;
  float upA = -dot(wa, d);
  vec3 col;
  float spd = length(wa);
  // Flat ground (lakes, meadows, valley flats): direction doesn't matter, only total wind.
  bool isFlat = slope < u_flat;
  if (u_mode == 1) {
    vec2 wb = windAt(u_windB, elev) * 3.6;
    col = isFlat ? diverge(spd - length(wb), LESS, MORE) : diverge(comp(wa, d) - comp(wb, d), LESS, MORE);
  } else if (isFlat) {
    col = mix(NEUTRAL, FLAT, pow(clamp(spd / u_scale, 0.0, 1.0), 0.75));
  } else if (u_comp == 1) {
    col = diverge(comp(wa, d), FROM_RIGHT, FROM_LEFT);
  } else {
    col = diverge(upA, DOWN, UP);
  }
  float alpha = u_opacity;
  if (u_filter == 1 && u_mode == 0) {
    bool windOk = spd >= u_filt.x && spd <= u_filt.y;
    bool ok = isFlat ? windOk
            : windOk && slope >= u_filt.z && slope <= u_filt.w && spd > 0.0 && upA / spd >= u_cosOff;
    if (!ok) { col = mix(col, vec3(0.93), 0.82); alpha *= 0.55; }
  }
  col *= shade;
  o = vec4(col * alpha, alpha);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

export class SlopeWindLayer {
  constructor() {
    this.id = "slope-wind";
    this.type = "custom";
    this.renderingMode = "2d";
    this.tiles = [];          // [{bounds, tex, etex}] drawn in order (coarse first)
    this.windA = null;
    this.windB = null;
    this.params = {};
    this.split = 0.5;         // swipe position, fraction of canvas width
  }

  onAdd(map, gl) {
    if (!(gl instanceof WebGL2RenderingContext)) throw new Error("WebGL2 is required");
    this.map = map;
    this.gl = gl;
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    this.prog = p;
    this.loc = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i).name;
      this.loc[name] = gl.getUniformLocation(p, name);
    }
    this.aPos = gl.getAttribLocation(p, "a_pos");
    this.buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.enableVertexAttribArray(this.aPos);
    gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  _tex(internal, format, type, w, h, data, filter) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  /** Upload a decoded terrain tile; returns a handle for setTiles(). */
  /** rank: 0 = coarsest; finer tiles are drawn later and cut holes in coarser ones. */
  addTile(tile, rank = 0) {
    const gl = this.gl;
    return {
      key: tile.key,
      rank,
      bounds: tile.bounds,
      tex: this._tex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, tile.w, tile.h, tile.rgba, gl.LINEAR),
      etex: this._tex(gl.R8, gl.RED, gl.UNSIGNED_BYTE, tile.w, tile.h, tile.elev, gl.LINEAR),
    };
  }

  dropTile(h) {
    this.gl.deleteTexture(h.tex);
    this.gl.deleteTexture(h.etex);
  }

  setTiles(handles) {
    this.tiles = handles;
    this.map?.triggerRepaint();
  }

  _wind(slot, grid, data) {
    const gl = this.gl;
    if (this[slot]) gl.deleteTexture(this[slot]);
    this[slot] = data
      ? this._tex(gl.RGBA16F, gl.RGBA, gl.FLOAT, grid.nx, grid.ny, data, gl.LINEAR)
      : null;
  }

  setWind(grid, a, b) {
    this._wind("windA", grid, a);
    this._wind("windB", grid, b);
    this.map?.triggerRepaint();
  }

  setParams(p) {
    Object.assign(this.params, p);
    this.map?.triggerRepaint();
  }

  render(gl, args) {
    const P = this.params;
    if (!this.tiles.length || !this.windA || !P.wbounds) return;
    const swipe = P.compare === "swipe" && this.windB;
    const diff = P.compare === "diff" && this.windB;
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const L = this.loc;
    gl.uniformMatrix4fv(L.u_matrix, false, args.defaultProjectionData.mainMatrix); // takes 0..1 mercator coordinates
    gl.uniform4fv(L.u_wbounds, P.wbounds);
    gl.uniform1i(L.u_level, P.level);
    gl.uniform2fv(L.u_blend, P.blend);
    gl.uniform2fv(L.u_elevEnc, P.elevEnc);
    gl.uniform4fv(L.u_filt, P.filt);
    gl.uniform1f(L.u_cosOff, Math.cos((P.maxOff * Math.PI) / 180));
    gl.uniform1i(L.u_filter, P.filter ? 1 : 0);
    gl.uniform1f(L.u_scale, diff ? P.diffScale : P.scale);
    gl.uniform1f(L.u_opacity, P.opacity);
    gl.uniform1f(L.u_flat, P.flat);
    gl.uniform1i(L.u_mode, diff ? 1 : 0);
    gl.uniform1i(L.u_comp, P.comp || 0);
    gl.uniform1i(L.u_terrain, 0);
    gl.uniform1i(L.u_elev, 1);
    gl.uniform1i(L.u_windA, 2);
    gl.uniform1i(L.u_windB, 3);

    const pass = (windTex) => {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, windTex);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.windB || windTex);
      for (const t of this.tiles) {
        const b = t.bounds;
        const holes = this.tiles.filter((x) => x.rank > t.rank
          && x.bounds[0] < b[2] && x.bounds[2] > b[0] && x.bounds[1] < b[3] && x.bounds[3] > b[1]).slice(0, 48);
        gl.uniform1i(L.u_nholes, holes.length);
        if (holes.length) gl.uniform4fv(L["u_holes[0]"], holes.flatMap((x) => x.bounds));
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, t.tex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, t.etex);
        gl.uniform4fv(L.u_bounds, t.bounds);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    };

    if (swipe) {
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const sx = Math.round(this.split * w);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, sx, h);
      pass(this.windA);
      gl.scissor(sx, 0, w - sx, h);
      pass(this.windB);
      gl.disable(gl.SCISSOR_TEST);
    } else {
      pass(this.windA);
    }
    gl.bindVertexArray(null);
  }
}
