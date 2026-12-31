// Keep remote names, titles and local filenames inside a single Markdown cell.
export function cell(value: unknown) {
  return String(value ?? "—")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\|`*_<>[\]]/g, "\\$&");
}

export function table(headers: string[], rows: unknown[][]) {
  const row = (values: unknown[]) => "| " + values.map(cell).join(" | ") + " |";
  return [row(headers), row(headers.map(() => "---")), ...rows.map(row)].join(
    "\n",
  );
}

export function metrics(title: string, rows: unknown[][]) {
  return "### " + title + "\n\n" + table(["Metric", "Value"], rows);
}

export function tokenRows(
  input: number,
  output: number,
  read: number,
  write: number,
) {
  return [
    ["Input", input],
    ["Output", output],
    ["Input + output", input + output],
    ["Cache read", read],
    ["Cache write", write],
  ].map(([label, n]) => [label, n.toLocaleString("en-US")]);
}
