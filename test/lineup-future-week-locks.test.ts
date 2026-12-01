import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db/db.js";
import { lockedNflTeams } from "../src/inseason/kickoffLock.js";

// A lineup for week W+1 asked while week W is in progress must not inherit week W's kickoff locks.
// The lineup verb now re-reads the kickoff state for the ASKED week; this pins the primitive it uses.
test("kickoff locks are per week: week W's started games do not lock week W+1", () => {
  const dir = mkdtempSync(join(tmpdir(), "ff-wklock-"));
  try {
    const db = openDb(join(dir, "t.db"));
    db.exec(`CREATE TABLE IF NOT EXISTS raw_nfl_game (season INT, week INT, game_type TEXT, gameday TEXT, gametime TEXT,
      away_team TEXT, home_team TEXT, away_score INT, home_score INT, result REAL)`);
    const ins = db.prepare("INSERT INTO raw_nfl_game (fetched_at, game_id, season, week, game_type, gameday, gametime, away_team, home_team) VALUES ('2026-11-30',?,?,?,?,?,?,?,?)");
    ins.run("g12", 2026, 12, "REG", "2026-11-26", "13:00", "CHI", "DET");
    ins.run("g13", 2026, 13, "REG", "2026-12-06", "13:00", "JAC", "CHI");
    const now = new Date("2026-11-30T20:00:00-05:00");
    assert.ok(lockedNflTeams(db, 2026, 12, now).has("CHI"));
    assert.equal(lockedNflTeams(db, 2026, 13, now).size, 0);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
