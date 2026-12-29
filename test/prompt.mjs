import { test } from "node:test";
import assert from "node:assert/strict";
import { unwrapClientPrompt } from "../dist/prompt.js";

test("unwraps full T3 Code prompt envelope and keeps only user request", () => {
  const wrapped = [
    "<t3_code_instructions>",
    "## T3 Code interaction mode: Default",
    "Lots of local harness rules.",
    "</t3_code_instructions>",
    "",
    "<user_request>",
    "mc: status",
    "</user_request>",
    "<runtime_info>Running in acpRegistry.</runtime_info>",
    "",
    "<pull_request_linking>",
    "PR rules here.",
    "</pull_request_linking>",
    "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  ].join("\n");
  assert.equal(unwrapClientPrompt(wrapped), "mc: status");
});

test("unwraps follow-up runtime_info envelope without t3_code_instructions", () => {
  const wrapped =
    "<user_request>\nFix login bug\n</user_request><runtime_info>acpRegistry</runtime_info>";
  assert.equal(unwrapClientPrompt(wrapped), "Fix login bug");
});

test("leaves ordinary prompts and quoted envelopes untouched", () => {
  const plain = "Reply only OK";
  assert.equal(unwrapClientPrompt(plain), plain);
  const quoted =
    "Why does this appear? <t3_code_instructions>hi</t3_code_instructions><user_request>test</user_request>";
  assert.equal(unwrapClientPrompt(quoted), quoted);
  const bareTag = "Explain <user_request>foo</user_request> in XML.";
  assert.equal(unwrapClientPrompt(bareTag), bareTag);
});

test("respects MULTICA_ACP_KEEP_CLIENT_ENVELOPE=1 opt-out", () => {
  const wrapped =
    "<t3_code_instructions>x</t3_code_instructions><user_request>hello</user_request>";
  const prev = process.env.MULTICA_ACP_KEEP_CLIENT_ENVELOPE;
  process.env.MULTICA_ACP_KEEP_CLIENT_ENVELOPE = "1";
  try {
    assert.equal(unwrapClientPrompt(wrapped), wrapped);
  } finally {
    if (prev === undefined) delete process.env.MULTICA_ACP_KEEP_CLIENT_ENVELOPE;
    else process.env.MULTICA_ACP_KEEP_CLIENT_ENVELOPE = prev;
  }
});
