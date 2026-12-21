import { GLYPH_SIZE, RING, glyphShapes, glyphText, type WindRange } from "../lib/glyph";
import { BEAUFORT_COLOR, beaufort } from "../lib/beaufort";
import { RAIL_DOTS, railDots } from "../lib/rail";
import { css, slopeColor } from "../lib/slopecolor";
import type { GlyphInfo } from "../lib/types";

const C = GLYPH_SIZE / 2;
const FLAT_RING = css(slopeColor(0, 0.5));

const RAIL_R = 33;

/** Beaufort dot rail on an arc under the ring: a dark track keeps every force colour (the reds too) apart from
 *  the red cross-slope arrow, and each dot has a thin dark outline. Sits under the glyph so it never hides it. */
function Rail({ speed }: { speed: number }) {
  const dots = railDots(beaufort(speed), C, C, RAIL_R);
  const col = BEAUFORT_COLOR[Math.min(beaufort(speed), 12)]!;
  const a = (i: number) => `${dots[i]!.x.toFixed(1)},${dots[i]!.y.toFixed(1)}`;
  return (
    <g className="rail">
      <path d={`M${a(0)} A${RAIL_R},${RAIL_R} 0 0 0 ${a(RAIL_DOTS - 1)}`} fill="none" stroke="rgba(17,17,17,.78)" strokeWidth={8} strokeLinecap="round" />
      {dots.map((d, i) => d.on
        ? <circle key={i} cx={d.x} cy={d.y} r={2.9} fill={col} stroke="#111" strokeWidth={0.8} />
        : <circle key={i} cx={d.x} cy={d.y} r={2.4} fill="rgba(0,0,0,.5)" stroke="#e6e6e6" strokeOpacity={0.85} strokeWidth={1} />)}
    </g>
  );
}

/** The slope cursor icon (see lib/glyph.ts). */
export function Glyph({ info, bearing, range, size = GLYPH_SIZE, rail = false }: { info: GlyphInfo; bearing: number; range?: WindRange; size?: number; rail?: boolean }) {
  const g = glyphShapes(info, bearing, range);
  return (
    <svg viewBox={`0 0 ${GLYPH_SIZE} ${GLYPH_SIZE}`} width={size} height={size} className="glyph" aria-hidden="true">
      <circle cx={C} cy={C} r={RING} fill="rgba(255,255,255,.85)" stroke="#1b1b1b" strokeWidth={1.5} />
      {rail && info.wind && <Rail speed={info.wind.speed} />}
      <line {...g.north} stroke="#1b1b1b" strokeWidth={2} />
      {g.fall
        ? <path d={g.fall} fill="#7a4a22" stroke="#fff" strokeWidth={1.2} strokeLinejoin="round" />
        : <circle cx={C} cy={C} r={RING} fill="none" stroke={FLAT_RING} strokeWidth={3} />}
      {g.arrow && (
        <>
          <line {...g.arrow.line} stroke="#fff" strokeWidth={6.5} strokeLinecap="round" />
          <line {...g.arrow.line} stroke={g.arrow.color} strokeWidth={3.5} strokeLinecap="round" />
          <path d={g.arrow.head} fill={g.arrow.color} stroke="#fff" strokeWidth={1.2} strokeLinejoin="round" />
        </>
      )}
    </svg>
  );
}

/** Glyph centred on the point with its label underneath (inside a map marker). */
export function GlyphMarkerBody({ info, bearing, range, name }: { info: GlyphInfo; bearing: number; range?: WindRange; name?: string | null }) {
  return (
    <>
      <div className="glyph-icon"><Glyph info={info} bearing={bearing} range={range} rail /></div>
      <div className="glyph-label">
        {name && <b>{name}</b>}
        {glyphText(info).map((line, i) => <div key={i}>{line}</div>)}
      </div>
    </>
  );
}
