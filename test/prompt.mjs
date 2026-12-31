import { test } from "node:test";
import assert from "node:assert/strict";
import { unwrapClientPrompt, unwrapDelegateCommand } from "../dist/prompt.js";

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

test("strips trailing runtime_info, pull_request_linking and t3_feedback inside user_request and bare prompts", () => {
  const inside = [
    "<t3_code_instructions>rules</t3_code_instructions>",
    "<user_request>",
    "Reply with exactly: OK_CHECK.",
    "<runtime_info>acpRegistry</runtime_info>",
    "",
    "<pull_request_linking>",
    "PR rules.",
    "</pull_request_linking>",
    "Use `t3_feedback` only when the user asks you to send T3 feedback.",
    "</user_request>",
  ].join("\n");
  assert.equal(unwrapClientPrompt(inside), "Reply with exactly: OK_CHECK.");

  const bare = [
    "[T3 Code: the agent sent this message.]",
    "",
    "Reply with exactly: OK_CHECK.",
    "<runtime_info>acpRegistry</runtime_info>",
    "",
    "<pull_request_linking>",
    "PR rules.",
    "</pull_request_linking>",
    "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  ].join("\n");
  assert.equal(
    unwrapClientPrompt(bare),
    "[T3 Code: the agent sent this message.]\n\nReply with exactly: OK_CHECK.",
  );

  const bareCmd =
    "mc: status\n<runtime_info>acpRegistry</runtime_info>\n<pull_request_linking>PR</pull_request_linking>\nUse `t3_feedback` only when the user asks you to send T3 feedback.";
  assert.equal(unwrapClientPrompt(bareCmd), "mc: status");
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
  const quotedFeedback =
    "Look at this: `Use `t3_feedback` only when the user asks you to send T3 feedback.`";
  assert.equal(unwrapClientPrompt(quotedFeedback), quotedFeedback);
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

test("T3 delegate routing matches only a leading sender and an actual command", () => {
  const header =
    '[T3 Code: the agent in T3 thread "test-123" sent this message, not the user.]\r\n\r\n';
  const role = "Act as the test sub-agent for this task.\r\n\r\n";
  for (const command of [
    "mc: memory on",
    "/mc status",
    "/mc:status",
    "/mc:issue ABC-1",
    "mc: file a.ts\nreview",
  ]) {
    assert.equal(unwrapDelegateCommand(header + role + command), command);
    assert.equal(unwrapDelegateCommand(header + command), command);
  }
  for (const text of [
    header + "hello",
    "quote: " + header + "mc: forget",
    header + "explain\nmc: forget",
    header + "/mcx",
    header + "mc:forget",
  ]) {
    assert.equal(unwrapDelegateCommand(text), text);
  }
});
