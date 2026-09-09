// Relatórios — ported from the old system's #page-relatorios (Index.html
// filteredReportTasks()/renderReports()/renderReportCharts()/
// taskToCSV()/exportReport()). Same "pure function over the already
// RLS-filtered task list" approach as dashboard.ts — a privileged caller's
// listMyTasks() already returns the whole company's tasks (tasks_select
// policy's is_privileged() clause), so there's no separate report query.

import type { Profile, Task } from "./types";

const TERMINAL_STATUSES = ["Concluída", "Auditada", "Cancelada"];

export interface ReportFilters {
  responsavelId: string; // "" = todos
  status: string; // "" = todos
  from: string; // yyyy-mm-dd, "" = sem limite inferior
  to: string; // yyyy-mm-dd, "" = sem limite superior
}

export const DEFAULT_REPORT_FILTERS: ReportFilters = { responsavelId: "", status: "", from: "", to: "" };

export function applyReportFilters(tasks: Task[], filters: ReportFilters): Task[] {
  const fromTime = filters.from ? new Date(filters.from + "T00:00:00").getTime() : null;
  const toTime = filters.to ? new Date(filters.to + "T23:59:59").getTime() : null;
  return tasks.filter((t) => {
    if (filters.responsavelId && t.responsavel_id !== filters.responsavelId) return false;
    if (filters.status && t.status !== filters.status) return false;
    const createdAt = new Date(t.created_at).getTime();
    if (fromTime !== null && createdAt < fromTime) return false;
    if (toTime !== null && createdAt > toTime) return false;
    return true;
  });
}

export interface ReportStats {
  total: number;
  done: number;
  overdue: number;
  slaPercent: number | null;
  trackedTimeMs: number;
  trackedCount: number;
}

// "Tempo rastreado" means real Cronômetro time — a Tarefa Agendada has
// no Cronômetro at all, so its timer_total_ms is never actual work (it's
// either a flat 0 for routine-generated tasks, or just the wall-clock
// span the record happened to stay open for manually-created ones). An
// earlier version of this substituted the task's esforço (estimativa)
// in in either case, which reads fine in aggregate but is misleading per
// task — a task genuinely finished in 20 minutes could show up as "40h
// rastreadas" purely because its esforço estimate was set to 40h. The
// esforço is already its own column in the export; it never belongs
// under "tracked".
function effectiveTrackedMs(task: Task): number {
  return task.tipo === "Tarefa cronometrada" ? task.timer_total_ms : 0;
}

export function computeReportStats(tasks: Task[]): ReportStats {
  const now = Date.now();
  let done = 0;
  let overdue = 0;
  let completedOnTime = 0;
  let trackedTimeMs = 0;
  let trackedCount = 0;

  for (const task of tasks) {
    const isTerminal = TERMINAL_STATUSES.includes(task.status);
    if (task.status === "Concluída" || task.status === "Auditada") {
      done += 1;
      const completedAt = task.concluido_em ? new Date(task.concluido_em).getTime() : null;
      const dueAt = task.prazo ? new Date(task.prazo).getTime() : null;
      if (!dueAt || !completedAt || completedAt <= dueAt) completedOnTime += 1;
    }
    if (!isTerminal && task.prazo && new Date(task.prazo).getTime() < now) overdue += 1;
    const trackedMs = effectiveTrackedMs(task);
    if (trackedMs > 0) {
      trackedTimeMs += trackedMs;
      trackedCount += 1;
    }
  }

  return {
    total: tasks.length,
    done,
    overdue,
    slaPercent: done > 0 ? Math.round((completedOnTime / done) * 100) : null,
    trackedTimeMs,
    trackedCount,
  };
}

export function groupByPriority(tasks: Task[]): { priority: string; count: number }[] {
  const map = new Map<string, number>();
  for (const t of tasks) map.set(t.prioridade, (map.get(t.prioridade) ?? 0) + 1);
  return Array.from(map.entries()).map(([priority, count]) => ({ priority, count }));
}

export function groupByArea(tasks: Task[]): { area: string; count: number }[] {
  const map = new Map<string, { label: string; count: number }>();
  for (const t of tasks) {
    const rawArea = (t.area || "Sem área").trim().replace(/\s+/g, " ");
    const key = rawArea.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("pt-BR");
    const current = map.get(key);
    if (current) {
      current.count += 1;
      // Prefer a naturally-cased label over legacy values stored in ALL CAPS.
      if (current.label === current.label.toLocaleUpperCase("pt-BR") && rawArea !== rawArea.toLocaleUpperCase("pt-BR")) current.label = rawArea;
    } else {
      map.set(key, { label: formatAreaLabel(rawArea), count: 1 });
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.count - a.count)
    .map(({ label: area, count }) => ({ area, count }));
}

function formatAreaLabel(value: string): string {
  const acronyms = new Set(["rh", "ti", "nf"]);
  return value
    .toLocaleLowerCase("pt-BR")
    .split(/([\s/-]+)/)
    .map((part) => {
      if (!part || /^[\s/-]+$/.test(part)) return part;
      if (acronyms.has(part)) return part.toLocaleUpperCase("pt-BR");
      return part.charAt(0).toLocaleUpperCase("pt-BR") + part.slice(1);
    })
    .join("");
}

export function formatTrackedTime(ms: number): string {
  const totalMinutes = Math.round(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h${String(minutes).padStart(2, "0")}`;
}

function csvEscape(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

export function tasksToCSV(tasks: Task[], profileById: Map<string, Profile>): string {
  const header = ["Código", "Título", "Área", "Responsável", "Status", "Prioridade", "Risco", "Prazo", "Concluído em", "Esforço (h)", "Tempo rastreado (h)"];
  const rows = tasks.map((t) => [
    t.code ?? "",
    t.titulo,
    t.area,
    profileById.get(t.responsavel_id)?.full_name ?? "",
    t.status,
    t.prioridade,
    t.risco,
    t.prazo ?? "",
    t.concluido_em ?? "",
    String(t.estimativa),
    (effectiveTrackedMs(t) / 3600000).toFixed(2),
  ]);
  return [header, ...rows].map((row) => row.map(csvEscape).join(",")).join("\n");
}
