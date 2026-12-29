import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { sessionMemory, displayPrompt } from "../dist/memory.js";

test("bounded, isolated recovery strips metadata and forget clears only this session", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE transcript(session TEXT); INSERT INTO transcript VALUES ('a'),('b')",
  );
  const m = sessionMemory(db);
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
  const m = sessionMemory(db, true);
  m.remember("new", "first", "OK");
  assert.equal(sessionMemory(db, true).read("new").turns.length, 1);
  m.clear("new", false);
  m.clear("forgotten", true);
  const reopened = sessionMemory(db, true);
  for (const id of ["new", "forgotten"]) {
    reopened.remember(id, "hidden", "hidden");
    assert.equal(reopened.status(id), "memory off");
    assert.deepEqual(reopened.read(id).turns, []);
  }
  const disabled = sessionMemory(db, false);
  assert.equal(disabled.status("fresh"), "memory off");
  disabled.enable("fresh");
  assert.equal(disabled.read("fresh").enabled, true);
  db.close();
});
