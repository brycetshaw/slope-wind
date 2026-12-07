import { GLYPH_SIZE, RING, glyphShapes, glyphText } from "../lib/glyph";
import type { GlyphInfo } from "../lib/types";

const C = GLYPH_SIZE / 2;

/** The slope cursor icon (see lib/glyph.ts). */
export function Glyph({ info, bearing, size = GLYPH_SIZE }: { info: GlyphInfo; bearing: number; size?: number }) {
  const g = glyphShapes(info, bearing);
  return (
    <svg viewBox={`0 0 ${GLYPH_SIZE} ${GLYPH_SIZE}`} width={size} height={size} className="glyph" aria-hidden="true">
      <circle cx={C} cy={C} r={RING} fill="rgba(255,255,255,.85)" stroke="#1b1b1b" strokeWidth={1.5} />
      <line {...g.north} stroke="#1b1b1b" strokeWidth={2} />
      {g.fall
        ? <path d={g.fall} fill="#7a4a22" stroke="#fff" strokeWidth={1.2} strokeLinejoin="round" />
        : <circle cx={C} cy={C} r={RING} fill="none" stroke="#e0a400" strokeWidth={3} />}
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
export function GlyphMarkerBody({ info, bearing, name }: { info: GlyphInfo; bearing: number; name?: string | null }) {
  return (
    <>
      <div className="glyph-icon"><Glyph info={info} bearing={bearing} /></div>
      <div className="glyph-label">
        {name && <b>{name}</b>}
        {glyphText(info).map((line, i) => <div key={i}>{line}</div>)}
      </div>
    </>
  );
}
