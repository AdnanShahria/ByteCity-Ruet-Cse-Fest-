/**
 * Deterministic canonical JSON serialization for payload equality checks.
 * Sorts object keys lexicographically (code-point order) and preserves array order.
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalStringify(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parts: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalStringify(v)}`);
  }
  return "{" + parts.join(",") + "}";
}

/**
 * Computes lowercase hex SHA-256 hash using Web Crypto.
 */
export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const arr = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export interface ParsedDhakaTimestamp {
  epochSec: number;
  hour: number;
  hourKey: string;
  dateStr: string;
}

const DHAKA_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Parses a strict Dhaka timestamp: YYYY-MM-DDTHH:MM:SS+06:00.
 * Returns null if format or calendar date/time is invalid.
 */
export function parseDhakaTimestamp(ts: string): ParsedDhakaTimestamp | null {
  const m = DHAKA_TS_RE.exec(ts);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);

  if (!isValidCalendarDate(year, month, day)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }

  // Convert Dhaka (+06:00) wall time to UTC epoch seconds
  const epochMs = Date.UTC(year, month - 1, day, hour - 6, minute, second);
  return {
    epochSec: Math.floor(epochMs / 1000),
    hour,
    hourKey: `${m[1]}-${m[2]}-${m[3]}T${m[4]}`,
    dateStr: `${m[1]}-${m[2]}-${m[3]}`,
  };
}

/**
 * Parses a YYYY-MM-DD date string into UTC day index (days since 1970-01-01).
 */
export function parseDateOnlyDays(dateStr: string): number | null {
  const m = DATE_ONLY_RE.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/**
 * Computes whole calendar days elapsed in Dhaka between two YYYY-MM-DD dates.
 */
export function dhakaCalendarDaysBetween(earlierDateStr: string, currentDateStr: string): number | null {
  const a = parseDateOnlyDays(earlierDateStr);
  const b = parseDateOnlyDays(currentDateStr);
  if (a === null || b === null) return null;
  return b - a;
}
