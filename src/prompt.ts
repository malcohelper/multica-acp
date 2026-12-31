const ENVELOPE_BLOCKS = [
  /<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/g,
  /<runtime_info>[\s\S]*?<\/runtime_info>/g,
  /<pull_request_linking>[\s\S]*?<\/pull_request_linking>/g,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g,
  /Use `t3_feedback` only when the user asks you to send T3 feedback\./g,
];

const TRAILING_T3_BLOCK =
  /\s*(?:<runtime_info>[\s\S]*?<\/runtime_info>|<pull_request_linking>[\s\S]*?<\/pull_request_linking>|<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>|<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>|Use `t3_feedback` only when the user asks you to send T3 feedback\.)\s*$/;

const LEADING_T3_BLOCK =
  /^\s*<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*/;

function stripTrailingT3Blocks(text: string): string {
  let out = text;
  // Require the string to end with a known unquoted T3 suffix block so prose
  // that quotes these tags in the middle (or inside backticks) stays intact.
  for (;;) {
    const next = out.replace(TRAILING_T3_BLOCK, "");
    if (next === out) break;
    // Never turn a standalone prompt into an empty string by stripping.
    if (!next.trim()) return out;
    out = next;
  }
  return out.trim();
}

/**
 * Strip T3 Code's local-harness prompt envelope before forwarding to a remote
 * Multica agent that has no T3 tools. Handles both `<user_request>`-wrapped
 * envelopes and trailing `<runtime_info>` / `<pull_request_linking>` /
 * `t3_feedback` blocks placed after the user text. Leaves ordinary prompts
 * (including ones that quote tags inside prose) untouched.
 */
export function unwrapClientPrompt(
  raw: string,
  keep = process.env.MULTICA_ACP_KEEP_CLIENT_ENVELOPE === "1",
): string {
  if (keep) return raw;
  const requests = [
    ...raw.matchAll(/<user_request>\r?\n?([\s\S]*?)\r?\n?<\/user_request>/g),
  ];
  if (requests.length === 1) {
    const match = requests[0];
    let outside =
      raw.slice(0, match.index) +
      raw.slice((match.index ?? 0) + match[0].length);
    const hadEnvelope =
      /<(?:t3_code_instructions|runtime_info|pull_request_linking)>/.test(
        outside,
      );
    if (hadEnvelope) {
      for (const re of ENVELOPE_BLOCKS) outside = outside.replace(re, "");
      if (outside.trim().length === 0) {
        return stripTrailingT3Blocks(match[1].trim());
      }
    }
  }
  // Handle T3 trailing blocks placed directly after user text (no wrapper).
  const stripped = stripTrailingT3Blocks(raw);
  if (stripped !== raw.trim()) {
    const withoutLead = stripped.replace(LEADING_T3_BLOCK, "").trim();
    return withoutLead || stripped;
  }
  return raw;
}

// Keep sender attribution on ordinary chat. Match only the T3-generated
// header and optional role line directly before a command.
const DELEGATE_COMMAND =
  /^\[T3 Code: the agent in T3 thread "[^"\r\n]+" sent this message, not the user\.\]\r?\n(?:[ \t]*\r?\n)*(?:Act as the [\w-]+ sub-agent for this task\.\r?\n(?:[ \t]*\r?\n)*)?(?=(?:mc:|\/mc(?::[a-z]+)?)(?:\s|$))/;

export function unwrapDelegateCommand(text: string): string {
  return process.env.MULTICA_ACP_KEEP_CLIENT_ENVELOPE === "1"
    ? text
    : text.replace(DELEGATE_COMMAND, "");
}
