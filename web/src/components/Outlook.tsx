// The Outlook tab: spots as rows, the next 10 days as columns, each cell the verdict of that day's best daylight
// stretch, judged and worded as the spot view's day strip does it (lib/spotsummary) on the series the point view builds
// (hooks/useSpotSeries). The model files are only read while the tab is open, and rows appear as theirs arrive.

import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useSpotSeries, type SpotLoad } from "../hooks/useSpotSeries";
import { fmtDayTick } from "../lib/chart";
import { compass } from "../lib/data";
import { TZ, thisHour } from "../lib/format";
import { daylightLeft, isGood, outlookCells, outlookDays, rankOutlook, RANK_RULE } from "../lib/outlook";
import type { Choice } from "../lib/pipeline";
import type { Spot } from "../lib/spots";
import { gustsText, outlierText, uncountedText, windierText, peakBeyond } from "../lib/spotsummary";
import type { Manifest } from "../lib/types";
import { fmtSpeed, getUnit, unitLabel } from "../lib/units";
import { BLOWN_OUT_FROM, expertOnly, GREAT_GUST_UNDER, gustsBlownOut, SCALE, VERY_GUSTY_FROM, VERY_STRONG_GUST_UNDER, type DayVerdict } from "../lib/verdict";
import type { PinView } from "./PinsTab";
import { GustBadge, WindBadges } from "./SpotSummary";
import "./outlook.css";

interface Props {
  hidden: boolean;
  /** The tab is open and the panel showing: only then is anything read. */
  on: boolean;
  manifest: Manifest | null;
  choice: Choice;
  spots: Spot[];
  /** The pins' terrain, where the map already has it. */
  views: Map<string, PinView>;
  /** Open the spot at this time. */
  onOpen: (spot: Spot, at: number) => void;
}

const hourFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric" });

const Sun = () => (
  <svg className="ol-sun" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
    <circle cx="7" cy="7" r="3" />
    <path d="M7 .5v2.3M7 11.2v2.3M.5 7h2.3M11.2 7h2.3M2.4 2.4L4 4M10 10l1.6 1.6M2.4 11.6L4 10M10 4l1.6-1.6" />
  </svg>
);

/** What a cell looks like: a suiting direction fills it, good wind with no directions saved outlines it, and blown
 * out and Extreme wind are a warning from any direction. */
function kindOf(d: DayVerdict): string {
  if (d.great) return "great";
  if (d.word === "Blown out" || gustsBlownOut(d.gust, d.word)) return "blown";
  if (d.word === "Too light") return "calm";
  if (expertOnly(d.word)) return "expert";
  if (d.suits === "not") return "wrong";
  if (d.suits === "unknown") return isGood(d) ? "nodir" : "calm";
  return isGood(d) ? "good" : "light";
}

/** Whether a day is less certain: drawn dashed. */
const unsure = (d: DayVerdict): boolean => d.confidence !== "agree" || d.partial || d.gustsLost;

/** What the dashes alone don't say, short enough for a cell. Models that split get no words: most days they do. */
const doubts = (d: DayVerdict, oneModel: boolean): string[] => [
  ...(d.gustsLost ? ["gusts?"] : []),
  ...(d.models < 2 && !oneModel ? ["1 model"] : []),
  ...(d.partial ? ["part day"] : []),
];

function describe(d: DayVerdict, day: string): string {
  const word = d.word, peak = peakBeyond(d);
  const speed = fmtSpeed(d.lo) === fmtSpeed(d.hi) ? fmtSpeed(d.hi) : `${fmtSpeed(d.lo)} to ${fmtSpeed(d.hi)}`;
  return [
    `${day}: ${d.great
      ? `Great day (${word.toLowerCase()} wind, sunny)${d.gustsLost ? ", but gusts may be missing" : ""}`
      : `${word}${d.sky === "unknown" ? "" : `, ${d.sky}`}`}`,
    `${speed} ${unitLabel()} from ${compass(d.from)}${d.suits === "not" ? ", not a direction this spot works in" : ""}`,
    d.gust == null ? gustsText(d) ?? "gust unknown" : `gusts to ${fmtSpeed(d.gust)} ${unitLabel()}`,
    ...(peak ? [`Gusts to ${fmtSpeed(peak.gust)} ${unitLabel()} around ${hourFmt.format(peak.at)}`] : []),
    ...(d.uncountedPeak ? [uncountedText(d)!] : []),
    ...(d.gusty ? [d.gusty] : []),
    ...(d.windier ? [windierText(d)!] : []),
    ...(d.outlier != null ? [outlierText(d)!] : []),
    d.confidenceText,
    ...(d.partial ? ["forecast covers only part of the day"] : []),
    d.start != null ? `${hourFmt.format(d.start)} to ${hourFmt.format(d.end!)}` : `at ${hourFmt.format(d.at)}`,
  ].join(". ").replace(/\.\./g, "."); // an hour already ends in one ("3 p.m.")
}

const STEP: Record<string, [rows: number, cells: number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };

/**
 * Arrow keys move between the day cells: the grid is one tab stop, and these keys stay here (elsewhere they step the
 * map's time).
 */
function moveFocus(e: KeyboardEvent<HTMLTableSectionElement>): void {
  const step = STEP[e.key], td = (e.target as Element).closest("button.ol-cell")?.parentElement as HTMLTableCellElement | null | undefined;
  if (!step || !td || e.altKey || e.ctrlKey || e.metaKey) return;
  e.preventDefault();
  e.stopPropagation();
  const rows = e.currentTarget.rows;
  let r = (td.parentElement as HTMLTableRowElement).sectionRowIndex, c = td.cellIndex;
  for (;;) { // past days with no cell to the next one that has
    r += step[0];
    c += step[1];
    if (r < 0 || r >= rows.length || c < 1 || c >= td.parentElement!.children.length) return;
    const next = rows[r]!.cells[c]?.querySelector<HTMLButtonElement>("button.ol-cell");
    if (next) { next.focus(); return; }
  }
}

interface CellProps {
  d: DayVerdict | null;
  day: string;
  /** The column head already says only one model reaches this day. */
  oneModel: boolean;
  /** Today, with no daylight left. */
  over: boolean;
  /** This cell is the grid's tab stop. */
  stop?: boolean;
  onOpen: (at: number) => void;
  onFocus?: () => void;
}

export function Cell({ d, day, oneModel, over, stop = false, onOpen, onFocus }: CellProps) {
  if (!d) {
    return over ? <td className="ol-none" aria-label={`${day}: over, no daylight left`}>over</td>
      : <td className="ol-none" aria-label={`${day}: no forecast`}>–</td>;
  }
  const peak = peakBeyond(d), notes = doubts(d, oneModel), label = describe(d, day);
  return (
    <td>
      <button type="button" className={`ol-cell ${kindOf(d)}${unsure(d) ? " unsure" : ""}${d.models < 2 ? " single" : ""}`} title={label} aria-label={label}
        tabIndex={stop ? 0 : -1} onFocus={onFocus} onClick={() => onOpen(d.at)}>
        <span className="ol-word">{d.great ? <><Sun />Great</> : d.word}</span>
        {d.great && <span className="ol-sub">{d.word}</span>}
        <GustBadge v={d} /><WindBadges v={d} />
        <b>{fmtSpeed(d.lo) === fmtSpeed(d.hi) ? fmtSpeed(d.hi) : `${fmtSpeed(d.lo)}–${fmtSpeed(d.hi)}`}</b>
        <span className="ol-sub">
          {d.gust != null && <span>g{fmtSpeed(d.gust)}</span>}
          <span>{d.suits === "not" && "✕"}{compass(d.from)}</span>
        </span>
        {peak && <span className="ol-sub">peak {fmtSpeed(peak.gust)}</span>}
        {d.uncountedPeak && <span className="ol-sub">{uncountedText(d)}</span>}
        {notes.length > 0 && <span className="ol-note">{notes.map((n) => <span key={n}>{n}</span>)}</span>}
      </button>
    </td>
  );
}

export function Outlook({ hidden, on, manifest, choice, spots, views, onOpen }: Props) {
  const [prov, setProv] = useState(false);
  // the cell that had the focus last ("spot id|day"): the grid's one tab stop
  const [focused, setFocused] = useState("");
  const provisional = useMemo(() => spots.filter((p) => !p.pin).length, [spots]);
  const listed = useMemo(() => (prov ? spots : spots.filter((p) => p.pin)), [spots, prov]);
  const { states, retry } = useSpotSeries(manifest, listed, (id) => views.get(id)?.terrain, choice, on, { cloud: true });

  const hour = thisHour();
  const days = useMemo(() => outlookDays(hour), [hour]);
  // a spot's verdicts are worked out again only when its series, its directions, the hour or the unit change
  const cache = useRef(new WeakMap<SpotLoad, { key: string; days: (DayVerdict | null)[] }>());
  const verdicts = (spot: Spot, load: SpotLoad): (DayVerdict | null)[] => {
    const key = [hour, getUnit(), spot.acceptable.join(), spot.preferred.join()].join("|");
    let hit = cache.current.get(load);
    if (hit?.key !== key) {
      hit = { key, days: outlookCells(load.series, spot, days, hour) };
      cache.current.set(load, hit);
    }
    return hit.days;
  };

  if (!on) return <div id="outlook" role="tabpanel" aria-labelledby="tabOutlook" hidden={hidden} />;

  const rows = listed.map((spot) => {
    const state = states.get(spot.id);
    const load = state && state !== "error" ? state : null;
    return { spot, state, load, days: load?.terrain ? verdicts(spot, load) : [] };
  });
  const arrived = rows.filter((r) => r.state !== undefined);
  const waiting = rows.length - arrived.length;
  const ordered = [...rankOutlook(arrived), ...rows.filter((r) => r.state === undefined)];
  const names = days.map((d, i) => (i === 0 ? "Today" : fmtDayTick(d.t0)));
  const cellIds = ordered.flatMap((r) => r.days.flatMap((d, i) => (d ? [`${r.spot.id}|${i}`] : [])));
  const tabStop = cellIds.includes(focused) ? focused : cellIds[0];
  // said once in the head where it holds for every spot shown (the longest-range days), else in the cell
  const oneModel = days.map((_, i) => {
    const column = rows.flatMap((r) => r.days[i] ?? []);
    return column.length > 0 && column.every((d) => d.models < 2);
  });

  return (
    <div id="outlook" role="tabpanel" aria-labelledby="tabOutlook" hidden={hidden}>
      <div className="ol-head">
        <p className="ol-legend">
          <span><i className="ol-key great"><Sun /></i>Great day: Good light to Strong, sunny</span>
          <span><i className="ol-key good" />Good light to Very strong</span>
          <span><i className="ol-key expert" />Extreme: experts only</span>
          <span><i className="ol-key nodir" />good wind, no directions saved</span>
          <span><i className="ol-key unsure" />dashed: less certain</span>
          <span>✕ wrong direction</span>
          <span>g = gust, {unitLabel()}</span>
          <span>peak: gusts of {fmtSpeed(GREAT_GUST_UNDER)} or more at another hour; wind to: the same for the wind; up to: the windiest model</span>
        </p>
        <p className="hint">By wind, {unitLabel()}: {SCALE.slice(1).map(([from, w]) => `${w} ${fmtSpeed(from)}`).join(", ")}. Gusty: gusts from {fmtSpeed(GREAT_GUST_UNDER)}, very gusty from {fmtSpeed(VERY_GUSTY_FROM)}, well above the wind, or any from {fmtSpeed(BLOWN_OUT_FROM)}. Red: blown out, or gusts from {fmtSpeed(BLOWN_OUT_FROM)} ({fmtSpeed(VERY_STRONG_GUST_UNDER)} when Very strong).</p>
        <p className="hint">Each day's best daylight stretch. {RANK_RULE} Tap a day to open it.</p>
        {provisional > 0 && <label className="row check"><input type="checkbox" checked={prov} onChange={(e) => setProv(e.target.checked)} /> Include {provisional} provisional sites</label>}
        <p className="hint" role="status">{!manifest ? "Waiting for the forecast…" : waiting > 0 ? `Loading ${waiting} of ${rows.length} spots…` : rows.length === 0 ? "No pinned spots yet." : ""}</p>
      </div>
      {rows.length > 0 && (
        <table className="ol-table">
          <thead>
            <tr>
              <th scope="col" className="ol-name">Spot</th>
              {days.map((d, i) => <th key={d.t0} scope="col">{names[i]}{oneModel[i] && <small>1 model</small>}</th>)}
            </tr>
          </thead>
          <tbody onKeyDown={moveFocus}>
            {ordered.map(({ spot, state, load, days: cells }) => (
              <tr key={spot.id} data-id={spot.id}>
                <th scope="row" className="ol-name">
                  <span title={spot.name}>{spot.name}</span>
                  {!spot.pin && <small>provisional</small>}
                  {load?.failed && (
                    <small className="ol-warn" title="Part of the forecast didn't load; judged without it">
                      data missing <button type="button" className="text" aria-label={`Retry ${spot.name}`} onClick={() => retry(spot.id)}>Retry</button>
                    </small>
                  )}
                </th>
                {state === undefined ? <td colSpan={days.length} className="ol-msg">Loading…</td>
                  : state === "error" ? <td colSpan={days.length} className="ol-msg">Couldn't load. <button type="button" className="text" onClick={() => retry(spot.id)}>Retry</button></td>
                    : !load!.terrain ? <td colSpan={days.length} className="ol-msg">Outside the area</td>
                      : cells.map((d, i) => <Cell key={days[i]!.t0} d={d} day={names[i]!} oneModel={oneModel[i]!}
                        over={i === 0 && !daylightLeft(hour, days[0]!.t1, spot.lat, spot.lng)} onOpen={(at) => onOpen(spot, at)}
                        stop={tabStop === `${spot.id}|${i}`} onFocus={() => setFocused(`${spot.id}|${i}`)} />)}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
