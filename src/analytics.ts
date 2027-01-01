import { taskUsage, type API } from "./api.js";
type Rows = Awaited<ReturnType<typeof taskUsage>>;
type Task = { task_id: string; agent_id: string };
function empty() {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  };
}
function add(target: ReturnType<typeof empty>, row: Rows[number]) {
  target.input_tokens += row.input_tokens;
  target.output_tokens += row.output_tokens;
  target.cache_read_tokens += row.cache_read_tokens;
  target.cache_write_tokens += row.cache_write_tokens;
}
export function totals(rows: Rows) {
  if (!rows.length) return null;
  const result = empty();
  for (const row of rows) add(result, row);
  return result;
}
export async function usagePage(api: API, tasks: Task[], signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const results = new Map<string, Rows>();
  const queue = tasks.values();
  async function worker() {
    for (const { task_id } of queue) {
      signal.throwIfAborted();
      if (deadline.aborted) return;
      try {
        results.set(task_id, await taskUsage(api, task_id, deadline));
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, tasks.length) }, worker));
  signal.throwIfAborted();
  const agents = new Map<string, ReturnType<typeof empty>>();
  const models = new Map<string, ReturnType<typeof empty>>();
  const all = empty();
  const coverage = tasks.map(({ task_id, agent_id }) => {
    const rows = results.get(task_id);
    for (const row of rows ?? []) {
      const agent = agents.get(agent_id) ?? empty();
      const model = models.get(row.model) ?? empty();
      add(agent, row);
      add(model, row);
      add(all, row);
      agents.set(agent_id, agent);
      models.set(row.model, model);
    }
    return {
      task_id,
      agent_id,
      status: !rows ? "unavailable" : rows.length ? "reported" : "unreported",
    };
  });
  return {
    tasks: coverage,
    page_totals: agents.size ? all : null,
    by_agent: Array.from(agents, ([agent_id, counts]) => ({
      agent_id,
      ...counts,
    })),
    by_model: Array.from(models, ([model, counts]) => ({ model, ...counts })),
  };
}
