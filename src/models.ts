import * as acp from "@agentclientprotocol/sdk";
import { API, MulticaError, type Agent, type Workspace } from "./api.js";

export const MODEL_CONFIG_ID = "model";

export type ParsedCliArgs = {
  command: string;
  agent?: string;
  workspace?: string;
};

const COMMANDS_WITH_WORKSPACE = new Set(["agents", "doctor", "setup", "serve"]);
const COMMANDS_WITH_AGENT = new Set(["setup", "serve"]);

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const [command = "serve", ...rest] = argv;
  if (
    ["--version", "--help", "-h", "help"].includes(command) &&
    rest.length === 0
  ) {
    return { command };
  }
  if (!["workspaces", "agents", "doctor", "setup", "serve"].includes(command)) {
    throw new acp.RequestError(-32000, "Invalid command. See --help");
  }
  let agent: string | undefined;
  let workspace: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (
      (flag === "--workspace" || flag === "-w") &&
      COMMANDS_WITH_WORKSPACE.has(command) &&
      value &&
      !value.startsWith("-") &&
      workspace === undefined
    ) {
      workspace = value;
      i++;
      continue;
    }
    if (
      flag === "--agent" &&
      COMMANDS_WITH_AGENT.has(command) &&
      value &&
      !value.startsWith("-") &&
      agent === undefined
    ) {
      agent = value;
      i++;
      continue;
    }
    throw new acp.RequestError(-32000, "Invalid command. See --help");
  }
  return { command, agent, workspace };
}

export function matchWorkspace(
  workspaces: readonly Workspace[],
  query: string,
): Workspace | undefined {
  const exact = workspaces.filter(
    (w) => w.id === query || w.slug === query || w.name === query,
  );
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;
  const lower = query.toLowerCase();
  const ci = workspaces.filter(
    (w) =>
      w.slug?.toLowerCase() === lower || w.name.toLowerCase() === lower,
  );
  return ci.length === 1 ? ci[0] : undefined;
}

export async function resolveWorkspaceId(
  api: API,
  query: string,
): Promise<{ id: string; workspace?: Workspace }> {
  try {
    const list = await api.workspaces();
    const matched = matchWorkspace(list, query);
    if (matched) return { id: matched.id, workspace: matched };
    throw new acp.RequestError(
      -32000,
      "Workspace unavailable or ambiguous. Run multica-acp workspaces",
    );
  } catch (e) {
    if (e instanceof MulticaError && e.status === 404 && /^[\w-]+$/.test(query))
      return { id: query };
    throw e;
  }
}

export function sortAgents(agents: readonly Agent[]): Agent[] {
  return [...agents].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.id.localeCompare(b.id),
  );
}

export function pickDefaultAgent(
  agents: readonly Agent[],
  preferred?: string | false,
): Agent {
  if (preferred) {
    const exact = agents.filter(
      (a) => a.id === preferred || a.name === preferred,
    );
    if (exact.length === 1) return exact[0];
  }
  return (
    agents.find(
      (a) => (a.runtime_availability || "").toLowerCase() === "online",
    ) ?? agents[0]
  );
}

export function buildModelConfigOptions(
  agents: readonly Agent[],
  currentAgent: Agent,
): acp.SessionConfigOption[] {
  const list = agents.some((a) => a.id === currentAgent.id)
    ? agents
    : sortAgents([...agents, currentAgent]);
  return [
    {
      id: MODEL_CONFIG_ID,
      name: "Agent",
      description: "Multica agent in this workspace",
      category: "model",
      type: "select",
      currentValue: currentAgent.id,
      options: list.map((a) => ({
        value: a.id,
        name: a.name,
        ...(a.runtime_availability
          ? { description: a.runtime_availability }
          : {}),
      })),
    },
  ];
}

export function resolveInitialAgent(
  agents: readonly Agent[],
  fallback: Agent,
  requested?: readonly acp.InitialSessionConfigOption[],
): Agent {
  if (!requested?.length) return fallback;
  const seen = new Set<string>();
  let selected = fallback;
  for (const entry of requested) {
    if (seen.has(entry.configId)) {
      throw acp.RequestError.invalidParams(
        `Duplicate configId: ${entry.configId}`,
      );
    }
    seen.add(entry.configId);
    if (entry.configId !== MODEL_CONFIG_ID) continue;
    if ("type" in entry && entry.type === "boolean") continue;
    if (typeof entry.value !== "string") continue;
    const match = agents.find((a) => a.id === entry.value);
    if (match) selected = match;
  }
  return selected;
}
