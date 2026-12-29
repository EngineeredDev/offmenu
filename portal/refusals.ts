// Refused requests per app, as counts: the `refused` object of the access-log summary:
// { "<app>": { "<YYYY-MM-DD>": <count> } }, the last 14 days, written by
// the collector. A count of Envoy's own 401 and 403 answers on the app's route. It holds no user, address or path,
// and neither does anything here. An older summary has no `refused` key: the page says so.
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const DAY = /^\d{4}-\d\d-\d\d$/;
const MAX_APPS = 2000;
const MAX_DAYS = 31;
const MAX_COUNT = 1_000_000_000;

/** The refusal counts of a summary, or why there are none. Maps, not objects: an app may be named `constructor`. */
export type RefusalsView =
  | { state: "local" }
  | { state: "unavailable"; error: string }
  | { state: "not-counted" }
  | { state: "malformed" }
  | { state: "ok"; byApp: Map<string, Map<string, number>>; since: string | null };

/** The counts in a raw summary (an object parsed from JSON), or why they cannot be used. Never throws. */
export function checkRefusals(summary: unknown): RefusalsView {
  const s = summary as { refused?: unknown; refusedSince?: unknown } | null;
  if (!s || typeof s !== "object" || !Object.hasOwn(s, "refused")) return { state: "not-counted" };
  const refused = s.refused as Record<string, unknown> | null;
  if (!refused || typeof refused !== "object" || Array.isArray(refused)) return { state: "malformed" };
  const apps = Object.entries(refused);
  if (apps.length > MAX_APPS) return { state: "malformed" };
  const byApp = new Map<string, Map<string, number>>();
  for (const [app, days] of apps) {
    if (!APP.test(app) || !days || typeof days !== "object" || Array.isArray(days)) return { state: "malformed" };
    const entries = Object.entries(days);
    if (entries.length > MAX_DAYS) return { state: "malformed" };
    const counts = new Map<string, number>();
    for (const [day, count] of entries) {
      if (!DAY.test(day) || Number.isNaN(Date.parse(day)) || !Number.isSafeInteger(count) || (count as number) < 0 || (count as number) > MAX_COUNT)
        return { state: "malformed" };
      counts.set(day, count as number);
    }
    byApp.set(app, counts);
  }
  const since =
    typeof s.refusedSince === "string" && /^\d{4}-\d\d-\d\dT/.test(s.refusedSince) && !Number.isNaN(Date.parse(s.refusedSince)) ? s.refusedSince : null;
  return { state: "ok", byApp, since };
}

/** Refused requests of `app` on the UTC day of `now`, and over that day and the six before it. */
export function refusedCounts(view: Extract<RefusalsView, { state: "ok" }>, app: string, now: number): { today: number; week: number } {
  const days = view.byApp.get(app);
  let today = 0;
  let week = 0;
  for (let back = 0; back < 7; back += 1) {
    const count = days?.get(new Date(now - back * 86_400_000).toISOString().slice(0, 10)) ?? 0;
    if (back === 0) today = count;
    week += count;
  }
  return { today, week };
}
