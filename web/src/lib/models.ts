// The one place a model's name and grid size are written for people. Sizes are the ingest's own
// (ingest/slopewind/sources.py): HRDPS 2.5 km, RRFS 3 km (its 10 m file), RDPS 10 km, GDPS 15 km,
// and ECMWF IFS open data at 0.25° (about 25 km; the fetch is ecmwf/0p25 in sources.py).

/** Model key to the name shown to users, grid size included. */
export const MODEL_LABEL: Record<string, string> = {
  hrdps: "HRDPS (2.5km)", rrfs: "RRFS (3km)", rdps: "RDPS (10km)", gdps: "GDPS (15km)", ecmwf: "ECMWF (25km)",
};

/** The shown label for a model key; the fallback (or the key) for a model the map doesn't know. */
export function modelLabel(key: string, fallback?: string): string {
  return MODEL_LABEL[key] ?? fallback ?? key;
}

/** Ingest-written labels inside text ("RRFS 3 km", "ECMWF IFS 25 km") in the shown form ("RRFS (3km)"). */
export function showLabels(text: string): string {
  return text.replace(/\b(HRDPS|RRFS|RDPS|GDPS|ECMWF)(?: IFS)? (\d+(?:\.\d+)?) km\b/g, (_, name: string, km: string) => `${name} (${km}km)`);
}
