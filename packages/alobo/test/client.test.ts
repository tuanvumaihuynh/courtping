import { describe, expect, it } from "vitest";
import { AloboClient, isPickleballCourt } from "../src/client.ts";

const RUNTIME = { version: "1.0.0", response_key: "k".repeat(32), app_salt: "salt" };

describe("AloboClient", () => {
  it("calls fetch unbound, as workerd requires", async () => {
    function strictFetch(this: unknown, _input: RequestInfo | URL, _init?: RequestInit): Promise<Response> {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(Response.json({ version: "1.0.0" }));
    }
    await expect(new AloboClient(RUNTIME, strictFetch as typeof fetch).checkVersion()).resolves.toBeUndefined();
  });

  it("sends browser headers with API calls", async () => {
    let sent = new Headers();
    const fetchMock = async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent = new Headers(init?.headers);
      return Response.json({ data: [] });
    };
    await new AloboClient(RUNTIME, fetchMock as typeof fetch).availability(["v"], 0, 1);
    expect(sent.get("user-agent")).toMatch(/^Mozilla\/5\.0 .* Chrome\/\d+/);
    expect(sent.get("sec-fetch-site")).toBe("same-site");
    expect(sent.get("origin")).toBe("https://datlich.alobo.vn");
    expect(sent.get("x-platform")).toBe("web");
  });

  it("drops pickleball and other non-badminton courts from availability", async () => {
    const yards = [
      { id: "1", name: "Sân 6", shortName: "6", yardType: 2 },
      { id: "2", name: "Pickleball 2", shortName: "PK2", yardType: 2 },
      { id: "3", name: "C.Lông 5", shortName: "CL5", yardType: 2 },
      { id: "4", name: "Sân Rổ 2", shortName: "R2", yardType: 8 },
    ];
    const fetchMock = async () =>
      Response.json({ data: [{ branchInformation: { id: "v", name: "V" }, availableYard: yards }] });
    const [row] = await new AloboClient(RUNTIME, fetchMock as typeof fetch).availability(["v"], 0, 1);
    expect(row!.courts).toEqual(["6", "CL5"]);
  });

  it("reads fixed blocks per court and drops courts a window cuts through", async () => {
    const fetchMock = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/get_cores/")) {
        return Response.json({ data: { cores: [{ id: "a", name: "A", setting: "fixed" }, { id: "b", name: "B", setting: "free" }] } });
      }
      if (url.includes("/get_core_types/")) {
        return Response.json({
          data: [
            { id: "fixed", rangeTimeBooked: [{ dayOfWeek: "12345", startTime: 18, endTime: 20 }, { dayOfWeek: "12345", startTime: 20, endTime: 22 }] },
            { id: "free", rangeTimeBooked: [] },
          ],
        });
      }
      return Response.json({ data: [{ branchInformation: { id: "v", name: "V" }, availableYard: [{ id: "a", name: "A" }, { id: "b", name: "B" }] }] });
    };
    const alobo = new AloboClient(RUNTIME, fetchMock as typeof fetch);
    const blocks = await alobo.courtBlocks("v");
    expect(blocks.courtTypes).toEqual({ a: "fixed" });
    // Friday 27/11, Vietnam time
    const at = (h: number) => Date.parse(`2026-11-27T${String(h).padStart(2, "0")}:00:00+07:00`);
    expect((await alobo.availability(["v"], at(19), at(21), { v: blocks }))[0]!.courts).toEqual(["B"]);
    expect((await alobo.availability(["v"], at(20), at(22), { v: blocks }))[0]!.courts).toEqual(["A", "B"]);
  });
});

describe("AloboClient.nearby", () => {
  it("pages through the nearby endpoint and maps venues", async () => {
    const urls: string[] = [];
    const row = (i: number) => ({ id: `v${i}`, name: `V${i}`, address: "A", type: 8, subTypes: [2, 5], status: 1, location: { latitude: 10.8, longitude: 106.7 } });
    const fetchMock = async (input: RequestInfo | URL) => {
      urls.push(String(input));
      const page = Number(new URL(String(input)).searchParams.get("page"));
      return Response.json({ data: Array.from({ length: page === 1 ? 200 : 3 }, (_, i) => row(page * 1000 + i)) });
    };
    const venues = await new AloboClient(RUNTIME, fetchMock as typeof fetch, { sleep: async () => {} }).nearby({ lat: 10.8, lng: 106.7 }, 3);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(/^https:\/\/user-api-new\.alobo\.vn\/api\/v1\/public\/branch\/nearby\?lat=10\.8&lng=106\.7&radius=3&page=1&perPage=200$/);
    expect(venues).toHaveLength(203);
    expect(venues[0]).toMatchObject({ id: "v1000", sport: 8, subSports: [2, 5], active: true, lat: 10.8, lng: 106.7 });
  });
});

describe("isPickleballCourt", () => {
  it.each([
    [{ name: "Pickleball 2", shortName: "PK2" }, true],
    [{ name: "Sân pickleball A" }, true],
    [{ name: "X", shortName: "pk 4" }, true],
    [{ name: "Sân 6", shortName: "6" }, false],
    [{ name: "C. Lông 1", shortName: "CL 1" }, false],
    [{ name: "Sân B", shortName: "B" }, false],
    [{ name: "Park side", shortName: "PARK" }, false],
  ])("%j → %s", (court, expected) => {
    expect(isPickleballCourt(court)).toBe(expected);
  });
});
