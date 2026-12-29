import { marked } from "marked";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { extname } from "node:path";

function htmlText(source: string) {
  const stack: DefaultTreeAdapterTypes.Node[] = [parse(source)];
  const parts: string[] = [];
  while (stack.length) {
    const node = stack.pop()!;
    if ("value" in node) {
      parts.push(node.value);
      continue;
    }
    if (
      "attrs" in node &&
      ([
        "head",
        "script",
        "style",
        "noscript",
        "template",
        "iframe",
        "svg",
        "object",
      ].includes(node.tagName) ||
        node.attrs.some((a) => a.name === "hidden"))
    )
      continue;
    if (/^(p|br|div|h[1-6]|li|tr|section|article|pre)$/.test(node.nodeName))
      parts.push("\n");
    if ("childNodes" in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--)
        stack.push(node.childNodes[i]);
  }
  return parts
    .join("")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
}

export function preview(path: string, label: string, data: Buffer) {
  const ext = extname(label).toLowerCase();
  const target = path
    .replaceAll("\\", "/")
    .replaceAll("%", "%25")
    .replaceAll("#", "%23")
    .replaceAll("?", "%3F")
    .replaceAll(" ", "%20")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
  const link = "📎 [" + label + "](" + target + ") · " + data.length + " B";
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext))
    return link + "\n\n![" + label + "](" + target + ")";
  if (
    !/^\.(md|markdown|html?|txt|csv|json|xml|log|tsv|js|ts|css|py|sql|yaml|yml)$/.test(
      ext,
    )
  )
    return link;
  const slice = data.subarray(0, 65536);
  if (slice.includes(0)) return link;
  let text = slice.toString("utf8");
  const document = [".md", ".markdown", ".html", ".htm"].includes(ext);
  if (document)
    text = htmlText(
      ext.startsWith(".ht") ? text : marked.parse(text, { async: false }),
    );
  if (!text.trim()) return link;
  const snippet = text.slice(0, 1800).trimEnd();
  if (document) {
    // Quote plain text only. Never activate links or external images in a preview.
    const body = snippet
      .replace(/[\\\x60*_[\]<>~|#&!:]/g, "\\$&")
      .replaceAll("\n", "\n> ");
    return (
      link +
      "\n\n> " +
      body +
      (text.length > 1800 || data.length > slice.length ? " …" : "")
    );
  }
  const fence = String.fromCharCode(96).repeat(
    Math.max(
      3,
      ...Array.from(snippet.matchAll(/\x60+/g), (m) => m[0].length + 1),
    ),
  );
  return (
    link +
    "\n\n" +
    fence +
    "\n" +
    snippet +
    "\n" +
    fence +
    (text.length > 1800 || data.length > slice.length
      ? "\n\nOpen the file above for the rest."
      : "")
  );
}
