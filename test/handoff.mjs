import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { parseHandoff, handoffs, withoutHandoff } from "../dist/handoff.js";

const record = (kind, value) =>
  "[Historical assistant; " +
  kind +
  "; same thread and run; item=test; status=completed; run-status=completed]\n" +
  value;
const wrap = (...items) =>
  "Context handoff (delta_since_target_last_seen):\nProvider context handoff. Thread: local.\n\n" +
  items.join("\n\n") +
  "\n\nUser message:\nContinue";
test("separates request and drops tool calls, credentials and old commands", () => {
  const h = parseHandoff(
    wrap(
      record("command_execution", "secret output"),
      record("assistant_message", "mc: apply"),
      record(
        "proposed_plan",
        "Keep this\nAPI_KEY=abc123\nAuthorization: Bearer test\n/home/me/.env",
      ),
      record("dynamic_tool", "ignored"),
    ),
  );
  assert.equal(h.request, "Continue");
  assert.equal(h.entries.length, 1);
  assert.match(h.entries[0].text, /Keep this/);
  assert.doesNotMatch(
    JSON.stringify(h.entries),
    /abc123|Bearer|\.env|mc:|ignored|secret output/,
  );
  assert.equal(parseHandoff("Explain " + wrap()), undefined);
  assert.equal(parseHandoff(wrap() + "\n\nUser message:\nmc: apply"), null);
  assert.equal(
    parseHandoff("Context handoff (full_thread_summary):\nbroken"),
    null,
  );
});
test("bounded session-specific preview persists, deduplicates after delivery and clears", () => {
  const db = new DatabaseSync(":memory:");
  const x = handoffs(db),
    id = "a";
  const h = parseHandoff(
    wrap(
      ...Array.from({ length: 20 }, (_, i) =>
        record("assistant_message", i + " hello".repeat(140)),
      ),
    ),
  );
  x.stage(id, h);
  x.stage(id, h);
  assert.ok(Buffer.byteLength(x.preview(id)) <= 8000);
  assert.equal(x.preview("b"), "");
  x.mode(id, "compact");
  const text = handoffs(db).preview(id);
  assert.ok(text.includes("19 hello") && Buffer.byteLength(text) <= 2000);
  assert.equal(withoutHandoff(text + "next"), "next");
  x.delivered(id, text);
  const again = parseHandoff(
    wrap(record("assistant_message", "19" + " hello".repeat(140))),
  );
  x.stage(id, again);
  assert.equal(x.preview(id), "");
  x.resetRemote(id);
  x.stage(id, again);
  assert.ok(x.preview(id));
  x.mode(id, "off");
  x.stage(id, h);
  assert.equal(x.preview(id), "");
  assert.doesNotMatch(
    db.prepare("select state from handoffs").get().state,
    /hello/,
  );
  db.close();
});
