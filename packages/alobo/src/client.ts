import { type BookingRules, blocksFor, type CourtBlocks, type FixedBlock, fitsBlocks } from "./booking.ts";
import { AloboError } from "./errors.ts";
import { type RateLimit, readRateLimit } from "./ratelimit.ts";

export const WEB_URL = "https://datlich.alobo.vn";
export const API_URL = "https://user-global.alobo.vn";
/** Venue search. Alobo replaced the old `branches` catalog with this paged, location-based endpoint. */
const NEARBY_URL = "https://user-api-new.alobo.vn/api/v1/public/branch/nearby";
const NEARBY_PAGE_SIZE = 200;
const NEARBY_MAX_PAGES = 10;

/** Headers desktop Chrome sends with every request. Update the version now and then. */
export const BROWSER_HEADERS: Readonly<Record<string, string>> = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
  Accept: "*/*",
  "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
  "sec-ch-ua": '"Chromium";v="152", "Google Chrome";v="152", "Not?A_Brand";v="24"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"macOS"',
};

/** What Chrome adds to a same-origin asset fetch from datlich.alobo.vn (version.json, main.dart.js). */
export const WEB_ASSET_HEADERS: Readonly<Record<string, string>> = {
  ...BROWSER_HEADERS,
  "Cache-Control": "no-cache",
  Referer: `${WEB_URL}/`,
  "Sec-Fetch-Site": "same-origin",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Dest": "empty",
};
const MIN_REQUEST_GAP_MS = 500;
/** Availability allows 10 requests per ~10 s; stay under it even when `remaining` is unreliable. */
const ENDPOINT_GAP_MS: Record<string, number> = { get_filtered_branch_booking_v2: 1200 };
/** Wait out a 429 in place when the window resets this soon; otherwise give up and report it. */
const MAX_RETRY_WAIT_MS = 30_000;
const RESET_MARGIN_MS = 250;

export const VENUE_ALIASES: Record<string, string> = {
  "an-khanh": "sport_clb_cau_long_an_khanh",
  "level-up": "sport_level_up_badminton_tran_nao",
  lavie: "sport_lavie_q2_badminton",
  "khanh-hong": "sport_san_cau_long_khanh_hong",
  "binh-an": "sport_san_cau_long_binh_an",
};

export interface AloboRuntime {
  version: string;
  base_url?: string;
  response_key: string;
  app_salt: string;
}

export interface Venue {
  id: string;
  name: string;
  address: string;
}

/** Catalog `type` for badminton venues. */
export const BADMINTON = 2;
/** Catalog `type` for multi-sport venues, many of which have badminton courts (e.g. Railway Đầu Máy). */
export const MULTI_SPORT = 8;

export interface CatalogVenue {
  id: string;
  name: string;
  address: string;
  sport: number | null;
  /** Sports a multi-sport venue offers, when Alobo lists them. */
  subSports: number[] | null;
  active: boolean;
  lat: number | null;
  lng: number | null;
  /** Opening hours as decimal hours, e.g. 5.5 = 05:30. */
  opensAt: number | null;
  closesAt: number | null;
}

const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

function toCatalogVenue(b: Record<string, unknown>): CatalogVenue[] {
  if (typeof b.id !== "string") return [];
  const loc = (b.location ?? {}) as Record<string, unknown>;
  return [
    {
      id: b.id,
      name: String(b.name ?? b.id),
      address: String(b.address ?? ""),
      sport: num(b.type),
      subSports: Array.isArray(b.subTypes) ? b.subTypes.map(Number) : null,
      active: num(b.status) === 1,
      lat: num(loc._latitude ?? loc.latitude),
      lng: num(loc._longitude ?? loc.longitude),
      opensAt: num(b.morningStartWorkingTime),
      closesAt: num(b.afternoonEndWorkingTime),
    },
  ];
}

export interface Court {
  id: string;
  name: string;
  shortName: string;
  setting: string;
  active: boolean;
}

export interface Availability {
  venue: Venue;
  /** Court names, naturally sorted. */
  courts: string[];
}

export const resolveVenue = (v: string): string => VENUE_ALIASES[v] ?? v;

/**
 * Mixed venues return pickleball courts as free badminton courts (both have yardType 2), and only the
 * court list endpoint marks them. Venues name them "Pickleball N" / "PKN", so filter by name.
 */
export const isPickleballCourt = (court: { name?: string; shortName?: string }): boolean =>
  /pickle/i.test(court.name ?? "") || /^pk\s*\d*$/i.test((court.shortName ?? "").trim());
export const bookingUrl = (venueId: string): string => `${WEB_URL}/san/${encodeURIComponent(venueId)}`;

const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const pad = (n: number) => String(n).padStart(2, "0");
const base64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The `x-user-app` header: sha256("MM/DD/YYYY, HH:MM@salt") with the current UTC minute. */
export function signature(salt: string, now = new Date()): Promise<string> {
  const minute =
    `${pad(now.getUTCMonth() + 1)}/${pad(now.getUTCDate())}/${now.getUTCFullYear()}, ` +
    `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}`;
  return sha256Hex(`${minute}@${salt}`);
}

interface Envelope {
  enc?: boolean;
  iv?: string;
  data?: unknown;
  message?: string;
}

/** Encrypted responses are `{enc: true, iv, data}` where data is AES-256-CBC/PKCS7 with the response key. */
export async function decryptEnvelope(envelope: Envelope, key: string): Promise<Envelope> {
  if (envelope.enc !== true) return envelope;
  try {
    if (typeof envelope.iv !== "string" || typeof envelope.data !== "string") throw new Error("missing iv/data");
    const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(key), "AES-CBC", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv: base64(envelope.iv) }, cryptoKey, base64(envelope.data));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(plain);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { ...envelope, data, enc: false };
  } catch (e) {
    throw new AloboError("decode_error", `cannot decrypt response, the key may have changed: ${e}`);
  }
}

export interface ClientOptions {
  /** Minimum gap between any two requests. */
  minGapMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class AloboClient {
  private readonly runtime: AloboRuntime;
  private readonly fetchFn: typeof fetch;
  private readonly minGapMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private lastRequestAt = 0;
  private readonly lastByEndpoint = new Map<string, number>();
  private readonly limits = new Map<string, RateLimit>();
  requests = 0;

  constructor(runtime: AloboRuntime, fetchFn: typeof fetch = fetch, options: ClientOptions = {}) {
    this.runtime = runtime;
    // workerd throws "Illegal invocation" if fetch is called as a method of another object.
    this.fetchFn = (input, init) => fetchFn(input, init);
    this.minGapMs = options.minGapMs ?? MIN_REQUEST_GAP_MS;
    this.sleep = options.sleep ?? sleep;
    this.now = options.now ?? Date.now;
  }

  /** How long to wait before the next request to `bucket`, from pacing and the last rate-limit headers. */
  private waitFor(bucket: string): number {
    const now = this.now();
    const gap = Math.max(
      this.minGapMs - (now - this.lastRequestAt),
      (ENDPOINT_GAP_MS[bucket] ?? 0) - (now - (this.lastByEndpoint.get(bucket) ?? 0)),
    );
    const limit = this.limits.get(bucket);
    const exhausted =
      limit?.remaining != null && limit.remaining <= 1 && limit.resetAt != null && limit.resetAt > now
        ? limit.resetAt - now + RESET_MARGIN_MS
        : 0;
    return Math.max(0, gap, exhausted);
  }

  /** Throws `frontend_changed` when the live frontend no longer matches the runtime's version. */
  async checkVersion(): Promise<void> {
    this.requests++;
    const res = await this.fetchFn(`${WEB_URL}/version.json`, { headers: WEB_ASSET_HEADERS });
    if (!res.ok) throw new AloboError("http_error", `version.json returned HTTP ${res.status}`, res.status);
    const live = ((await res.json()) as { version?: string }).version;
    if (live !== this.runtime.version) {
      throw new AloboError("frontend_changed", `frontend changed from ${this.runtime.version} to ${live}`);
    }
  }

  private async call(
    method: "GET" | "POST",
    endpoint: string,
    body?: unknown,
    url = `${API_URL}/v2/user/branch/${endpoint}`,
  ): Promise<unknown> {
    const bucket = endpoint.split("/")[0]!;
    let res: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      const wait = this.waitFor(bucket);
      if (wait > 0) await this.sleep(wait);
      // The web app's own headers (x-enc-compress omitted: it changes the response format) plus what Chrome
      // adds to its cross-origin XHR to user-global.alobo.vn.
      const headers: Record<string, string> = {
        ...BROWSER_HEADERS,
        "x-user-app": await signature(this.runtime.app_salt),
        "x-version-app": this.runtime.version,
        "x-name-app": "alobo-user",
        "x-platform": "web",
        "x-custom-lang": "vi",
        Origin: WEB_URL,
        Referer: `${WEB_URL}/`,
        "Sec-Fetch-Site": "same-site",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        Priority: "u=1, i",
      };
      if (body !== undefined) headers["Content-Type"] = "application/json; charset=utf-8";

      try {
        res = await this.fetchFn(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (e) {
        throw new AloboError("network_error", `request failed: ${e}`);
      } finally {
        this.requests++;
        this.lastRequestAt = this.now();
        this.lastByEndpoint.set(bucket, this.lastRequestAt);
      }
      const limit = readRateLimit(res.headers, this.now());
      this.limits.set(bucket, limit);

      if (res.status !== 429) break;
      const retryInMs = limit.resetAt === null ? null : Math.max(0, limit.resetAt - this.now()) + RESET_MARGIN_MS;
      if (attempt === 0 && retryInMs !== null && retryInMs <= MAX_RETRY_WAIT_MS) {
        await this.sleep(retryInMs);
        continue;
      }
      const message = await res
        .json()
        .then((j) => (j as Envelope).message ?? "")
        .catch(() => "");
      throw new AloboError("rate_limited", `HTTP 429 ${message}`.trim(), 429, retryInMs ?? undefined);
    }

    if (!res.ok) {
      const message = await res
        .json()
        .then((j) => (j as Envelope).message ?? "")
        .catch(() => "");
      throw new AloboError("http_error", `HTTP ${res.status} ${message}`.trim(), res.status);
    }

    let envelope: Envelope;
    try {
      envelope = (await res.json()) as Envelope;
    } catch {
      throw new AloboError("decode_error", "response is not JSON");
    }
    const { data } = await decryptEnvelope(envelope, this.runtime.response_key);
    if (data == null) throw new AloboError("missing_data", "response has no data");
    if (typeof data !== "string") return data;
    try {
      return JSON.parse(data);
    } catch {
      return data;
    }
  }

  /** Venues of all sports and statuses within `radiusKm` of `near`, nearest first. One request per 200 venues. */
  async nearby(near: { lat: number; lng: number }, radiusKm: number): Promise<CatalogVenue[]> {
    const out: CatalogVenue[] = [];
    for (let page = 1; page <= NEARBY_MAX_PAGES; page++) {
      const query = new URLSearchParams({
        lat: String(near.lat),
        lng: String(near.lng),
        radius: String(radiusKm),
        page: String(page),
        perPage: String(NEARBY_PAGE_SIZE),
      });
      const data = await this.call("GET", "nearby", undefined, `${NEARBY_URL}?${query}`);
      if (!Array.isArray(data)) throw new AloboError("schema_changed", "nearby response has no list");
      out.push(...(data as Array<Record<string, unknown>>).flatMap(toCatalogVenue));
      if (data.length < NEARBY_PAGE_SIZE) break;
    }
    return out;
  }

  /** How far ahead the venue takes one-time bookings. */
  /** Booking horizon of one venue, with its name and address from the same response. */
  async bookingRules(venueId: string): Promise<BookingRules & { name: string; address: string }> {
    const data = (await this.call("GET", `get_branch/${encodeURIComponent(venueId)}`)) as Record<string, unknown>;
    if (typeof data !== "object" || data === null) throw new AloboError("schema_changed", "venue response is not an object");
    const days = Number(data.oneTimeBookingBefore);
    return {
      daysAhead: data.oneTimeBookingBefore == null || !Number.isFinite(days) ? null : days,
      untilEndOfMonth: data.oneTimeBookingEndMonth === true,
      name: typeof data.name === "string" && data.name ? data.name : venueId,
      address: typeof data.address === "string" ? data.address : "",
    };
  }

  /** Courts of one venue. `setting` distinguishes badminton ("san_thuong") from pickleball. */
  async courts(venueId: string): Promise<Court[]> {
    const data = (await this.call("GET", `get_cores/${encodeURIComponent(venueId)}`)) as { cores?: unknown };
    if (!Array.isArray(data?.cores)) throw new AloboError("schema_changed", "courts response has no list");
    return (data.cores as Array<Record<string, unknown>>)
      .filter((c) => typeof c.id === "string")
      .map((c) => ({
        id: c.id as string,
        name: String(c.name ?? c.id),
        shortName: String(c.shortName ?? ""),
        setting: String(c.setting ?? ""),
        active: c.status === 1 || c.status === "1",
      }))
      .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  }

  /** Which court types a venue sells only in fixed blocks (e.g. 18–20, 20–22), and which courts they cover. */
  async courtBlocks(venueId: string): Promise<CourtBlocks> {
    const courts = await this.courts(venueId);
    const types = await this.call("GET", `get_core_types/${encodeURIComponent(venueId)}`);
    if (!Array.isArray(types)) throw new AloboError("schema_changed", "court types response is not a list");
    const blocks: Record<string, FixedBlock[]> = {};
    for (const t of types as Array<{ id?: unknown; rangeTimeBooked?: unknown }>) {
      if (typeof t?.id !== "string" || !Array.isArray(t.rangeTimeBooked)) continue;
      const list = (t.rangeTimeBooked as Array<Record<string, unknown>>)
        .map((r) => ({ days: String(r.dayOfWeek ?? ""), start: Number(r.startTime), end: Number(r.endTime) }))
        .filter((b) => b.days && Number.isFinite(b.start) && Number.isFinite(b.end) && b.start < b.end);
      if (list.length) blocks[t.id] = list;
    }
    const courtTypes = Object.fromEntries(courts.filter((c) => blocks[c.setting]).map((c) => [c.id, c.setting]));
    return { courtTypes, blocks };
  }

  /**
   * Venues with free courts for the whole [start, end) window (epoch ms). With `blocks`, courts whose
   * fixed blocks the window cuts through are left out: Alobo lists them as free, but they cannot be booked so.
   */
  async availability(
    venueIds: string[],
    start: number,
    end: number,
    blocks: Record<string, CourtBlocks | undefined> = {},
  ): Promise<Availability[]> {
    const data = await this.call("POST", "get_filtered_branch_booking_v2", {
      bookingType: "oneTime",
      types: [2],
      branchIds: venueIds,
      dateStart: new Date(start).toISOString(),
      dateEnd: new Date(end).toISOString(),
    });
    if (!Array.isArray(data)) throw new AloboError("schema_changed", "availability response is not a list");

    return data.map((row: unknown): Availability => {
      const { branchInformation: branch, availableYard: yards } = (row ?? {}) as {
        branchInformation?: { id?: string; name?: string; address?: string };
        availableYard?: unknown;
      };
      if (!branch?.id || !Array.isArray(yards)) {
        throw new AloboError("schema_changed", "availability row has no branchInformation/availableYard");
      }
      const courts = new Map<string, string>();
      for (const yard of yards as Array<{ id?: string; name?: string; shortName?: string; yardType?: number }>) {
        if (!yard?.id) throw new AloboError("schema_changed", "available court has no id");
        // Multi-sport venues also list their other courts (basketball is 8); pickleball shares type 2.
        if (yard.yardType !== undefined && yard.yardType !== BADMINTON) continue;
        if (isPickleballCourt(yard)) continue;
        if (!fitsBlocks(blocksFor(blocks[branch.id], yard.id), start, end)) continue;
        if (!courts.has(yard.id)) courts.set(yard.id, yard.shortName || yard.name || yard.id);
      }
      return {
        venue: { id: branch.id, name: branch.name ?? branch.id, address: branch.address ?? "" },
        courts: [...courts.values()].sort((a, b) => a.localeCompare(b, "en", { numeric: true })),
      };
    });
  }
}
