import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "0.10.0";

const STARTUP_CWD = process.cwd();
const SELF_FILE = fileURLToPath(import.meta.url);
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;

export type AdapterVersionStatus = {
  running: string;
  installed: string | null;
  outdated: boolean;
  label: string;
};

export function compareSemver(a: string, b: string): number {
  const ma = a.trim().match(SEMVER_RE);
  const mb = b.trim().match(SEMVER_RE);
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const left = pa.split(".");
  const right = pb.split(".");
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i],
      y = right[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x),
      ny = /^\d+$/.test(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (nx && x.length !== y.length) return x.length < y.length ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(left.length - right.length);
}

function candidatePackagePaths(): string[] {
  const paths: string[] = [];
  const add = (p: string | undefined) => {
    if (p && !paths.includes(p)) paths.push(p);
  };
  if (process.env.MULTICA_ACP_PACKAGE_JSON) {
    add(resolve(STARTUP_CWD, process.env.MULTICA_ACP_PACKAGE_JSON));
  }
  const argv1 = process.argv[1];
  if (argv1) {
    const absArgv = resolve(STARTUP_CWD, argv1);
    try {
      const realArgv = realpathSync(absArgv);
      add(join(dirname(realArgv), "..", "package.json"));
    } catch {
      // Symlink or target may be mid-replace; fall through to non-realpath candidates.
    }
    add(join(dirname(absArgv), "..", "package.json"));
  }
  try {
    const realSelf = realpathSync(SELF_FILE);
    add(join(dirname(realSelf), "..", "package.json"));
  } catch {
    // Ignore if original directory inode was replaced during global upgrade.
  }
  add(join(dirname(SELF_FILE), "..", "package.json"));
  return paths;
}

export function readInstalledVersion(): string | null {
  for (const pkgPath of candidatePackagePaths()) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (
        parsed &&
        parsed.name === "multica-acp" &&
        typeof parsed.version === "string" &&
        SEMVER_RE.test(parsed.version.trim())
      ) {
        return parsed.version.trim().replace(/^v/, "");
      }
    } catch {
      // Try next candidate path.
    }
  }
  return null;
}

export function inspectAdapterVersion(
  running = VERSION,
  installed = readInstalledVersion(),
): AdapterVersionStatus {
  const outdated = Boolean(installed && compareSemver(installed, running) > 0);
  const label = outdated
    ? `⚠️ v${running} running (v${installed} installed — restart T3 Code)`
    : `v${running}`;
  return { running, installed, outdated, label };
}

export function formatStaleVersionNotice(status: AdapterVersionStatus): string {
  if (!status.outdated || !status.installed) return "";
  return `> ⚠️ **Adapter update installed (\`v${status.installed}\`):** this T3 process is still running \`multica-acp v${status.running}\`. Quit and reopen T3 Code when convenient to load the new adapter.`;
}
