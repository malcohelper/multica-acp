import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import { CHAT_COMMANDS, ISSUE_COMMANDS } from "../src/commands.ts";

const read = (file) =>
  readFileSync(new URL("../" + file, import.meta.url), "utf8");
const { version } = JSON.parse(read("package.json"));
const escape = (s) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Keep the public tool descriptions in one place. Accept only text and code spans.
function toolCatalog() {
  const groups = [];
  const names = new Set();
  for (const block of read("README.md").split("<details>")) {
    const [body] = block.split("</details>");
    const rows = [...body.matchAll(/^\| `(multica_\w+)` \| (.+) \|$/gm)];
    if (!rows.length) continue;
    const title = body.match(/<summary>(.+)<\/summary>/)[1];
    const items = rows.map(([, name, description]) => {
      if (names.has(name)) throw Error("Duplicate MCP tool " + name);
      names.add(name);
      const text = escape(description).replace(/`([^`]+)`/g, "<code>$1</code>");
      return `<div class="tool"><code>${name}</code><p>${text}</p></div>`;
    });
    groups.push(
      `<details><summary>${escape(title)} <small>${items.length}</small></summary>${items.join("")}</details>`,
    );
  }
  if (!names.size) throw Error("Check the MCP reference in README.md");
  return { html: groups.join(""), count: names.size };
}

function commandCatalog() {
  const entries = new Map();
  for (const [mode, commands] of [
    ["Chat", CHAT_COMMANDS],
    ["Issue", ISSUE_COMMANDS],
  ]) {
    for (const { name, description, input } of commands) {
      if (!entries.has(name)) entries.set(name, []);
      const args = input ? ` <code>${escape(input.hint)}</code>` : "";
      entries
        .get(name)
        .push(
          `<div><strong>${mode}</strong> · ${escape(description)}${args}</div>`,
        );
    }
  }
  const html = Array.from(
    entries,
    ([name, meaning]) =>
      `<tr><td><code>/${escape(name)}</code></td><td>${meaning.join("")}</td></tr>`,
  ).join("");
  return { html, count: entries.size };
}

export default defineConfig({
  plugins: [
    {
      name: "adapter-reference",
      transformIndexHtml(html) {
        const tools = toolCatalog();
        const commands = commandCatalog();
        return html
          .replaceAll("__ADAPTER_VERSION__", version)
          .replaceAll("__TOOLS__", String(tools.count))
          .replaceAll("__COMMANDS__", String(commands.count))
          .replace("__TOOL_CATALOG__", () => tools.html)
          .replace("__COMMAND_ROWS__", () => commands.html);
      },
    },
  ],
});
