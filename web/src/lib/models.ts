// The one place a model's name and grid size are written for people. Sizes are the ingest's own
// (ingest/slopewind/sources.py): HRDPS 2.5 km, RRFS 3 km (its 10 m file), RDPS 10 km, GDPS 15 km,
// and at 0.25° (about 25 km) ECMWF's IFS and AIFS (its AI model) open data and NOAA's GFS.

interface ModelInfo {
  /** The name shown to users, grid size included. */
  label: string;
  /** Counts towards a day's verdict only when too few of the others reach that day (lib/spread notCounted). */
  standIn?: boolean;
  /** Its gusts are shown but never counted (lib/spread counting): they made the day's word worse against stations. */
  gustsShownOnly?: boolean;
}

export const MODELS: Record<string, ModelInfo> = {
  hrdps: { label: "HRDPS (2.5km)" }, rrfs: { label: "RRFS (3km)" }, rdps: { label: "RDPS (10km)" },
  gdps: { label: "GDPS (15km)" }, ecmwf: { label: "ECMWF (25km)" },
  aifs: { label: "AIFS (25km)", standIn: true }, gfs: { label: "GFS (25km)", standIn: true, gustsShownOnly: true },
};

/** Model key to the name shown to users, grid size included. */
export const MODEL_LABEL: Record<string, string> = Object.fromEntries(Object.entries(MODELS).map(([k, m]) => [k, m.label]));

/** The shown label for a model key; the fallback (or the key) for a model the map doesn't know. */
export function modelLabel(key: string, fallback?: string): string {
  return MODEL_LABEL[key] ?? fallback ?? key;
}

/** Ingest-written labels inside text ("RRFS 3 km", "ECMWF IFS 25 km") in the shown form ("RRFS (3km)"). */
export function showLabels(text: string): string {
  return text.replace(/\b(HRDPS|RRFS|RDPS|GDPS|ECMWF|AIFS|GFS)(?: IFS)? (\d+(?:\.\d+)?) km\b/g, (_, name: string, km: string) => `${name} (${km}km)`);
}
