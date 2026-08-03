/**
 * Cron-expression arithmetic for the catch-up scheduler.
 *
 * node-cron fires from an in-process timer, so a tick that comes due while the
 * machine is asleep — or while the server is simply down — is never fired and
 * never made up. Noticing that needs a question node-cron can't answer: "would
 * this schedule have fired at any point between these two instants?" There's no
 * next-fire API in node-cron v3, so we evaluate the expression ourselves.
 *
 * Only the parts of cron that a schedule config realistically uses are
 * supported: `*`, `a`, `a-b`, `a,b`, `*\/n`, `a-b/n`, and the three-letter month
 * and weekday names. Anything else fails to parse, and the caller falls back to
 * not catching up (the staleness alert in cron.ts is the backstop that still
 * reports the gap).
 *
 * All matching is in local time, which is what node-cron uses by default.
 */

/** Longest window a single scan will cover, so a months-off machine can't spin. */
export const MAX_SCAN_MS = 7 * 24 * 60 * 60_000;

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DAY_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

/** One cron expression, pre-expanded into the set of values each field allows. */
export interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  /** Whether the day-of-month field is narrower than `*` (see {@link matchesAt}). */
  domRestricted: boolean;
  /** Whether the day-of-week field is narrower than `*`. */
  dowRestricted: boolean;
}

/**
 * Expand one cron field into the values it matches, or null if it doesn't
 * parse. `names` maps the three-letter aliases (JAN…, SUN…) this field accepts.
 */
function parseField(
  spec: string,
  min: number,
  max: number,
  names?: Record<string, number>,
): Set<number> | null {
  const out = new Set<number>();
  const num = (tok: string): number | null => {
    const named = names?.[tok.toLowerCase()];
    if (named !== undefined) return named;
    if (!/^\d+$/.test(tok)) return null;
    return Number(tok);
  };

  for (const part of spec.split(",")) {
    if (part === "") return null;
    const [rangePart, stepPart, ...rest] = part.split("/");
    if (rest.length > 0) return null;

    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null;
      step = Number(stepPart);
      if (step < 1) return null;
    }

    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else if (rangePart.includes("-")) {
      const [a, b, ...extra] = rangePart.split("-");
      if (extra.length > 0) return null;
      const from = num(a);
      const to = num(b);
      if (from === null || to === null || from > to) return null;
      lo = from;
      hi = to;
    } else {
      const only = num(rangePart);
      if (only === null) return null;
      // A bare value with a step means "from here to the end of the range",
      // which is how `*/n` and `5/n` are conventionally read.
      lo = only;
      hi = stepPart === undefined ? only : max;
    }

    if (lo < min || hi > max) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out.size > 0 ? out : null;
}

/**
 * Parse a 5-field cron expression (or a 6-field one, whose leading seconds
 * field is dropped — we only ever ask about whole minutes). Returns null if it
 * isn't a shape we understand, which callers treat as "can't catch up".
 */
export function parseCron(expr: string): CronFields | null {
  const parts = expr.trim().split(/\s+/);
  // node-cron accepts an optional leading seconds field. Whether a schedule
  // fires "at some point in this window" doesn't change with sub-minute
  // precision, so we scan minutes and ignore it.
  const fields = parts.length === 6 ? parts.slice(1) : parts;
  if (fields.length !== 5) return null;

  const [minuteSpec, hourSpec, domSpec, monthSpec, dowSpec] = fields;
  const minute = parseField(minuteSpec, 0, 59);
  const hour = parseField(hourSpec, 0, 23);
  const dom = parseField(domSpec, 1, 31);
  const month = parseField(monthSpec, 1, 12, MONTH_NAMES);
  // 0 and 7 both mean Sunday; normalize 7 away so getDay() comparisons work.
  const dowRaw = parseField(dowSpec, 0, 7, DAY_NAMES);
  if (!minute || !hour || !dom || !month || !dowRaw) return null;
  const dow = new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)));

  return {
    minute,
    hour,
    dom,
    month,
    dow,
    domRestricted: domSpec !== "*",
    dowRestricted: dowSpec !== "*",
  };
}

/** Whether `fields` fires at the local minute containing `date`. */
export function matchesAt(fields: CronFields, date: Date): boolean {
  if (!fields.minute.has(date.getMinutes())) return false;
  if (!fields.hour.has(date.getHours())) return false;
  if (!fields.month.has(date.getMonth() + 1)) return false;

  const domOk = fields.dom.has(date.getDate());
  const dowOk = fields.dow.has(date.getDay());
  // Traditional cron quirk: when BOTH day fields are restricted they combine
  // with OR, not AND ("on the 1st, or on any Monday"). Erring towards matching
  // is also the safe direction here — the cost of a false positive is one extra
  // catch-up scrape, while a false negative is the stale calendar we're fixing.
  if (fields.domRestricted && fields.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

/**
 * Whether the schedule would have fired at any point in (`fromMs`, `toMs`] —
 * exclusive at the start so the fire that *produced* a run isn't counted as one
 * that run missed.
 *
 * Scans minute by minute, which is coarse but exact at the granularity cron
 * fires and cheap at any window we care about: the scan is clamped to the last
 * `maxScanMs`, capping it at ~10k iterations however long the machine was off.
 */
export function firesBetween(
  fields: CronFields,
  fromMs: number,
  toMs: number,
  maxScanMs: number = MAX_SCAN_MS,
): boolean {
  const from = Math.max(fromMs, toMs - maxScanMs);
  if (toMs <= from) return false;
  // First minute boundary strictly after `from`.
  const start = Math.floor(from / 60_000) * 60_000 + 60_000;
  for (let t = start; t <= toMs; t += 60_000) {
    if (matchesAt(fields, new Date(t))) return true;
  }
  return false;
}
