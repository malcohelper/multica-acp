const ENVELOPE_BLOCKS = [
  /<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/g,
  /<runtime_info>[\s\S]*?<\/runtime_info>/g,
  /<pull_request_linking>[\s\S]*?<\/pull_request_linking>/g,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g,
  /Use `t3_feedback` only when the user asks you to send T3 feedback\./g,
];

/**
 * Strip T3 Code's outer local-harness prompt envelope before forwarding to a
 * remote Multica agent that has no T3 tools. Leaves ordinary prompts (including
 * ones that merely quote `<user_request>`) completely untouched.
 */
export function unwrapClientPrompt(raw: string): string {
  if (process.env.MULTICA_ACP_KEEP_CLIENT_ENVELOPE === "1") return raw;
  const requests = [
    ...raw.matchAll(/<user_request>\r?\n?([\s\S]*?)\r?\n?<\/user_request>/g),
  ];
  if (requests.length !== 1) return raw;
  const match = requests[0];
  let outside =
    raw.slice(0, match.index) + raw.slice((match.index ?? 0) + match[0].length);
  const hadEnvelope =
    /<(?:t3_code_instructions|runtime_info|pull_request_linking)>/.test(
      outside,
    );
  if (!hadEnvelope) return raw;
  for (const re of ENVELOPE_BLOCKS) outside = outside.replace(re, "");
  if (outside.trim().length > 0) return raw;
  return match[1].trim();
}
