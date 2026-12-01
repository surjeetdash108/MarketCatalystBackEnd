import * as fs from "fs";
import * as path from "path";
import { MAX_SOURCE_AGE_MS, parseMeterReading } from "./fear-greed-meter.parse";

// The fgi block of the real page (fetched 1 Dec 2026), wrapped the way the site wraps it.
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures/feargreedmeter-next-data.json"), "utf-8"),
);
const NOW = Date.parse("2026-12-01T13:00:00Z");

const page = (next: unknown) =>
  `<html><head></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(next)}</script></body></html>`;
const withFgi = (patch: (fgi: any) => void) => {
  const copy = JSON.parse(JSON.stringify(fixture));
  patch(copy.props.pageProps.data.fgi);
  return page(copy);
};

describe("parseMeterReading", () => {
  it("reads the real page's numbers", () => {
    expect(parseMeterReading(page(fixture), NOW)).toEqual({
      value: 29,
      previousClose: 29,
      oneWeekAgo: 11,
      oneMonthAgo: 26,
      oneYearAgo: 22,
      asOfDate: "2026-12-01",
      sourceUpdatedAt: "2026-12-01T11:20:31",
    });
  });

  it("fails, never guesses, when the page has no data block", () => {
    expect(() => parseMeterReading("<html>Just a moment...</html>", NOW)).toThrow(/__NEXT_DATA__ not found/);
  });

  it("fails when the data block is not JSON", () => {
    expect(() => parseMeterReading('<script id="__NEXT_DATA__">{oops</script>', NOW)).toThrow(/not valid JSON/);
  });

  it("fails when the fgi block moved or was renamed", () => {
    expect(() => parseMeterReading(page({ props: { pageProps: { data: {} } } }), NOW)).toThrow(/fgi.latest missing/);
  });

  it("fails on a missing or renamed field, naming it", () => {
    expect(() => parseMeterReading(withFgi((f) => delete f.latest.one_week_ago), NOW)).toThrow(/one_week_ago/);
  });

  it.each([-1, 101, "29", null, Number.NaN])("fails on an out-of-range or non-numeric value (%p)", (bad) => {
    expect(() => parseMeterReading(withFgi((f) => (f.latest.now = bad)), NOW)).toThrow(/fgi.latest.now/);
  });

  it("fails on a bad date", () => {
    expect(() => parseMeterReading(withFgi((f) => (f.latest.date = "Dec 1")), NOW)).toThrow(/date/);
  });

  it("fails when the site has stopped refreshing", () => {
    const old = new Date(NOW - MAX_SOURCE_AGE_MS - 3_600_000).toISOString().slice(0, 19);
    expect(() => parseMeterReading(withFgi((f) => (f.last_update = old)), NOW)).toThrow(/stale/);
  });

  it("accepts a weekend-old refresh", () => {
    const fri = "2026-11-27T11:20:31"; // Friday, read on Monday morning
    const monday = Date.parse("2026-11-30T13:00:00Z");
    expect(
      parseMeterReading(
        withFgi((f) => {
          f.last_update = fri;
          f.latest.date = "2026-11-27";
        }),
        monday,
      ).asOfDate,
    ).toBe("2026-11-27");
  });

  it("rounds a fractional score", () => {
    expect(parseMeterReading(withFgi((f) => (f.latest.now = 28.6)), NOW).value).toBe(29);
  });
});
