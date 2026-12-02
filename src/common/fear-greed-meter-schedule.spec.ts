import { CronTime } from "cron";
import { jobManifest } from "./job-manifest";
import { isJobStaleFor } from "./sync-meta.service";

const TZ = "America/New_York";
const entry = jobManifest("fear-greed-meter")!;

/** Every run of every schedule of the job between two instants, as "Day HH:mm" in New York time. */
function runsBetween(fromMs: number, toMs: number): string[] {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const out: Array<{ ms: number; label: string }> = [];
  for (const expression of entry.schedules) {
    const t = new CronTime(expression, TZ);
    let cursor = fromMs - 1;
    for (let guard = 0; guard < 2000; guard++) {
      const ms = t.getNextDateFrom(new Date(cursor), TZ).toMillis();
      if (ms >= toMs) break;
      out.push({ ms, label: fmt.format(new Date(ms)).replace(",", "") });
      cursor = ms;
    }
  }
  return out.sort((a, b) => a.ms - b.ms).map((o) => o.label);
}

describe("fear-greed-meter schedule", () => {
  // Monday 7 Dec 2026 00:00 ET (EST, UTC-5) to Tuesday 8 Dec 00:00 ET.
  const MON = Date.parse("2026-12-07T05:00:00Z");
  const DAY = 86_400_000;

  it("is a scheduler job described as three entries", () => {
    expect(entry.trigger).toBe("scheduler");
    expect(entry.schedules).toEqual([
      "30-55/5 9 * * 1-5",
      "*/5 10-15 * * 1-5",
      "0 16 * * 1-5",
    ]);
  });

  it("runs every 5 minutes from 09:30 to 16:00 on a weekday: 79 runs, none outside", () => {
    const runs = runsBetween(MON, MON + DAY);
    expect(runs).toHaveLength(79);
    expect(runs[0]).toBe("Mon 09:30");
    expect(runs[1]).toBe("Mon 09:35");
    expect(runs[runs.length - 1]).toBe("Mon 16:00");
    expect(runs).toContain("Mon 09:55");
    expect(runs).toContain("Mon 10:00");
    expect(runs).toContain("Mon 15:55");
    expect(runs).not.toContain("Mon 09:25");
    expect(runs).not.toContain("Mon 16:05");
    // no duplicates where two entries meet
    expect(new Set(runs).size).toBe(runs.length);
  });

  it("does not run on Saturday or Sunday", () => {
    expect(runsBetween(MON - 2 * DAY, MON)).toEqual([]); // Sat 5 Dec and Sun 6 Dec
  });

  it("keeps the same hours across the clocks changing (July is EDT)", () => {
    const julMon = Date.parse("2026-07-06T04:00:00Z"); // Monday 6 Jul 00:00 EDT
    const runs = runsBetween(julMon, julMon + DAY);
    expect(runs).toHaveLength(79);
    expect(runs[0]).toBe("Mon 09:30");
    expect(runs[runs.length - 1]).toBe("Mon 16:00");
  });

  describe("stale-job check against these schedules", () => {
    const stale = (last: string, now: string) =>
      isJobStaleFor(
        "fear-greed-meter",
        last,
        "*/5 10-15 * * 1-5",
        TZ,
        new Date(now),
      );

    it("is quiet overnight and at weekends after a normal close", () => {
      expect(stale("2026-12-04T21:00:00Z", "2026-12-05T01:00:00Z")).toBe(false); // Fri 16:00 -> Fri 20:00
      expect(stale("2026-12-04T21:00:00Z", "2026-12-06T18:00:00Z")).toBe(false); // -> Sunday afternoon
      expect(stale("2026-12-07T21:00:00Z", "2026-12-08T14:31:00Z")).toBe(false); // Mon close -> Tue 09:31
    });

    // The rule is: the second scheduled run after the last success has passed, plus a 30-minute grace.
    it("flags a morning where the opening runs were missed, once the grace has passed", () => {
      // Mon close 16:00 -> the 09:30 and 09:35 runs missed -> flagged after 09:35 + 30 min
      expect(stale("2026-12-07T21:00:00Z", "2026-12-08T15:04:00Z")).toBe(false); // Tue 10:04
      expect(stale("2026-12-07T21:00:00Z", "2026-12-08T15:06:00Z")).toBe(true); // Tue 10:06
    });

    it("flags two missed runs in the middle of the day, once the grace has passed, and not one", () => {
      // 12:00 ok, 12:05 and 12:10 missed -> flagged after 12:10 + 30 min
      expect(stale("2026-12-07T17:00:00Z", "2026-12-07T17:09:00Z")).toBe(false); // 12:05 missed only
      expect(stale("2026-12-07T17:00:00Z", "2026-12-07T17:39:00Z")).toBe(false); // inside the grace
      expect(stale("2026-12-07T17:00:00Z", "2026-12-07T17:41:00Z")).toBe(true); // 12:41
    });
  });
});
