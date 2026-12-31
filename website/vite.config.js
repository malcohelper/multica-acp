import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

export default defineConfig({
  plugins: [{
    name: "adapter-version",
    transformIndexHtml: (html) => html.replaceAll("__ADAPTER_VERSION__", version),
  }],
});
