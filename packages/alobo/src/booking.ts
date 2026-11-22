/** How far ahead a venue accepts one-time bookings, from `get_branch`. */
export interface BookingRules {
  /** Days ahead, counted from today. Ignored when `untilEndOfMonth` is set. */
  daysAhead: number | null;
  /** Bookable through the last day of the current month, whatever `daysAhead` says. */
  untilEndOfMonth: boolean;
}

const VN_OFFSET_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Last bookable date (YYYY-MM-DD, Vietnam time), or null when the venue sets no limit.
 * Matches what datlich.alobo.vn shows: TPro (7, false) lists 7 days after today; An Khanh (2, true),
 * The B Hoang Van Thu (0, true) and Binh An (7, true) list every day to the end of the month.
 */
export function lastBookableDate(rules: BookingRules, now: number): string | null {
  const today = new Date(now + VN_OFFSET_MS);
  if (rules.untilEndOfMonth) {
    return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  }
  if (rules.daysAhead === null) return null;
  return new Date(today.getTime() + rules.daysAhead * DAY_MS).toISOString().slice(0, 10);
}

/**
 * A span a court type only sells whole (`rangeTimeBooked` in `get_core_types`). Hours are Vietnam time;
 * `days` lists weekdays as Alobo writes them, 1 = Monday to 7 = Sunday ("12345" is Monday to Friday).
 */
export interface FixedBlock {
  days: string;
  start: number;
  end: number;
}

/** Fixed blocks of one venue: court id → court type id, and court type id → its blocks. */
export interface CourtBlocks {
  courtTypes: Record<string, string>;
  blocks: Record<string, FixedBlock[]>;
}

/** False when [start, end) (epoch ms) cuts through a block, e.g. 19:00–21:00 where only 18–20 and 20–22 are sold. */
export function fitsBlocks(blocks: FixedBlock[], start: number, end: number): boolean {
  const local = new Date(start + VN_OFFSET_MS);
  const day = String(((local.getUTCDay() + 6) % 7) + 1);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - VN_OFFSET_MS;
  const from = (start - midnight) / 3_600_000;
  const to = (end - midnight) / 3_600_000;
  return blocks.every((b) => !b.days.includes(day) || b.end <= from || to <= b.start || (from <= b.start && b.end <= to));
}

/** Blocks for one court, or none when its venue or court type has none. */
export const blocksFor = (venue: CourtBlocks | undefined, courtId: string): FixedBlock[] =>
  venue?.blocks[venue.courtTypes[courtId] ?? ""] ?? [];
