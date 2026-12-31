import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { sessionMemory, displayPrompt } from "../dist/memory.js";

test("bounded, isolated recovery strips metadata and forget clears only this session", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE transcript(session TEXT); INSERT INTO transcript VALUES ('a'),('b')",
  );
  const m = sessionMemory(db, () => "agent");
  m.enable("a");
  for (let i = 0; i < 7; i++)
    m.remember("a", "question " + i, "x".repeat(2000));
  assert.equal(m.read("a").turns.length, 6);
  assert.equal(m.read("a").turns[0].user, "question 1");
  assert.equal(m.read("a").turns[0].assistant.length, 1000);
  m.remember(
    "a",
    "số 1\n<runtime_info>hidden</runtime_info>",
    "OK\nmodel · input 1 · output 3 · cache read 4 · cache write 5",
  );
  m.prepareRecovery("a");
  assert.doesNotMatch(m.prefix("a"), /hidden|cache read/);
  assert.equal(displayPrompt(m.prefix("a") + "next"), "next");
  assert.equal(m.prefix("b"), "");
  m.clear("a", true);
  assert.equal(m.prefix("a"), "");
  assert.deepEqual(m.read("a").turns, []);
  assert.equal(db.prepare("SELECT session FROM transcript").get().session, "b");
  m.enable("a");
  m.remember("a", "hello", "world");
  m.clear("a", false);
  assert.equal(m.read("a").enabled, false);
  assert.deepEqual(m.read("a").turns, []);
  db.close();
});

test("default recovery saves the first turn and respects persistent opt-outs", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE transcript(session TEXT)");
  const m = sessionMemory(db, () => "agent", true);
  m.remember("new", "first", "OK");
  assert.equal(
    sessionMemory(db, () => "agent", true).read("new").turns.length,
    1,
  );
  m.clear("new", false);
  m.clear("forgotten", true);
  const reopened = sessionMemory(db, () => "agent", true);
  for (const id of ["new", "forgotten"]) {
    reopened.remember(id, "hidden", "hidden");
    assert.equal(reopened.status(id), "memory off");
    assert.deepEqual(reopened.read(id).turns, []);
  }
  const disabled = sessionMemory(db, () => "agent", false);
  assert.equal(disabled.status("fresh"), "memory off");
  disabled.enable("fresh");
  assert.equal(disabled.read("fresh").enabled, true);
  db.close();
});

test("recovery and delivery follow the selected agent across switches and restart", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE transcript(session TEXT)");
  let agent = "A";
  const reopen = () => sessionMemory(db, () => agent, true);
  const m = reopen();
  m.remember("s", "only-A", "answer A");
  m.prepareRecovery("s");
  agent = "B";
  assert.equal(m.prefix("s"), "");
  m.remember("s", "only-B", "answer B");
  m.prepareRecovery("s");
  const next = reopen();
  assert.match(next.prefix("s"), /only-B/);
  assert.doesNotMatch(next.prefix("s"), /only-A/);
  next.delivered("s");
  agent = "A";
  assert.match(next.prefix("s"), /only-A/);
  assert.doesNotMatch(next.prefix("s"), /only-B/);
  agent = "B";
  assert.equal(next.prefix("s"), "");
  next.clear("s", true);
  next.enable("s");
  for (agent of ["A", "B"]) {
    assert.deepEqual(next.read("s").turns, []);
    assert.equal(next.read("s").forgotten, true);
  }
  db.close();
});

test("upgrade preserves session preferences without assigning legacy turns to any agent", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE memory(session TEXT PRIMARY KEY, enabled INTEGER NOT NULL,
    pending INTEGER DEFAULT 0, turns TEXT DEFAULT '[]', forgotten INTEGER DEFAULT 0);
    INSERT INTO memory VALUES('s',1,1,'[{"user":"old","assistant":"unknown"}]',0),
    ('off',0,0,'[]',1)`);
  const m = sessionMemory(db, () => "A", true);
  assert.equal(m.prefix("s"), "");
  assert.equal(m.read("off").enabled, false);
  assert.equal(m.read("off").forgotten, true);
  m.remember("s", "fresh", "new");
  m.prepareRecovery("s");
  assert.match(m.prefix("s"), /fresh/);
  assert.doesNotMatch(m.prefix("s"), /old|unknown/);
  m.clear("s", false);
  assert.equal(
    db.prepare("SELECT turns FROM memory WHERE session='s'").get().turns,
    "[]",
  );
  db.close();
});
