// /skill/snow: how each model's snowfall compares with BC's automated snow pillows.

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { REGION_LABEL, REGION_ORDER, defaultKey, loadSnow, num, pct, stationRows, winterLabel, type SnowFile } from "../lib/snowscore";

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
  const models = Object.keys(file.models);
  const [key, setKey] = useState(() => defaultKey(file));
  const [model, setModel] = useState(models[0]);
  const [by, setBy] = useState<Col>("name");
  const [dir, setDir] = useState(1);
  const rows = stationRows(file, key, model, by, dir);
  const th = (c: Col, label: string, title?: string) => (
    <th title={title} onClick={() => { if (c === by) setDir(-dir); else { setBy(c); setDir(1); } }} style={{ cursor: "pointer" }}>{label}{c === by ? (dir > 0 ? " ▲" : " ▼") : ""}</th>
  );
  const r = file.rules;
  const blocks = models.filter((m) => file.models[m].scores[key]);
  const cf = file.cold_filter[models[0]];
  const pend = file.backfill_pending;
  return (
    <>
      {pend ? <section><p><b>Still filling in.</b> The forecasts for {pend.start} to {pend.end} are still being downloaded (a few days of the free quota); numbers below cover what is stored so far.</p></section> : null}
      <section>
        <h2>What this is</h2>
        <p>Every day at 16:00 UTC (08:00 PST, 09:00 PDT) BC's snow pillows report how much water is sitting in the snowpack (SWE, in mm of water; roughly 1 mm of water is 1 cm of fresh snow at typical new-snow density). When the pillow's reading goes up from one day to the next, that is snow that fell. For the same sites and days we take each model's forecast precipitation, keep the part that fell as snow (decided from the wet-bulb temperature), add up the 24 hours to the same time, and compare.</p>
        <p className="muted small">Days counted: the model says the day was colder than {r.cold_c} °C on average, the pillow has a reading on both days, the reading did not jump by {r.max_jump_mm} mm or more, and the model has at least {r.min_hours} complete hours. The cold-day filter drops {cf ? pct(cf.dropped_days) : "about a quarter"} of station-days and {cf?.dropped_event_days != null ? pct(cf.dropped_event_days) : "some"} of the days with {r.event_mm} mm or more (rain and melt days are mostly sensor noise), so this scores snow days, not all days. Models are compared on the {file.common_days.toLocaleString()} station-days all of them have. Data {file.window.first} to {file.window.last}; updated {file.generated}.</p>
      </section>

      <section>
        <h2>How much of each winter is covered</h2>
        <div className="scroll">
          <table className="board">
            <thead><tr><th>Winter</th>{models.map((m) => <th key={m}>{file.models[m].label}: days stored</th>)}<th>Months</th></tr></thead>
            <tbody>
              {file.winters.map((w) => (
                <tr key={w.id}>
                  <td>{winterLabel(file, w.id)}</td>
                  {models.map((m) => <td key={m}>{w.days_present[m] ?? 0} of {w.expected_days}</td>)}
                  <td>{w.months.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted small">A winter is October to April; "days stored" are days with at least half the pillows. A winter marked "to date" is still under way, so its totals are for part of the season.</p>
        <div className="row">
          <label>Show <select value={key} onChange={(e) => setKey(e.target.value)}>
            {file.winters.map((w) => <option key={w.id} value={w.id}>{winterLabel(file, w.id)}</option>)}
            {file.winters.length > 1 ? <option value="all">{winterLabel(file, "all")}</option> : null}
          </select></label>
          <span className="muted small">The tables below are for this selection.</span>
        </div>
      </section>

      <section>
        <h2>Daily snowfall, by region and model</h2>
        <p className="muted small">Mm of water per station-day. <b>Bias</b> is model minus the pillow's net change (negative: the model gives too little); <b>MAE</b> and the event scores use the pillow's gain clipped at zero, since a pillow cannot snow negative water (clipping alone would make every model look drier than it is, because sensor noise only ever counts upward). Event = a day with at least {r.event_mm} mm on the pillow: <b>hit</b> is the share of events the model also called, <b>false alarm</b> the share of its calls that weren't events, <b>CSI</b> combines both (1 is perfect).</p>
        <div className="scroll">
          <table className="board">
            <thead><tr><th>Region</th><th>Model</th><th>Pillows</th><th>Days</th><th>Bias</th><th>MAE</th><th>r</th><th>Hit</th><th>False alarm</th><th>CSI</th></tr></thead>
            <tbody>
              {REGION_ORDER.flatMap((reg) => blocks.filter((m) => file.models[m].scores[key].regions[reg]).map((m, i) => {
                const x = file.models[m].scores[key].regions[reg];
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
        <h2>Storm totals and the whole season</h2>
        <p className="muted small"><b>Three days</b>: consecutive three-day totals, taken wherever the pillow <i>or</i> the model reached {r.storm_mm} mm (choosing on the pillow alone would build in a dry bias); net pillow change. <b>Season ratio</b>: for each pillow, everything the model gave over the scored days divided by the pillow's net change (up minus down, not clipped); the median and the middle half of pillows, only pillows with {r.ratio_min_days}+ scored days and {r.ratio_min_mm}+ mm. 1.0 means the model got the total right; below 1, too little.</p>
        <div className="scroll">
          <table className="board">
            <thead><tr><th>Model</th><th>3-day totals</th><th>Pillow storms</th><th>Model storms</th><th>MAE</th><th>Bias</th><th>Pillow storms within 30%</th><th>Season ratio</th></tr></thead>
            <tbody>
              {blocks.map((m) => {
                const b = file.models[m].scores[key], t = b.three_day, s = b.season_ratio;
                return (
                  <tr key={m}>
                    <td>{file.models[m].label}</td><td>{t.n}</td><td>{t.pillow_storms ?? "–"}</td><td>{t.model_storms ?? "–"}</td><td>{num(t.mae)}</td><td>{num(t.bias, true)}</td><td>{pct(t.within_30pct)}</td>
                    <td>{s.median != null ? <>{s.median.toFixed(2)} <span className="muted">({s.q1?.toFixed(2)}–{s.q3?.toFixed(2)}, {s.n} pillows)</span></> : "–"}</td>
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
          <label>Model <select value={model} onChange={(e) => setModel(e.target.value)}>{models.map((m) => <option key={m} value={m}>{file.models[m].label}</option>)}</select></label>
          <span className="muted small">{winterLabel(file, key)}. Click a heading to sort. Ratio = model total / pillow net total over the scored days (blank under {r.ratio_min_days} days or {r.ratio_min_mm} mm).</span>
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
