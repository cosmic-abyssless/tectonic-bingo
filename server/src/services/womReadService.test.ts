import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import * as schema from "../db/schema";
import { createTestDb } from "../testUtils/testDb";
import { WomClient, type WomSnapshot } from "./womService";
import { gainsOf, loadTimelines, queueDueReads, queueDueWomUpdates, readPlayer, rereadBingo, WomReadQueue } from "./womReadService";
import * as achievementService from "./achievementService";

let sqlite: Database.Database;
let db: BetterSQLite3Database<typeof schema>;

const HOUR = 60 * 60 * 1000;
const START = new Date("2026-01-10T00:00:00Z");
const at = (hours: number) => new Date(START.getTime() + hours * HOUR);

beforeEach(() => {
  ({ sqlite, db } = createTestDb());
});
afterEach(() => sqlite.close());

function seed(opts: { stage?: "live" | "complete"; endedAt?: Date; players?: number; bingo?: Partial<typeof schema.bingos.$inferInsert> } = {}) {
  const [admin] = db.insert(schema.users).values({ discordId: "admin", discordUsername: "admin" }).returning().all();
  const [bingo] = db
    .insert(schema.bingos)
    .values({ slug: "b", name: "B", boardRows: 1, boardCols: 1, stage: opts.stage ?? "live", startsAt: START, createdByUserId: admin!.id, ...opts.bingo })
    .returning()
    .all();
  if (opts.endedAt) db.insert(schema.stageTransitions).values({ bingoId: bingo!.id, fromStage: "live", toStage: "complete", changedByUserId: admin!.id, createdAt: opts.endedAt }).run();
  const [team] = db.insert(schema.teams).values({ bingoId: bingo!.id, captainUserId: admin!.id, name: "T", codeword: "w" }).returning().all();
  const userIds: string[] = [];
  for (let i = 0; i < (opts.players ?? 1); i++) {
    const [u] = db.insert(schema.users).values({ discordId: `p${i}`, discordUsername: `p${i}` }).returning().all();
    db.insert(schema.teamMembers).values({ teamId: team!.id, userId: u!.id }).run();
    db.insert(schema.signups).values({ bingoId: bingo!.id, userId: u!.id, rsn: `Player ${i}` }).run();
    userIds.push(u!.id);
  }
  return { bingoId: bingo!.id, userIds };
}

const raw = (createdAt: Date, ehb: number, clues = 0) => ({
  createdAt: createdAt.toISOString(),
  data: { bosses: { vorkath: { kills: ehb * 10 } }, activities: { clue_scrolls_all: { score: clues } }, computed: { ehb: { value: ehb }, ehp: { value: 0 } } },
});

// A WOM that holds `snapshots` and serves them like the real one: in the date range, newest first, paged.
function fakeWom(snapshots: { createdAt: string }[], opts: { status?: number } = {}) {
  const fetchImpl = vi.fn(async (input: string | URL, _init?: RequestInit) => {
    if (opts.status) return new Response("", { status: opts.status, headers: { "retry-after": "30" } });
    const url = new URL(String(input));
    const from = new Date(url.searchParams.get("startDate")!).getTime();
    const to = new Date(url.searchParams.get("endDate")!).getTime();
    const limit = Number(url.searchParams.get("limit"));
    const offset = Number(url.searchParams.get("offset"));
    const inRange = snapshots
      .filter((s) => {
        const t = new Date(s.createdAt).getTime();
        return t >= from && t <= to;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return new Response(JSON.stringify(inRange.slice(offset, offset + limit)));
  });
  const urls = () => fetchImpl.mock.calls.map(([input]) => new URL(String(input)));
  return { client: new WomClient(fetchImpl as unknown as typeof fetch, null), fetchImpl, urls };
}

const stored = (bingoId: string) => db.select().from(schema.womSnapshots).where(eq(schema.womSnapshots.bingoId, bingoId)).all();

describe("readPlayer", () => {
  it("reads from shortly before the Bingo's start, then only from the last stored snapshot", async () => {
    const { bingoId, userIds } = seed();
    const wom = fakeWom([raw(at(-30), 1), raw(at(-2), 5), raw(at(3), 8)]);

    expect(await readPlayer(db, wom.client, { bingoId, userId: userIds[0]! }, { now: at(5) })).toBe("read");
    // 24 hours back: the baseline at -2 h, not the one at -30 h.
    expect(wom.urls()[0]!.searchParams.get("startDate")).toBe(at(-24).toISOString());
    expect(stored(bingoId).map((s) => s.takenAt)).toEqual([at(-2), at(3)]);

    await readPlayer(db, wom.client, { bingoId, userId: userIds[0]! }, { now: at(6) });
    expect(wom.urls()[1]!.searchParams.get("startDate")).toBe(at(3).toISOString());
    expect(stored(bingoId)).toHaveLength(2);
  });

  it("never asks Wise Old Man to update a Player", async () => {
    const { bingoId, userIds } = seed();
    const wom = fakeWom([raw(at(1), 1)]);
    await readPlayer(db, wom.client, { bingoId, userId: userIds[0]! }, { now: at(5) });
    for (const [input, init] of wom.fetchImpl.mock.calls) {
      expect(init?.method ?? "GET").toBe("GET");
      expect(String(input)).toMatch(/\/snapshots\?/);
    }
  });

  it("reads a Finished Bingo once, up to its end, and never again", async () => {
    const { bingoId, userIds } = seed({ stage: "complete", endedAt: at(48) });
    const wom = fakeWom([raw(at(1), 1), raw(at(47), 4), raw(at(60), 9)]);

    expect(await readPlayer(db, wom.client, { bingoId, userId: userIds[0]! }, { now: at(100) })).toBe("read");
    expect(wom.urls()[0]!.searchParams.get("endDate")).toBe(at(48).toISOString());
    expect(stored(bingoId).map((s) => s.takenAt)).toEqual([at(1), at(47)]);

    expect(await readPlayer(db, wom.client, { bingoId, userId: userIds[0]! }, { now: at(200) })).toBe("skipped");
    expect(wom.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("records an error when Wise Old Man has nothing for the RSN", async () => {
    const { bingoId, userIds } = seed();
    const wom = fakeWom([], { status: 404 });
    expect(await readPlayer(db, wom.client, { bingoId, userId: userIds[0]! }, { now: at(5) })).toBe("failed");
    expect(db.select().from(schema.womReads).get()?.lastError).toMatch(/no snapshots/);
  });

  it("on a different account (a Borrowed account set mid-Bingo) drops what it had and reads the new one from the start", async () => {
    const { bingoId, userIds } = seed();
    const userId = userIds[0]!;
    const own = fakeWom([raw(at(-2), 1), raw(at(10), 3)]);
    await readPlayer(db, own.client, { bingoId, userId }, { now: at(12) });
    expect(stored(bingoId).map((s) => s.ehb)).toEqual([1, 3]);

    db.update(schema.signups).set({ rsn: "Bob", accountBorrowed: true }).where(eq(schema.signups.userId, userId)).run();
    const borrowed = fakeWom([raw(at(-5), 40), raw(at(6), 44)]);
    expect(await readPlayer(db, borrowed.client, { bingoId, userId }, { now: at(13) })).toBe("read");
    // Asked for by the borrowed account's name, from shortly before the start again, not from the last stored snapshot.
    expect(borrowed.urls()[0]!.pathname).toContain("/players/Bob/snapshots");
    expect(borrowed.urls()[0]!.searchParams.get("startDate")).toBe(at(-24).toISOString());
    expect(stored(bingoId).map((s) => s.ehb)).toEqual([40, 44]);
    expect(db.select().from(schema.womReads).get()).toMatchObject({ rsn: "Bob" });
  });
});

describe("Leech (an Achievement read from the clue counts)", () => {
  const leechEarned = (bingoId: string, userId: string) =>
    db
      .select()
      .from(schema.achievementEarned)
      .all()
      .some((e) => e.bingoId === bingoId && e.userId === userId && e.achievementKey === "leech");
  const switchOn = (bingoId: string, at: Date) => db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, at));

  it("is earned once a snapshot during the Bingo shows more clues than before it started", async () => {
    const { bingoId, userIds } = seed();
    switchOn(bingoId, START);
    const wom = fakeWom([raw(at(-2), 1, 40), raw(at(3), 1, 40)]);
    await readPlayer(db, wom.client, { bingoId, userId: userIds[0]! }, { now: at(5) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(false);

    const later = fakeWom([raw(at(3), 1, 40), raw(at(8), 1, 41)]);
    await readPlayer(db, later.client, { bingoId, userId: userIds[0]! }, { now: at(10) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(true);
  });

  it("doesn't count clues opened before the Bingo started", async () => {
    const { bingoId, userIds } = seed();
    switchOn(bingoId, START);
    const wom = fakeWom([raw(at(-20), 1, 30), raw(at(-2), 1, 40), raw(at(10), 1, 40)]);
    await readPlayer(db, wom.client, { bingoId, userId: userIds[0]! }, { now: at(12) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(false);
  });

  it("counts reaching the hiscores' minimum at all (stored as no count before) as a clue opened", async () => {
    const { bingoId, userIds } = seed();
    switchOn(bingoId, START);
    const unranked = { ...raw(at(-2), 1), data: { ...raw(at(-2), 1).data, activities: { clue_scrolls_all: { score: -1 } } } };
    const wom = fakeWom([unranked, raw(at(10), 1, 1)]);
    await readPlayer(db, wom.client, { bingoId, userId: userIds[0]! }, { now: at(12) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(true);
  });

  it("counts a clue from while it was Live on the final read, but not one after the Bingo ended", async () => {
    const during = seed({ stage: "complete", endedAt: at(48) });
    switchOn(during.bingoId, START);
    await readPlayer(db, fakeWom([raw(at(1), 1, 10), raw(at(47), 1, 11)]).client, { bingoId: during.bingoId, userId: during.userIds[0]! }, { now: at(100) });
    expect(leechEarned(during.bingoId, during.userIds[0]!)).toBe(true);
  });

  it("isn't earned from a clue opened after the Bingo ended", async () => {
    const after = seed({ stage: "complete", endedAt: at(48) });
    switchOn(after.bingoId, START);
    await readPlayer(db, fakeWom([raw(at(1), 1, 10), raw(at(60), 1, 11)]).client, { bingoId: after.bingoId, userId: after.userIds[0]! }, { now: at(100) });
    expect(leechEarned(after.bingoId, after.userIds[0]!)).toBe(false);
  });

  it("switched on mid-Bingo, only counts clues from then on", async () => {
    const { bingoId, userIds } = seed();
    switchOn(bingoId, at(10));
    // The clue at 5 h came before Leech was switched on; nothing since.
    await readPlayer(db, fakeWom([raw(at(-2), 1, 40), raw(at(5), 1, 41), raw(at(20), 1, 41)]).client, { bingoId, userId: userIds[0]! }, { now: at(25) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(false);
  });

  it("isn't earned in a Bingo where it has never been switched on", async () => {
    const { bingoId, userIds } = seed();
    await readPlayer(db, fakeWom([raw(at(-2), 1, 40), raw(at(3), 1, 41)]).client, { bingoId, userId: userIds[0]! }, { now: at(5) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(false);
  });
});

describe("Leech and Skiller count play from 7 hours after the start", () => {
  const leechEarned = (bingoId: string, userId: string) =>
    db
      .select()
      .from(schema.achievementEarned)
      .all()
      .some((e) => e.bingoId === bingoId && e.userId === userId && e.achievementKey === "leech");
  const switchOn = (bingoId: string, at: Date) => db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, at));

  it("doesn't count a session running across the start (a snapshot within 7h), but does count a later snapshot", async () => {
    const { bingoId, userIds } = seed();
    switchOn(bingoId, START);
    // Logged in 3 hours before the start, opened a clue then, and logged out at 4 h: that snapshot holds pre-Bingo play.
    await readPlayer(db, fakeWom([raw(at(-3), 1, 40), raw(at(4), 1, 41)]).client, { bingoId, userId: userIds[0]! }, { now: at(5) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(false);
    // At 12 h the latest snapshot is still the 4 h one's count: nothing opened since start + 7h.
    await readPlayer(db, fakeWom([raw(at(4), 1, 41), raw(at(12), 1, 41)]).client, { bingoId, userId: userIds[0]! }, { now: at(13) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(false);
    await readPlayer(db, fakeWom([raw(at(12), 1, 41), raw(at(20), 1, 42)]).client, { bingoId, userId: userIds[0]! }, { now: at(21) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(true);
  });

  it("switched on mid-Bingo, counts from 7 hours after the switch-on", async () => {
    const { bingoId, userIds } = seed();
    switchOn(bingoId, at(10));
    // The clue at 15 h is within 7 h of the switch-on: part of a session that may have started before it.
    await readPlayer(db, fakeWom([raw(at(-2), 1, 40), raw(at(15), 1, 41), raw(at(20), 1, 41)]).client, { bingoId, userId: userIds[0]! }, { now: at(21) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(false);
    await readPlayer(db, fakeWom([raw(at(20), 1, 41), raw(at(30), 1, 42)]).client, { bingoId, userId: userIds[0]! }, { now: at(31) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(true);
  });

  it("with no snapshot by start + 7h, measures from the first one after it", async () => {
    const { bingoId, userIds } = seed();
    switchOn(bingoId, START);
    await readPlayer(db, fakeWom([raw(at(10), 1, 40)]).client, { bingoId, userId: userIds[0]! }, { now: at(11) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(false);
    await readPlayer(db, fakeWom([raw(at(10), 1, 40), raw(at(20), 1, 41)]).client, { bingoId, userId: userIds[0]! }, { now: at(21) });
    expect(leechEarned(bingoId, userIds[0]!)).toBe(true);
  });

  it("Skiller doesn't count EHP from a session running across the start either", async () => {
    const { bingoId, userIds } = seed();
    switchOn(bingoId, START);
    const withEhp = (createdAt: Date, ehp: number) => ({
      createdAt: createdAt.toISOString(),
      data: { bosses: {}, activities: { clue_scrolls_all: { score: 0 } }, computed: { ehb: { value: 0 }, ehp: { value: ehp } } },
    });
    const skillerEarned = () => db.select().from(schema.achievementEarned).all().some((e) => e.userId === userIds[0] && e.achievementKey === "skiller");
    // 3 EHP in a session logged out at 4 h: within the 7 hours, so it may be from before the start.
    await readPlayer(db, fakeWom([withEhp(at(-3), 10), withEhp(at(4), 13), withEhp(at(12), 13)]).client, { bingoId, userId: userIds[0]! }, { now: at(13) });
    expect(skillerEarned()).toBe(false);
    await readPlayer(db, fakeWom([withEhp(at(12), 13), withEhp(at(20), 16)]).client, { bingoId, userId: userIds[0]! }, { now: at(21) });
    expect(skillerEarned()).toBe(true);
  });

  it("leaves Titles' gains measured from the start", () => {
    const snap = (hours: number, clues: number): WomSnapshot => ({ at: at(hours), bossKills: {}, bossEhb: {}, ehb: 0, ehp: 0, clues });
    expect(gainsOf([snap(-3, 40), snap(4, 41), snap(12, 41)], START, null)?.clues).toBe(1);
  });
});

describe("Long weekend (an Achievement read from EHB)", () => {
  const earned = (bingoId: string, userId: string) =>
    db
      .select()
      .from(schema.achievementEarned)
      .all()
      .some((e) => e.bingoId === bingoId && e.userId === userId && e.achievementKey === "long_weekend");
  const progress = (bingoId: string, userId: string) => {
    const bingo = db.select().from(schema.bingos).where(eq(schema.bingos.id, bingoId)).get()!;
    return achievementService.getMyAchievements(db, bingo, userId).achievements.find((a) => a.key === "long_weekend")!.progress;
  };

  it("is earned at 20 EHB gained since the Bingo started, with progress in whole hours until then", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    await readPlayer(db, fakeWom([raw(at(-2), 100), raw(at(10), 112.7)]).client, { bingoId, userId: userIds[0]! }, { now: at(12) });
    expect(earned(bingoId, userIds[0]!)).toBe(false);
    expect(progress(bingoId, userIds[0]!)).toEqual({ current: 12, target: 20 });

    await readPlayer(db, fakeWom([raw(at(10), 112.7), raw(at(30), 120)]).client, { bingoId, userId: userIds[0]! }, { now: at(31) });
    expect(earned(bingoId, userIds[0]!)).toBe(true);
    expect(progress(bingoId, userIds[0]!)).toEqual({ current: 20, target: 20 });
  });

  it("counts EHB from the start, like the Wise Old Man competition: a session running across the start counts", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    // 5 EHB in a session logged out at 4 h, then 7.7 more: all 12.7 since the start count, as in the competition.
    await readPlayer(db, fakeWom([raw(at(-2), 100), raw(at(4), 105), raw(at(10), 112.7)]).client, { bingoId, userId: userIds[0]! }, { now: at(12) });
    expect(progress(bingoId, userIds[0]!)).toEqual({ current: 12, target: 20 });
  });

  it("doesn't count EHB from before the Bingo started", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    await readPlayer(db, fakeWom([raw(at(-20), 50), raw(at(-2), 100), raw(at(10), 110)]).client, { bingoId, userId: userIds[0]! }, { now: at(12) });
    expect(earned(bingoId, userIds[0]!)).toBe(false);
    expect(progress(bingoId, userIds[0]!)).toEqual({ current: 10, target: 20 });
  });
});

describe("Diversification (an Achievement read from boss kill counts)", () => {
  const BOSSES = ["vorkath", "zulrah", "cerberus", "kraken", "scorpia", "callisto", "vetion", "venenatis", "obor", "bryophyta", "sarachnis", "scurrius"];
  // A snapshot with the given kill count at each boss (-1: below the hiscores' minimum, as WOM sends it).
  const withKills = (createdAt: Date, kills: Record<string, number>) => ({
    createdAt: createdAt.toISOString(),
    data: {
      bosses: Object.fromEntries(BOSSES.map((b) => [b, { kills: kills[b] ?? 50 }])),
      activities: { clue_scrolls_all: { score: 0 } },
      computed: { ehb: { value: 0 }, ehp: { value: 0 } },
    },
  });
  const plusOneAt = (n: number) => Object.fromEntries(BOSSES.slice(0, n).map((b) => [b, 51]));
  const earned = (bingoId: string, userId: string) =>
    db
      .select()
      .from(schema.achievementEarned)
      .all()
      .some((e) => e.bingoId === bingoId && e.userId === userId && e.achievementKey === "diversification");

  it("is earned at 10 different bosses killed at least once since the Bingo started", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    await readPlayer(db, fakeWom([withKills(at(-2), {}), withKills(at(12), plusOneAt(9))]).client, { bingoId, userId: userIds[0]! }, { now: at(13) });
    expect(earned(bingoId, userIds[0]!)).toBe(false);

    await readPlayer(db, fakeWom([withKills(at(12), plusOneAt(9)), withKills(at(16), plusOneAt(10))]).client, { bingoId, userId: userIds[0]! }, { now: at(17) });
    expect(earned(bingoId, userIds[0]!)).toBe(true);
  });

  it("counts kills from the start: a session running across the start counts", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    // Five bosses in a session logged out at 4 h, five more by 12 h.
    await readPlayer(db, fakeWom([withKills(at(-2), {}), withKills(at(4), plusOneAt(5)), withKills(at(12), plusOneAt(10))]).client, { bingoId, userId: userIds[0]! }, { now: at(13) });
    expect(earned(bingoId, userIds[0]!)).toBe(true);
  });

  it("counts many kills at one boss as one boss", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    await readPlayer(db, fakeWom([withKills(at(-2), {}), withKills(at(12), { ...plusOneAt(9), vorkath: 500 })]).client, { bingoId, userId: userIds[0]! }, { now: at(13) });
    expect(earned(bingoId, userIds[0]!)).toBe(false);
  });

  it("counts reaching a boss's hiscores minimum as a kill there", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    const unranked = Object.fromEntries(BOSSES.map((b) => [b, -1]));
    const ranked = Object.fromEntries(BOSSES.slice(0, 10).map((b) => [b, 5]));
    await readPlayer(db, fakeWom([withKills(at(-2), unranked), withKills(at(12), { ...unranked, ...ranked })]).client, { bingoId, userId: userIds[0]! }, { now: at(13) });
    expect(earned(bingoId, userIds[0]!)).toBe(true);
  });

  it("doesn't count kills from before the Bingo started", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    await readPlayer(db, fakeWom([withKills(at(-20), {}), withKills(at(-2), plusOneAt(12)), withKills(at(12), plusOneAt(12))]).client, { bingoId, userId: userIds[0]! }, { now: at(13) });
    expect(earned(bingoId, userIds[0]!)).toBe(false);
  });
});

describe("Skiller (an Achievement read from EHP)", () => {
  // raw() only sets EHB; this one sets EHP.
  const withEhp = (createdAt: Date, ehp: number) => ({
    createdAt: createdAt.toISOString(),
    data: { bosses: {}, activities: { clue_scrolls_all: { score: 0 } }, computed: { ehb: { value: 0 }, ehp: { value: ehp } } },
  });
  const earned = (bingoId: string, userId: string) =>
    db
      .select()
      .from(schema.achievementEarned)
      .all()
      .some((e) => e.bingoId === bingoId && e.userId === userId && e.achievementKey === "skiller");

  it("is earned at 3 EHP gained since the Bingo started, not before", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    await readPlayer(db, fakeWom([withEhp(at(-2), 500), withEhp(at(12), 502.9)]).client, { bingoId, userId: userIds[0]! }, { now: at(13) });
    expect(earned(bingoId, userIds[0]!)).toBe(false);

    await readPlayer(db, fakeWom([withEhp(at(12), 502.9), withEhp(at(16), 503)]).client, { bingoId, userId: userIds[0]! }, { now: at(17) });
    expect(earned(bingoId, userIds[0]!)).toBe(true);
  });

  it("doesn't count EHP from before the Bingo started", async () => {
    const { bingoId, userIds } = seed();
    db.transaction((tx) => achievementService.initializeAchievementSettings(tx, bingoId, START));
    await readPlayer(db, fakeWom([withEhp(at(-20), 490), withEhp(at(-2), 500), withEhp(at(12), 501)]).client, { bingoId, userId: userIds[0]! }, { now: at(13) });
    expect(earned(bingoId, userIds[0]!)).toBe(false);
  });
});

describe("gainsOf", () => {
  const snap = (hours: number, ehb: number | null, clues: number | null = 0): WomSnapshot => ({ at: at(hours), bossKills: {}, bossEhb: {}, ehb, ehp: 0, clues });

  it("measures from the last snapshot at or before the start", () => {
    expect(gainsOf([snap(-10, 1), snap(-1, 2, 3), snap(5, 7, 10)], START, null)).toEqual({ ehb: 5, ehp: 0, clues: 7, asOf: at(5).toISOString() });
  });

  it("falls back to the first snapshot during the Bingo, so gains are never overstated", () => {
    expect(gainsOf([snap(2, 3), snap(5, 7)], START, null)?.ehb).toBe(4);
  });

  it("stops at the Bingo's end", () => {
    expect(gainsOf([snap(-1, 0), snap(5, 7), snap(50, 20)], START, at(48))).toMatchObject({ ehb: 7, asOf: at(5).toISOString() });
  });

  it("counts a clue count below the hiscores' minimum as 0", () => {
    expect(gainsOf([snap(-1, 0, null), snap(5, 0, 6)], START, null)?.clues).toBe(6);
  });

  it("is null with no snapshot by the end", () => {
    expect(gainsOf([snap(50, 1)], START, at(48))).toBeNull();
  });
});

describe("WomReadQueue", () => {
  // A queue whose clock only moves when it sleeps, recording each wait.
  function pacedQueue(client: WomClient, perMinute?: number) {
    let clock = at(5).getTime();
    const waits: number[] = [];
    const queue = new WomReadQueue(db, client, {
      perMinute,
      now: () => new Date(clock),
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    });
    return { queue, waits };
  }

  it("counts each page as a request and spaces them within the limit", async () => {
    const { bingoId, userIds } = seed({ players: 2 });
    // 150 snapshots: two pages for each Player.
    const wom = fakeWom(Array.from({ length: 150 }, (_, i) => raw(new Date(at(-1).getTime() + i * 60_000), i)));
    const { queue, waits } = pacedQueue(wom.client, 20);
    for (const userId of userIds) queue.add({ bingoId, userId });
    await queue.whenIdle();
    expect(wom.fetchImpl).toHaveBeenCalledTimes(4);
    // The first request goes at once; each after it waits 3 s (20 a minute).
    expect(waits).toEqual([3000, 3000, 3000]);
  });

  it("paces under WOM's limit by default, leaving room for jitter and other requests on the same key", async () => {
    const { bingoId, userIds } = seed({ players: 2 });
    const { queue, waits } = pacedQueue(fakeWom([raw(at(1), 1)]).client);
    for (const userId of userIds) queue.add({ bingoId, userId });
    await queue.whenIdle();
    // 16 a minute of WOM's 20.
    expect(waits).toEqual([3750]);
  });

  it("paces under the higher limit an API key gets", async () => {
    const { bingoId, userIds } = seed({ players: 2 });
    const wom = fakeWom([raw(at(1), 1)]);
    const { queue, waits } = pacedQueue(new WomClient(wom.fetchImpl as unknown as typeof fetch, "key"));
    for (const userId of userIds) queue.add({ bingoId, userId });
    await queue.whenIdle();
    // 80 a minute of its 100.
    expect(waits).toEqual([750]);
  });

  it("drops a Player who is already queued", async () => {
    const { bingoId, userIds } = seed();
    const wom = fakeWom([raw(at(1), 1)]);
    const { queue } = pacedQueue(wom.client, 20);
    expect(queue.add({ bingoId, userId: userIds[0]! })).toBe(true);
    expect(queue.add({ bingoId, userId: userIds[0]! })).toBe(false);
    await queue.whenIdle();
    expect(wom.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sends an update job as one paced request asking WOM to update the Player, separately from their read", async () => {
    const { bingoId, userIds } = seed();
    const wom = fakeWom([raw(at(1), 1)]);
    const { queue, waits } = pacedQueue(wom.client, 20);
    expect(queue.add({ bingoId, userId: userIds[0]!, kind: "update" })).toBe(true);
    expect(queue.add({ bingoId, userId: userIds[0]! })).toBe(true);
    expect(queue.add({ bingoId, userId: userIds[0]!, kind: "update" })).toBe(false);
    await queue.whenIdle();
    const [[updateUrl, updateInit], [readUrl, readInit]] = wom.fetchImpl.mock.calls;
    expect(String(updateUrl)).toBe("https://api.wiseoldman.net/v2/players/Player%200");
    expect(updateInit?.method).toBe("POST");
    expect(new URL(String(readUrl)).pathname).toBe("/v2/players/Player%200/snapshots");
    expect(readInit?.method).toBe("GET");
    expect(waits).toEqual([3000]);
  });

  it("holds off after a 429, then retries the same Player", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(5));
    try {
      const { bingoId, userIds } = seed();
      let limited = true;
      const fetchImpl = vi.fn(async () => {
        if (limited) {
          limited = false;
          return new Response("", { status: 429, headers: { "retry-after": "30" } });
        }
        return new Response(JSON.stringify([raw(at(1), 1)]));
      });
      const client = new WomClient(fetchImpl as unknown as typeof fetch, null);
      const waits: number[] = [];
      const queue = new WomReadQueue(db, client, {
        perMinute: 20,
        sleep: async (ms) => {
          waits.push(ms);
          vi.setSystemTime(Date.now() + ms);
        },
      });
      queue.add({ bingoId, userId: userIds[0]! });
      await queue.whenIdle();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(waits).toContain(30_000);
      expect(stored(bingoId)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("queueDueWomUpdates", () => {
  const withCompetition = { womEnabled: true, womGroupId: "123", womGroupVerificationCode: "code", womCompetitionId: 555 };
  const queued = (queue: WomReadQueue) => (queue.add as ReturnType<typeof vi.fn>).mock.calls.map(([job]) => job);

  it("queues an update of every Player once, at start + 6h, and records it", () => {
    const { bingoId, userIds } = seed({ players: 3, bingo: withCompetition });
    const queue = { add: vi.fn(() => true) } as unknown as WomReadQueue;
    queueDueWomUpdates(db, queue, at(5.9));
    expect(queue.add).not.toHaveBeenCalled();

    queueDueWomUpdates(db, queue, at(6));
    expect(queued(queue)).toEqual(expect.arrayContaining(userIds.map((userId) => ({ bingoId, userId, kind: "update" }))));
    expect(queued(queue)).toHaveLength(3);
    const entry = db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "wom.participants_updated")).get()!;
    expect(JSON.parse(entry.details)).toEqual({ players: 3 });

    queueDueWomUpdates(db, queue, at(6.1));
    expect(queued(queue)).toHaveLength(3);
  });

  it("queues nothing for a Bingo without a Wise Old Man competition", () => {
    seed({ players: 2 });
    const queue = { add: vi.fn(() => true) } as unknown as WomReadQueue;
    queueDueWomUpdates(db, queue, at(6));
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe("queueDueReads", () => {
  it("queues every Player of a Live Bingo", () => {
    const { userIds } = seed({ players: 3 });
    const queue = { add: vi.fn(() => true) } as unknown as WomReadQueue;
    queueDueReads(db, queue, at(5));
    expect((queue.add as ReturnType<typeof vi.fn>).mock.calls.map(([job]) => (job as { userId: string }).userId).sort()).toEqual([...userIds].sort());
  });

  it("queues a Finished Bingo's Players only until their final read is done", async () => {
    const { bingoId, userIds } = seed({ stage: "complete", endedAt: at(48), players: 2 });
    await readPlayer(db, fakeWom([raw(at(1), 1)]).client, { bingoId, userId: userIds[0]! }, { now: at(50) });
    const queue = { add: vi.fn(() => true) } as unknown as WomReadQueue;
    queueDueReads(db, queue, at(50));
    expect((queue.add as ReturnType<typeof vi.fn>).mock.calls.map(([job]) => (job as { userId: string }).userId)).toEqual([userIds[1]]);
  });

  it("leaves a Bingo that Finished long ago alone", () => {
    seed({ stage: "complete", endedAt: at(48) });
    const queue = { add: vi.fn(() => true) } as unknown as WomReadQueue;
    queueDueReads(db, queue, at(48 + 24 * 30));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("queues nothing while the site is dormant (SITE_DORMANT), and a re-read says why", () => {
    vi.stubEnv("SITE_DORMANT", "true");
    try {
      // A Finished Bingo still owed its final read: queued at once when not dormant (the test above).
      const { bingoId } = seed({ stage: "complete", endedAt: at(48), players: 2 });
      const queue = { add: vi.fn(() => true) } as unknown as WomReadQueue;
      queueDueReads(db, queue, at(50));
      expect(queue.add).not.toHaveBeenCalled();
      expect(() => rereadBingo(db, bingoId, queue)).toThrow(/resting between bingos/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// Per-boss EHB (for Effort, CONTEXT.md) and the re-read that fills it in on snapshots stored before it was kept.
describe("per-boss EHB and re-reading a Finished Bingo", () => {
  const withBossEhb = (createdAt: Date, vorkathEhb: number) => ({
    createdAt: createdAt.toISOString(),
    data: { bosses: { vorkath: { kills: vorkathEhb * 30, ehb: vorkathEhb }, zulrah: { kills: -1, ehb: -1 } }, computed: { ehb: { value: vorkathEhb } } },
  });
  // A snapshot as an older read stored it: no per-boss EHB.
  const oldRow = (bingoId: string, userId: string, takenAt: Date, bossEhbJson: string | null = null) =>
    db.insert(schema.womSnapshots).values({ bingoId, userId, takenAt, ehb: 1, ehp: 0, clues: 0, bossKillsJson: "{}", bossEhbJson }).run();
  function inlineQueue(client: WomClient) {
    return new WomReadQueue(db, client, { perMinute: 6000, now: () => at(24 * 60), sleep: async () => {} });
  }

  it("stores each boss's EHB with the snapshot, and loads it", async () => {
    const { bingoId, userIds } = seed();
    await readPlayer(db, fakeWom([withBossEhb(at(-2), 1.5), withBossEhb(at(3), 2.25)]).client, { bingoId, userId: userIds[0]! }, { now: at(5) });
    const timeline = loadTimelines(db, bingoId).get(userIds[0]!)!;
    expect(timeline.map((s) => s.bossEhb)).toEqual([{ vorkath: 1.5 }, { vorkath: 2.25 }]);
    expect(timeline.every((s) => s.hasBossEhb)).toBe(true);
  });

  it("loads a snapshot stored without it as having none", () => {
    const { bingoId, userIds } = seed();
    oldRow(bingoId, userIds[0]!, at(1));
    expect(loadTimelines(db, bingoId).get(userIds[0]!)).toMatchObject([{ bossEhb: {}, hasBossEhb: false }]);
  });

  it("fills in per-boss EHB a stored snapshot lacks, leaving a filled one and everything else alone", async () => {
    const { bingoId, userIds } = seed({ stage: "complete", endedAt: at(48) });
    const userId = userIds[0]!;
    oldRow(bingoId, userId, at(-2));
    oldRow(bingoId, userId, at(47), JSON.stringify({ vorkath: 9 }));
    db.insert(schema.womReads).values({ bingoId, userId, rsn: "Player 0", readAt: at(50), readThrough: at(48) }).run();

    const wom = fakeWom([withBossEhb(at(-2), 1), withBossEhb(at(20), 2), withBossEhb(at(47), 3)]);
    const queue = inlineQueue(wom.client);
    expect(rereadBingo(db, bingoId, queue)).toBe(1);
    await queue.whenIdle();

    // Read the whole Bingo again although it was read through its end.
    expect(wom.urls()[0]!.searchParams.get("startDate")).toBe(at(-24).toISOString());
    expect(wom.urls()[0]!.searchParams.get("endDate")).toBe(at(48).toISOString());
    const rows = stored(bingoId).sort((a, b) => a.takenAt.getTime() - b.takenAt.getTime());
    expect(rows.map((r) => [r.takenAt, r.bossEhbJson, r.ehb])).toEqual([
      [at(-2), JSON.stringify({ vorkath: 1 }), 1],
      [at(20), JSON.stringify({ vorkath: 2 }), 2],
      [at(47), JSON.stringify({ vorkath: 9 }), 1],
    ]);
  });

  it("on a Live Bingo, reads a Player from the start again when their first snapshot lacks it, then only from the last one", async () => {
    const { bingoId, userIds } = seed();
    const userId = userIds[0]!;
    oldRow(bingoId, userId, at(-2));
    oldRow(bingoId, userId, at(3));
    db.insert(schema.womReads).values({ bingoId, userId, rsn: "Player 0", readAt: at(4), readThrough: at(4) }).run();
    const wom = fakeWom([withBossEhb(at(-2), 1), withBossEhb(at(3), 2), withBossEhb(at(6), 3)]);

    await readPlayer(db, wom.client, { bingoId, userId }, { now: at(7) });
    expect(wom.urls()[0]!.searchParams.get("startDate")).toBe(at(-24).toISOString());
    expect(stored(bingoId).sort((a, b) => a.takenAt.getTime() - b.takenAt.getTime()).map((r) => r.bossEhbJson)).toEqual([
      JSON.stringify({ vorkath: 1 }),
      JSON.stringify({ vorkath: 2 }),
      JSON.stringify({ vorkath: 3 }),
    ]);

    await readPlayer(db, wom.client, { bingoId, userId }, { now: at(8) });
    expect(wom.urls().at(-1)!.searchParams.get("startDate")).toBe(at(6).toISOString());
  });

  it("still backfills a Player read once since the deploy, whose latest snapshot has it but earlier ones don't", async () => {
    const { bingoId, userIds } = seed();
    const userId = userIds[0]!;
    oldRow(bingoId, userId, at(-2));
    oldRow(bingoId, userId, at(3));
    oldRow(bingoId, userId, at(6), JSON.stringify({ vorkath: 3 }));
    db.insert(schema.womReads).values({ bingoId, userId, rsn: "Player 0", readAt: at(6), readThrough: at(6) }).run();
    const wom = fakeWom([withBossEhb(at(-2), 1), withBossEhb(at(3), 2), withBossEhb(at(6), 3)]);

    await readPlayer(db, wom.client, { bingoId, userId }, { now: at(7) });
    expect(wom.urls()[0]!.searchParams.get("startDate")).toBe(at(-24).toISOString());
    expect(stored(bingoId).every((r) => r.bossEhbJson !== null)).toBe(true);
  });

  it("queues a recently Finished Bingo's Player read through its end when their first snapshot lacks it, and fills it in", async () => {
    const { bingoId, userIds } = seed({ stage: "complete", endedAt: at(48), players: 2 });
    const [lacking, filled] = userIds as [string, string];
    oldRow(bingoId, lacking, at(40));
    oldRow(bingoId, filled, at(40), JSON.stringify({ vorkath: 1 }));
    for (const userId of userIds) db.insert(schema.womReads).values({ bingoId, userId, rsn: "x", readAt: at(50), readThrough: at(48) }).run();
    const queue = { add: vi.fn(() => true) } as unknown as WomReadQueue;
    queueDueReads(db, queue, at(60));
    expect((queue.add as ReturnType<typeof vi.fn>).mock.calls).toEqual([[{ bingoId, userId: lacking }]]);

    const wom = fakeWom([withBossEhb(at(40), 5)]);
    expect(await readPlayer(db, wom.client, { bingoId, userId: lacking }, { now: at(60) })).toBe("read");
    expect(wom.urls()[0]!.searchParams.get("startDate")).toBe(at(-24).toISOString());
    expect(stored(bingoId).find((r) => r.userId === lacking)!.bossEhbJson).toBe(JSON.stringify({ vorkath: 5 }));
  });

  it("re-reads a Bingo that Finished long ago, past the final read's grace period", async () => {
    const { bingoId, userIds } = seed({ stage: "complete", endedAt: at(48) });
    const userId = userIds[0]!;
    oldRow(bingoId, userId, at(1));
    db.insert(schema.womReads).values({ bingoId, userId, rsn: "Player 0", readAt: at(50), readThrough: at(48) }).run();
    const queue = inlineQueue(fakeWom([withBossEhb(at(1), 4)]).client);

    rereadBingo(db, bingoId, queue);
    await queue.whenIdle();
    expect(stored(bingoId)[0]!.bossEhbJson).toBe(JSON.stringify({ vorkath: 4 }));
  });

  it("queues only Players read before, and refuses a Bingo that isn't Finished", () => {
    const finished = seed({ stage: "complete", endedAt: at(48), players: 2 });
    db.insert(schema.womReads).values({ bingoId: finished.bingoId, userId: finished.userIds[1]!, rsn: "Player 1", readAt: at(50), readThrough: at(48) }).run();
    const queue = { add: vi.fn(() => true) } as unknown as WomReadQueue;
    expect(rereadBingo(db, finished.bingoId, queue)).toBe(1);
    expect((queue.add as ReturnType<typeof vi.fn>).mock.calls).toEqual([[{ bingoId: finished.bingoId, userId: finished.userIds[1], kind: "reread" }]]);

    db.update(schema.bingos).set({ stage: "live" }).where(eq(schema.bingos.id, finished.bingoId)).run();
    expect(() => rereadBingo(db, finished.bingoId, queue)).toThrow(/Finished/);
  });
});
