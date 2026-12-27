// /skill/snow: how each model's snowfall compares with BC's automated snow pillows.

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { REGION_LABEL, REGION_ORDER, defaultKey, hasScores, isEmpty, loadSnow, num, pct, ratioText, stallText, stationRows, winterLabel, type SnowFile } from "../lib/snowscore";

type Col = "name" | "elev" | "days" | "mae" | "bias" | "ratio";

export function SnowApp() {
  const q = useQuery({ queryKey: ["snow"], queryFn: loadSnow, staleTime: 10 * 60e3 });
  return (
    <div className="skill">
      <header>
        <div>
          <h1>Snowfall vs snow pillows</h1>
          <p className="muted">How much snow each weather model said fell, against what BC's automated snow pillows measured. Not an avalanche forecast.</p>
        </div>
        <span><a href="/skill" className="back">Wind skill</a> · <a href="/" className="back">← Map</a></span>
      </header>
      {q.isLoading ? <section><p className="muted">Loading…</p></section>
        : q.isError ? <section><p>Couldn't load the snow scores ({String(q.error)}).</p></section>
        : !q.data ? <section><h2>No scores yet</h2><p className="muted">The snow scoreboard is written once a day by the ingest (verify/snow.json) and hasn't been yet. Check back tomorrow.</p><Limits file={null} /></section>
        : <Board file={q.data} />}
    </div>
  );
}

function Board({ file }: { file: SnowFile }) {
  if (isEmpty(file)) return <Empty file={file} />;
  return <Scores file={file} />;
}

function Stall({ file, scores = true }: { file: SnowFile; scores?: boolean }) {
  const t = stallText(file);
  return t ? <section><p><b>{t}.</b> The feed is not keeping up{scores ? "; numbers below are as of the last data" : ""}.</p></section> : null;
}

/** The file exists but no forecast is stored yet (a first run, or every fetch failing): say so instead of empty tables. */
function Empty({ file }: { file: SnowFile }) {
  const pend = file.backfill_pending;
  return (
    <>
      <Stall file={file} scores={false} />
      <section>
        <h2>No forecasts stored yet</h2>
        <p className="muted">The snow scoreboard has no model forecasts to compare with the pillows yet, so there is nothing to score. They are downloaded in the background, a few days of the free quota at a time{pend ? ` (the forecasts for ${pend.start} to ${pend.end} are queued)` : ""}. Check back in a day or two.</p>
        {file.generated ? <p className="muted small">Last checked {file.generated}.</p> : null}
      </section>
      <Limits file={file} />
    </>
  );
}

function Scores({ file }: { file: SnowFile }) {
  const models = Object.keys(file.models);
  const [key, setKey] = useState(() => defaultKey(file));
  const [model, setModel] = useState(() => models[0]);
  const [by, setBy] = useState<Col>("name");
  const [dir, setDir] = useState(1);
  const blocks = models.filter((m) => file.models[m].scores[key]);
  const pm = blocks.includes(model) ? model : blocks[0];
  const rows = pm ? stationRows(file, key, pm, by, dir) : [];
  const th = (c: Col, label: string, title?: string) => (
    <th title={title} onClick={() => { if (c === by) setDir(-dir); else { setBy(c); setDir(1); } }} style={{ cursor: "pointer" }}>{label}{c === by ? (dir > 0 ? " ▲" : " ▼") : ""}</th>
  );
  const r = file.rules;
  const w = file.winters.find((x) => x.id === key);
  const cf = w?.cold_filter;
  const pend = file.backfill_pending;
  const minRatio = r.ratio_min_pillows ?? 10;
  const exp = file.freshness?.expected_to;
  return (
    <>
      <Stall file={file} />
      {pend ? <section><p><b>Still filling in.</b> The forecasts for {pend.start} to {pend.end} are still being downloaded (a few days of the free quota); numbers below cover what is stored so far.</p></section> : null}
      <section>
        <h2>What this is</h2>
        <p>Every day at 16:00 UTC (08:00 PST, 09:00 PDT) BC's snow pillows report how much water is sitting in the snowpack (SWE, in mm of water; roughly 1 mm of water is 1 cm of fresh snow at typical new-snow density). When the pillow's reading goes up from one day to the next, that is snow that fell. For the same sites and days we take each model's forecast precipitation, keep the part that fell as snow (decided from the wet-bulb temperature), add up the 24 hours to the same time, and compare. Only October to April is scored.</p>
        <p className="muted small">Days counted: <b>every model compared</b> puts the day's mean temperature below {r.cold_c} °C, the pillow has a reading on both days, the reading did not jump by {r.max_jump_mm} mm or more, and each model has at least {r.min_hours} complete hours. Rain and melt days are mostly sensor noise, so this scores snow days, not all days{cf ? <>: for {key} the cold-day rule drops {pct(cf.dropped_days)} of station-days and {cf.dropped_event_days != null ? pct(cf.dropped_event_days) : "some"} of the days with {r.event_mm} mm or more</> : null}. Forecasts stored {file.window.first} to {file.window.last}; updated {file.generated}.</p>
      </section>

      <section>
        <h2>How much of each winter is covered</h2>
        <div className="scroll">
          <table className="board">
            <thead><tr><th>Winter</th>{models.map((m) => <th key={m}>{file.models[m].label}: days stored</th>)}<th>Months</th><th>Compared</th></tr></thead>
            <tbody>
              {file.winters.map((x) => (
                <tr key={x.id}>
                  <td>{winterLabel(file, x.id)}</td>
                  {models.map((m) => <td key={m}>{x.days_present[m] ?? 0} of {x.expected_days}</td>)}
                  <td>{x.months.join(", ")}</td>
                  <td>{x.eligible.map((m) => file.models[m]?.label ?? m).join(", ") || "none"}{x.excluded.length ? <span className="muted small"> · left out for too few days or pillows: {x.excluded.map((e) => `${e.label} (${e.days_present} days${e.pillows != null && x.pillows ? `, ${e.pillows} of ${x.pillows} pillows` : ""})`).join(", ")}</span> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted small">A winter is October to April; "days stored" are days with forecasts at at least {pct(r.pillow_share ?? 0.8)} of all that winter's pillows. "Expected so far" runs to {exp ?? "two days ago"} (today less the provider's {r.lag_days ?? 2}-day lag), not to the last day stored. A model is compared in a winter only with at least {pct(r.eligible_share)} of the days expected so far, at {pct(r.pillow_share ?? 0.8)} of the winter's pillows; otherwise it is listed as left out. "To date" means the winter is still under way; "partial" means a compared model is under {pct(r.partial_share)} of the days or a model was left out. A day the provider could not supply after {r.max_attempts} tries on different days counts as missing{file.winters.some((x) => x.given_up) ? ` (${file.winters.reduce((n, x) => n + x.given_up, 0)} model-pillow-days so far)` : ""}, never as stored.</p>
        <div className="row">
          <label>Show <select value={key} onChange={(e) => setKey(e.target.value)}>
            {file.winters.map((x) => <option key={x.id} value={x.id}>{winterLabel(file, x.id)}</option>)}
          </select></label>
          <span className="muted small">The tables below are for this winter.{w && w.scored_days ? ` ${w.scored_days.toLocaleString()} station-days are scored.` : ""}</span>
        </div>
        {w && !hasScores(w) ? <p><b>No scores for {key}.</b> {w.reason ?? "Nothing to score yet."}</p> : null}
      </section>

      <section>
        <h2>Daily snowfall, by region and model</h2>
        <p className="muted small">Mm of water per station-day. <b>Bias</b> is model minus the pillow's net change (negative: the model gives too little); <b>MAE</b> and the event scores use the pillow's gain clipped at zero, since a pillow cannot snow negative water (clipping alone would make every model look drier than it is, because sensor noise only ever counts upward). Hit, false alarm and CSI need at least {r.min_events ?? 10} events (or forecasts) and show a dash below that. Event = a day with at least {r.event_mm} mm on the pillow: <b>hit</b> is the share of events the model also called, <b>false alarm</b> the share of its calls that weren't events, <b>CSI</b> combines both (1 is perfect).</p>
        <div className="scroll">
          <table className="board">
            <thead><tr><th>Region</th><th>Model</th><th>Pillows</th><th>Days</th><th>Bias</th><th>MAE</th><th>r</th><th>Hit</th><th>False alarm</th><th>CSI</th></tr></thead>
            <tbody>
              {REGION_ORDER.flatMap((reg) => blocks.filter((m) => file.models[m].scores[key].regions[reg]).map((m, i) => {
                const x = file.models[m].scores[key].regions[reg];
                if (x.thin) return (
                  <tr key={reg + m} style={reg === "all" ? { fontWeight: 600 } : undefined}>
                    <td>{i === 0 ? REGION_LABEL[reg] ?? reg : ""}</td><td>{file.models[m].label}</td><td>{x.stations}</td><td>{x.days.toLocaleString()}</td>
                    <td colSpan={6} className="muted small">too few pillows or days to score (needs {r.region_min_pillows ?? 5} pillows and {r.region_min_days ?? 100} station-days)</td>
                  </tr>
                );
                return (
                  <tr key={reg + m} style={reg === "all" ? { fontWeight: 600 } : undefined}>
                    <td>{i === 0 ? REGION_LABEL[reg] ?? reg : ""}</td><td>{file.models[m].label}</td><td>{x.stations}</td><td>{x.days.toLocaleString()}</td>
                    <td>{num(x.bias, true)}</td><td>{num(x.mae)}</td><td>{x.r == null ? "–" : x.r.toFixed(2)}</td><td>{pct(x.hit)}</td><td>{pct(x.false_alarm)}</td><td>{x.csi == null ? "–" : x.csi.toFixed(2)}</td>
                  </tr>
                );
              }))}
            </tbody>
          </table>
        </div>
        <p className="muted small">Regions follow the first characters of the pillow's ID (the River Forecast Centre's basins) and are approximate.</p>
      </section>

      <section>
        <h2>Storm totals and cold-day snowfall</h2>
        <p className="muted small"><b>Three days</b>: consecutive three-day totals, taken wherever the pillow <i>or</i> the model reached {r.storm_mm} mm (choosing on the pillow alone would build in a dry bias); net pillow change. <b>Cold-day snowfall, model / pillow</b>: for each pillow, everything the model gave over the scored days divided by the pillow's net change (up minus down, not clipped); the median and the middle half of pillows, only pillows with {r.ratio_min_days}+ scored days and {r.ratio_min_mm}+ mm, and only when at least {minRatio} pillows qualify (fewer: &ldquo;too few pillows yet&rdquo;). 1.0 means the model got the total right; below 1, too little. It covers cold days only, not the whole season{w?.to_date || w?.partial ? ", and this winter is incomplete" : ""}. Near-freezing days where the models disagree are left out of the compared set, which lowers the ratio slightly: the last column is the same ratio on each model's own cold days.</p>
        <div className="scroll">
          <table className="board">
            <thead><tr><th>Model</th><th>3-day totals</th><th>Pillow storms</th><th>Model storms</th><th>MAE</th><th>Bias</th><th>Pillow storms within 30%</th><th>Cold-day snowfall, model / pillow</th><th>Same, on its own cold days</th></tr></thead>
            <tbody>
              {blocks.map((m) => {
                const b = file.models[m].scores[key], t = b.three_day, s = b.season_ratio, o = b.own.season_ratio;
                const cell = (x: typeof s) => ratioText(x, minRatio);
                return (
                  <tr key={m}>
                    <td>{file.models[m].label}</td><td>{t.n}</td>{t.thin ? <td colSpan={5} className="muted small">too few storms yet</td> : <><td>{t.pillow_storms ?? "–"}</td><td>{t.model_storms ?? "–"}</td><td>{num(t.mae)}</td><td>{num(t.bias, true)}</td><td>{pct(t.within_30pct)}</td></>}
                    <td>{cell(s)}</td><td>{cell(o)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>Each pillow</h2>
        <div className="row">
          <label>Model <select value={pm} onChange={(e) => setModel(e.target.value)}>{blocks.map((m) => <option key={m} value={m}>{file.models[m].label}</option>)}</select></label>
          <span className="muted small">{winterLabel(file, key)}. Click a heading to sort. Ratio = model total / pillow net total over the scored days (blank under {r.ratio_min_days} days or {r.ratio_min_mm} mm). Bias and MAE need {r.station_min_days ?? 10}+ scored days and show a dash under that.</span>
        </div>
        <div className="scroll">
          <table className="stations">
            <thead><tr>{th("name", "Pillow")}<th>Region</th>{th("elev", "Elev")}{th("days", "Days")}{th("bias", "Bias")}{th("mae", "MAE")}<th>Model mm</th><th>Pillow mm</th>{th("ratio", "Ratio")}</tr></thead>
            <tbody>
              {rows.map(({ s, m }) => (
                <tr key={s.id}>
                  <td><b>{s.name}</b> <span className="muted small">{s.id}</span></td><td>{REGION_LABEL[s.region] ?? s.region}</td>
                  <td>{s.elev == null ? "–" : `${Math.round(s.elev)} m`}</td><td>{m.days}</td><td>{num(m.bias, true)}</td><td>{num(m.mae)}</td>
                  <td>{m.model_mm}</td><td>{m.pillow_mm}</td><td>{m.ratio == null ? "–" : m.ratio.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <Limits file={file} />
    </>
  );
}

function Limits({ file }: { file: SnowFile | null }) {
  const n = file?.winters.length ?? 0;
  const done = file?.winters.filter((w) => !w.to_date).length ?? 0;
  const span = n === 0 ? "No complete winter yet." : `${n} winter${n === 1 ? "" : "s"} stored${n > done ? `, ${n - done} still under way` : ""}; each is scored separately.`;
  return (
    <section>
      <h2>Limits</h2>
      <ul>
        <li><b>Few winters.</b> {span} One season is one draw of the weather; a few big storms decide a lot of the totals.</li>
        <li><b>Pillows are noisy.</b> Wind, bridging, a few mm of drift in the sensor, and rain on snow all move the reading. Single days are only roughly right; that is why totals and the middle half of pillows are shown.</li>
        <li><b>Short-lead history, not a forecast.</b> The model side is Open-Meteo's archive of each model run's first hours, stitched together. Those are close to the model's own analysis, so they flatter the models against a real 1 to 3 day forecast.</li>
        <li><b>Sheltered clearings.</b> Pillows sit where wind does little, so this says nothing about wind loading, drifting or what is on a lee slope or a ridge. Not an avalanche forecast.</li>
        <li>Models are scored at the pillow's own elevation; their snow share is estimated from temperature and humidity, so a marginal day can fail on that step rather than on the precipitation.</li>
      </ul>
      <p className="muted small">Pillow data: BC Ministry of Water, Land and Resource Stewardship automated snow weather stations. Contains information licensed under the <a href="https://www2.gov.bc.ca/gov/content/data/policy-standards/data-policies/open-data/open-government-licence-bc">Open Government Licence – British Columbia</a>. Model data: <a href="https://open-meteo.com/">Open-Meteo</a> (CC BY 4.0) historical forecast API: HRDPS, RDPS, GDPS (Environment and Climate Change Canada) and ECMWF IFS.</p>
    </section>
  );
}
