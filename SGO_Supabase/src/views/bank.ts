// Conciliação bancária — overview of every account (grouped by empresa),
// one account's month of movements, and the statement import flow. See
// 0048_bank_reconciliation.sql for the data model and bankParsers.ts for
// how each bank's file is read.

import {
  BANKS,
  createBankAccount,
  formatBRL,
  getAccountsOverview,
  getBankAccount,
  getBankModuleStatus,
  getTransferCounterparts,
  importStatement,
  listAccountImports,
  listAccountTransactions,
  listBankAccounts,
  listAccountTitles,
  listEntities,
  listOpenTitlesNear,
  listTitlesForTransactions,
  lockBankModule,
  reconcileTransaction,
  runAutoMatch,
  setAccountErpName,
  setTitleStatus,
  unreconcileTransaction,
  importErpTitles,
  listNameRules,
  saveNameRule,
  deleteNameRule,
  listBankAccess,
  setBankAccess,
  setBankModulePassword,
  setTransactionStatus,
  unlockBankModule,
  type BankAccount,
  type BankAccessRow,
  type BankNameRule,
  type BankAccountOverview,
  type BankModuleStatus,
  type BankStatementImport,
  type BankTransaction,
  type ErpImportResult,
  type ErpTitleRow,
  type FinEntity,
} from "../lib/bank";
import { explainUnmatched, guessErpName, needsPersonCheck, plainName, type MatchHint } from "../lib/bankMatching";
import { FORMAT_LABEL, accountMatches, parseStatementFile, type ParsedStatement } from "../lib/bankParsers";
import type { ParsedErpReport } from "../lib/erpParsers";
import { openFormModal } from "./modal";
import { renderNav } from "./nav";
import { toastError, toastSuccess } from "./toast";

const STATUS_LABEL: Record<BankTransaction["status"], string> = {
  PENDENTE: "Pendente",
  CONCILIADO: "Conciliado",
  TRANSFERENCIA: "Transferência",
  IGNORADO: "Ignorado",
};
const STATUS_BADGE: Record<BankTransaction["status"], string> = {
  PENDENTE: "badge-orange",
  CONCILIADO: "badge-green",
  TRANSFERENCIA: "badge-blue",
  IGNORADO: "badge-gray",
};

const STATUS_PLURAL: Record<BankTransaction["status"], string> = {
  PENDENTE: "Precisam de atenção",
  CONCILIADO: "Bateram",
  TRANSFERENCIA: "Transferências",
  IGNORADO: "Ignorados",
};
const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const STATUS_ICON: Record<BankTransaction["status"], string> = {
  PENDENTE: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  CONCILIADO: svg('<path d="M20 6 9 17l-5-5"/>'),
  TRANSFERENCIA: svg('<path d="M7 4 3 8l4 4"/><path d="M3 8h14"/><path d="m17 20 4-4-4-4"/><path d="M21 16H7"/>'),
  IGNORADO: svg('<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>'),
};
const ICON_WARN = svg('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/>');
const ICON_X = svg('<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>');
const ICON_DOC = svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/>');
const ICON_SEARCH = svg('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>');

const BANK_SHORT: Record<string, string> = { "341": "Itaú", "1": "BB", "237": "Bradesco" };

// Remembered per tab so going into an account and back keeps the month.
let selectedMonth = defaultMonth();
let selectedEntity = "TODAS";

function defaultMonth(): Date {
  // Bank statements are closed after the month ends — on the first days
  // of a month, the month that actually needs work is the previous one.
  const now = new Date();
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  if (now.getDate() <= 10) month.setMonth(month.getMonth() - 1);
  return month;
}

function monthLabel(month: Date): string {
  const label = month.toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function shortBank(bankName: string, bankCode?: string): string {
  return (bankCode && BANK_SHORT[bankCode]) || bankName;
}

function brDate(iso: string | null): string {
  return iso ? iso.slice(0, 10).split("-").reverse().join("/") : "—";
}

function brDateTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function amountClass(value: number): string {
  return value < 0 ? "bank-amount-neg" : value > 0 ? "bank-amount-pos" : "";
}

function treatedPercent(row: { line_count: number; pending_count: number }): number {
  return row.line_count === 0 ? 0 : Math.round(((row.line_count - row.pending_count) / row.line_count) * 100);
}

const ICON_BANK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"/><path d="M5 21V10"/><path d="M19 21V10"/><path d="M9 21V10"/><path d="M15 21V10"/><path d="m2 10 10-6 10 6"/></svg>';
const ICON_IN =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>';
const ICON_OUT =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>';
const ICON_CHECK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>';
const ICON_UPLOAD =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';

const ICON_LOCK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

let moduleStatus: BankModuleStatus | null = null;

// The module has its own password on top of the login (0049) — enforced
// by the database itself, this screen is just the way to type it in.
// Resolves true when the module is open for this login session;
// otherwise renders the lock/setup screen and calls onUnlocked() once
// the person gets through it.
async function bankGate(shell: HTMLDivElement, onUnlocked: () => void): Promise<boolean> {
  try {
    moduleStatus = await getBankModuleStatus();
  } catch (err) {
    shell.innerHTML = `<p class="error">${escapeHtml((err as Error).message)}</p>`;
    return false;
  }
  if (moduleStatus.unlocked) return true;

  const setup = !moduleStatus.configured;
  if (setup && !moduleStatus.can_configure) {
    shell.innerHTML = `
      <div class="bank-lock card">
        <span class="bank-lock-icon">${ICON_LOCK}</span>
        <h1>Conciliação bancária</h1>
        <p>A senha deste módulo ainda não foi definida. Peça ao administrador do SGO para criar a senha.</p>
      </div>`;
    return false;
  }

  shell.innerHTML = `
    <div class="bank-lock card">
      <span class="bank-lock-icon">${ICON_LOCK}</span>
      <h1>Conciliação bancária</h1>
      <p>${setup ? "Primeiro acesso: crie a senha do módulo. Ela vai ser pedida para todos que acessam a Conciliação, uma vez a cada login." : "Área protegida. Informe a senha da Conciliação para continuar."}</p>
      <form id="bank-lock-form" class="task-form">
        <label for="bank-pass">${setup ? "Nova senha (mínimo 6 caracteres)" : "Senha da Conciliação"}</label>
        <input id="bank-pass" type="password" autocomplete="${setup ? "new-password" : "current-password"}" required ${setup ? 'minlength="6"' : ""} />
        ${setup ? `<label for="bank-pass2">Repita a senha</label><input id="bank-pass2" type="password" autocomplete="new-password" required minlength="6" />` : ""}
        <p id="bank-lock-error" class="error" ${moduleStatus.locked_until ? "" : "hidden"}>${moduleStatus.locked_until ? `Muitas tentativas erradas — tente de novo depois das ${new Date(moduleStatus.locked_until).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}.` : ""}</p>
        <button type="submit">${setup ? "Criar senha e entrar" : "Desbloquear"}</button>
      </form>
    </div>`;
  const form = shell.querySelector<HTMLFormElement>("#bank-lock-form")!;
  const errorEl = shell.querySelector<HTMLParagraphElement>("#bank-lock-error")!;
  const passInput = shell.querySelector<HTMLInputElement>("#bank-pass")!;
  passInput.focus();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorEl.hidden = true;
    const password = passInput.value;
    try {
      if (setup) {
        if (password !== shell.querySelector<HTMLInputElement>("#bank-pass2")!.value) throw new Error("As duas senhas não são iguais.");
        await setBankModulePassword("", password);
      } else if (!(await unlockBankModule(password))) {
        throw new Error("Senha incorreta.");
      }
      onUnlocked();
    } catch (err) {
      errorEl.textContent = friendlyError(err);
      errorEl.hidden = false;
      passInput.value = "";
      passInput.focus();
    }
  });
  return false;
}

// RPC errors arrive as "SGO_CODE: mensagem" — show only the message part.
function friendlyError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/^SGO_[A-Z_]+:\s*/, "");
}

async function openChangePasswordModal(): Promise<void> {
  const values = await openFormModal({
    title: "Alterar senha da Conciliação",
    description: "Quem estiver com o módulo aberto em outro computador vai precisar digitar a senha nova.",
    fields: [
      { name: "current", label: "Senha atual", type: "password", required: true },
      { name: "next", label: "Nova senha (mínimo 6 caracteres)", type: "password", required: true },
    ],
    confirmLabel: "Alterar",
  });
  if (!values) return;
  try {
    await setBankModulePassword(values.current, values.next);
    toastSuccess("Senha da Conciliação alterada.");
  } catch (err) {
    toastError(friendlyError(err));
  }
}

// Admin-only: who besides diretoria/auditoria/admin can open the module.
async function openAccessModal(): Promise<void> {
  let rows: BankAccessRow[];
  try {
    rows = await listBankAccess();
  } catch (err) {
    toastError(friendlyError(err));
    return;
  }
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay open";
  overlay.innerHTML = `
    <div class="modal bank-import-modal" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div>
          <h3>Quem pode acessar a Conciliação</h3>
          <p>Diretoria, auditoria e administrador já têm acesso pelo cargo. Marque aqui outras pessoas que também podem entrar. Todos continuam precisando da senha do módulo.</p>
        </div>
        <button type="button" class="modal-close" aria-label="Fechar">&times;</button>
      </div>
      <div class="modal-body">
        <div class="bank-access-list">
          ${rows
            .map(
              (r) => `
            <label class="bank-access-row${r.by_role ? " is-role" : ""}">
              <span><strong>${escapeHtml(r.full_name)}</strong><small>${escapeHtml(r.area || r.role)}</small></span>
              ${
                r.by_role
                  ? `<em>pelo cargo (${escapeHtml(r.role)})</em>`
                  : `<input type="checkbox" data-profile="${r.profile_id}" ${r.granted ? "checked" : ""} />`
              }
            </label>`,
            )
            .join("")}
        </div>
        <div class="modal-footer"><button type="button" class="btn-primary" id="access-close">Fechar</button></div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector(".modal-close")!.addEventListener("click", close);
  overlay.querySelector("#access-close")!.addEventListener("click", close);
  overlay.querySelectorAll<HTMLInputElement>("input[data-profile]").forEach((box) =>
    box.addEventListener("change", async () => {
      const name = rows.find((r) => r.profile_id === box.dataset.profile)?.full_name ?? "";
      try {
        await setBankAccess(box.dataset.profile!, box.checked);
        toastSuccess(box.checked ? `${name} agora pode acessar a Conciliação.` : `${name} não tem mais acesso à Conciliação.`);
      } catch (err) {
        box.checked = !box.checked;
        toastError(friendlyError(err));
      }
    }),
  );
}

async function lockAndLeave(): Promise<void> {
  try {
    await lockBankModule();
  } finally {
    location.hash = "#/dashboard";
  }
}

// ================================================================ overview

export async function renderBankOverview(root: HTMLElement, onOpenAccount: (accountId: string) => void): Promise<void> {
  root.innerHTML = `<div id="nav-mount"></div><div class="app-shell"><p>Carregando...</p></div>`;
  await renderNav(root.querySelector("#nav-mount")!, "bank");
  const shell = root.querySelector<HTMLDivElement>(".app-shell")!;
  if (!(await bankGate(shell, () => void renderBankOverview(root, onOpenAccount)))) return;

  let entities: FinEntity[];
  try {
    entities = await listEntities();
  } catch (err) {
    shell.innerHTML = `<p class="error">Não foi possível carregar a conciliação: ${escapeHtml((err as Error).message)}</p>`;
    return;
  }

  async function renderPage(): Promise<void> {
    let rows: BankAccountOverview[];
    try {
      rows = await getAccountsOverview(selectedMonth);
    } catch (err) {
      shell.innerHTML = `<p class="error">Não foi possível carregar as contas: ${escapeHtml((err as Error).message)}</p>`;
      return;
    }
    const activeRows = rows.filter((r) => r.active);
    const visible = selectedEntity === "TODAS" ? activeRows : activeRows.filter((r) => r.entity_code === selectedEntity);

    const sum = (pick: (r: BankAccountOverview) => number | null) => visible.reduce((total, r) => total + (pick(r) ?? 0), 0);
    const withBalance = visible.filter((r) => r.closing_balance !== null);
    const lines = sum((r) => r.line_count);
    const pending = sum((r) => r.pending_count);
    const transfers = sum((r) => r.transfer_count);
    const titleCount = sum((r) => r.title_count);
    const titlePending = sum((r) => r.title_pending_count);
    const treated = lines === 0 ? 0 : Math.round(((lines - pending) / lines) * 100);
    const missing = visible.filter((r) => r.line_count === 0);

    const groups = entities
      .filter((e) => selectedEntity === "TODAS" || e.code === selectedEntity)
      .map((e) => ({ entity: e, accounts: visible.filter((r) => r.entity_code === e.code) }))
      .filter((g) => g.accounts.length > 0);

    shell.innerHTML = `
      <section class="dashboard-hero bank-hero">
        <div>
          <span class="eyebrow">Financeiro</span>
          <h1 class="dashboard-title">Conciliação bancária</h1>
          <p class="dashboard-subtitle">Extratos de todas as contas num lugar só — transferências entre as empresas são identificadas sozinhas.</p>
        </div>
        <div class="app-header-actions">
          <button type="button" id="lock-btn" class="btn-outline" title="Fechar o módulo neste computador">${ICON_LOCK} Bloquear</button>
          ${moduleStatus?.can_configure ? `<button type="button" id="access-btn" class="btn-outline">Acessos</button><button type="button" id="password-btn" class="btn-outline">Alterar senha</button>` : ""}
          <button type="button" id="new-account-btn" class="btn-outline">+ Conta</button>
          <button type="button" id="automatch-btn" class="btn-outline">Conciliar automaticamente</button>
          <button type="button" id="import-erp-btn" class="btn-primary">${ICON_UPLOAD} Importar contas pagas</button>
          <button type="button" id="import-btn" class="btn-primary">${ICON_UPLOAD} Importar extratos</button>
        </div>
      </section>

      <div class="bank-toolbar">
        <div class="month-nav">
          <button type="button" id="prev-month-btn" class="month-nav-btn" aria-label="Mês anterior">&larr;</button>
          <span class="month-nav-label">${monthLabel(selectedMonth)}</span>
          <button type="button" id="next-month-btn" class="month-nav-btn" aria-label="Próximo mês">&rarr;</button>
        </div>
        <div class="tabs bank-entity-tabs">
          ${["TODAS", ...entities.map((e) => e.code)]
            .map((code) => `<button type="button" class="tab${code === selectedEntity ? " active" : ""}" data-entity="${escapeHtml(code)}">${code === "TODAS" ? "Todas" : escapeHtml(code)}</button>`)
            .join("")}
        </div>
      </div>

      <div class="kpi-grid">
        <article class="kpi-tile tile-blue">
          <span class="kpi-tile-icon">${ICON_BANK}</span>
          <span class="kpi-label">Saldo no fim do mês</span>
          <div class="kpi-value bank-kpi-money">${withBalance.length ? formatBRL(sum((r) => r.closing_balance)) : "—"}</div>
          <div class="kpi-sub">${withBalance.length} de ${visible.length} contas com extrato</div>
        </article>
        <article class="kpi-tile tile-mint">
          <span class="kpi-tile-icon">${ICON_IN}</span>
          <span class="kpi-label">Entradas</span>
          <div class="kpi-value bank-kpi-money">${formatBRL(sum((r) => r.credits))}</div>
          <div class="kpi-sub">sem contar transferências internas</div>
        </article>
        <article class="kpi-tile tile-pink">
          <span class="kpi-tile-icon">${ICON_OUT}</span>
          <span class="kpi-label">Saídas</span>
          <div class="kpi-value bank-kpi-money">${formatBRL(Math.abs(sum((r) => r.debits)))}</div>
          <div class="kpi-sub">sem contar transferências internas</div>
        </article>
        <article class="kpi-tile tile-lavender">
          <span class="kpi-tile-icon">${ICON_CHECK}</span>
          <span class="kpi-label">Banco conciliado</span>
          <div class="kpi-value">${lines ? `${treated}%` : "—"}</div>
          <div class="kpi-sub">${pending} lançamentos pendentes · ${transfers} transferências</div>
        </article>
        <article class="kpi-tile tile-blue">
          <span class="kpi-tile-icon">${ICON_CHECK}</span>
          <span class="kpi-label">Títulos do sistema</span>
          <div class="kpi-value">${titleCount ? `${Math.round(((titleCount - titlePending) / titleCount) * 100)}%` : "—"}</div>
          <div class="kpi-sub">${titleCount ? `${titlePending} de ${titleCount} sem lançamento no banco` : "importe as contas pagas"}</div>
        </article>
      </div>

      ${
        missing.length
          ? `<div class="bank-alert">
              <strong>${missing.length} ${missing.length === 1 ? "conta sem extrato" : "contas sem extrato"} em ${monthLabel(selectedMonth).toLowerCase()}:</strong>
              ${missing.map((r) => `${escapeHtml(r.nickname)} · ${escapeHtml(shortBank(r.bank_name))}`).join(", ")}
            </div>`
          : ""
      }

      ${
        groups.length === 0
          ? `<div class="card bank-empty"><p>Nenhuma conta cadastrada ainda.</p></div>`
          : groups
              .map(
                (g) => `
        <section class="bank-entity-section">
          <header class="bank-entity-header">
            <h2>${escapeHtml(g.entity.code)}</h2>
            <span>${escapeHtml(g.entity.legal_name)} · ${escapeHtml(g.entity.cnpj)}</span>
            <strong class="bank-entity-total">${formatBRL(g.accounts.reduce((t, r) => t + (r.closing_balance ?? 0), 0))}</strong>
          </header>
          <div class="bank-grid">
            ${g.accounts.map(accountCard).join("")}
          </div>
        </section>`,
              )
              .join("")
      }
    `;

    shell.querySelector("#prev-month-btn")!.addEventListener("click", () => {
      selectedMonth = new Date(selectedMonth.getFullYear(), selectedMonth.getMonth() - 1, 1);
      void renderPage();
    });
    shell.querySelector("#next-month-btn")!.addEventListener("click", () => {
      selectedMonth = new Date(selectedMonth.getFullYear(), selectedMonth.getMonth() + 1, 1);
      void renderPage();
    });
    shell.querySelectorAll<HTMLButtonElement>("[data-entity]").forEach((btn) =>
      btn.addEventListener("click", () => {
        selectedEntity = btn.dataset.entity!;
        void renderPage();
      }),
    );
    shell.querySelectorAll<HTMLElement>("[data-account-id]").forEach((card) =>
      card.addEventListener("click", () => onOpenAccount(card.dataset.accountId!)),
    );
    shell.querySelector("#import-btn")!.addEventListener("click", () => void openImportModal(() => void renderPage()));
    shell.querySelector("#new-account-btn")!.addEventListener("click", () => void openNewAccountModal(entities, () => void renderPage()));
    shell.querySelector("#lock-btn")!.addEventListener("click", () => void lockAndLeave());
    shell.querySelector("#import-erp-btn")!.addEventListener("click", () => void openErpImportModal(() => void renderPage()));
    shell.querySelector("#automatch-btn")!.addEventListener("click", async (event) => {
      const btn = event.currentTarget as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "Conciliando...";
      try {
        const end = new Date(selectedMonth.getFullYear(), selectedMonth.getMonth() + 1, 0);
        const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        const result = await runAutoMatch(iso(selectedMonth), iso(end));
        toastSuccess(result.reconciled ? `${result.reconciled} lançamentos conciliados.` : "Nada novo para conciliar automaticamente.");
        await renderPage();
      } catch (err) {
        toastError(friendlyError(err));
        btn.disabled = false;
        btn.textContent = "Conciliar automaticamente";
      }
    });
    shell.querySelector("#password-btn")?.addEventListener("click", () => void openChangePasswordModal());
    shell.querySelector("#access-btn")?.addEventListener("click", () => void openAccessModal());
  }

  await renderPage();
}

function accountCard(r: BankAccountOverview): string {
  const percent = treatedPercent(r);
  const empty = r.line_count === 0;
  return `
    <button type="button" class="bank-card${empty ? " bank-card-empty" : ""}" data-account-id="${r.account_id}">
      <div class="bank-card-top">
        <span class="bank-chip bank-chip-${escapeHtml(r.bank_name.toLowerCase().replace(/\s+/g, "-"))}">${escapeHtml(shortBank(r.bank_name))}</span>
        ${empty ? `<span class="badge badge-red">Sem extrato</span>` : r.pending_count > 0 ? `<span class="badge badge-orange">${r.pending_count} para conferir</span>` : `<span class="badge badge-green">Tudo bateu ✓</span>`}
      </div>
      <h3 class="bank-card-name">${escapeHtml(r.nickname)}</h3>
      <p class="bank-card-account">Ag ${escapeHtml(r.agency)} · CC ${escapeHtml(r.account_number)}</p>
      <div class="bank-card-balance">${formatBRL(r.closing_balance)}</div>
      <div class="bank-card-flow">
        <span class="bank-amount-pos">+ ${formatBRL(r.credits + r.transfers_in)}</span>
        <span class="bank-amount-neg">− ${formatBRL(Math.abs(r.debits + r.transfers_out))}</span>
      </div>
      <div class="bank-progress" title="${percent}% dos lançamentos tratados"><i style="width:${percent}%"></i></div>
      <p class="bank-card-foot">${empty ? "Nenhum lançamento no mês" : `${r.line_count} lançamentos · ${percent}% tratados`}</p>
      ${r.title_count ? `<p class="bank-card-foot ${r.title_pending_count ? "bank-card-warn" : ""}">${r.title_pending_count ? `${r.title_pending_count} títulos do sistema sem banco` : `${r.title_count} títulos do sistema · todos encontrados ✓`}</p>` : ""}
    </button>`;
}

// ============================================================ account page

export async function renderBankAccount(root: HTMLElement, accountId: string, onBack: () => void): Promise<void> {
  root.innerHTML = `<div id="nav-mount"></div><div class="app-shell"><p>Carregando...</p></div>`;
  await renderNav(root.querySelector("#nav-mount")!, "bank");
  const shell = root.querySelector<HTMLDivElement>(".app-shell")!;
  if (!(await bankGate(shell, () => void renderBankAccount(root, accountId, onBack)))) return;

  let account: BankAccount;
  let accounts: BankAccount[];
  let entities: FinEntity[];
  try {
    [account, accounts, entities] = await Promise.all([getBankAccount(accountId), listBankAccounts(), listEntities()]);
  } catch (err) {
    shell.innerHTML = `<p class="error">Não foi possível carregar a conta: ${escapeHtml((err as Error).message)}</p>`;
    return;
  }
  const entity = entities.find((e) => e.id === account.entity_id);
  const accountName = (id: string) => {
    const a = accounts.find((x) => x.id === id);
    if (!a) return "outra conta";
    const e = entities.find((x) => x.id === a.entity_id);
    return `${e && e.code !== entity?.code ? `${e.code} · ` : ""}${a.nickname} · ${shortBank(a.bank_name, a.bank_code)}`;
  };

  let filter: "TODOS" | "CONFERIR" | "ENTRADA" | BankTransaction["status"] = "TODOS";
  let search = "";
  let view: "BANCO" | "SISTEMA" = "BANCO";

  async function renderPage(): Promise<void> {
    let transactions: BankTransaction[];
    let overview: BankAccountOverview | undefined;
    let imports: BankStatementImport[];
    let monthTitles: ErpTitleRow[];
    let rules: BankNameRule[];
    try {
      const [tx, ov, im, mt, nr] = await Promise.all([
        listAccountTransactions(accountId, selectedMonth),
        getAccountsOverview(selectedMonth),
        listAccountImports(accountId),
        listAccountTitles(accountId, selectedMonth),
        listNameRules(),
      ]);
      transactions = tx;
      rules = nr;
      overview = ov.find((r) => r.account_id === accountId);
      imports = im;
      monthTitles = mt;
    } catch (err) {
      shell.innerHTML = `<p class="error">Não foi possível carregar os lançamentos: ${escapeHtml((err as Error).message)}</p>`;
      return;
    }
    const [pairs, linkedTitles] = await Promise.all([
      getTransferCounterparts(transactions.filter((t) => t.transfer_pair_id).map((t) => t.transfer_pair_id!)).catch(() => new Map()),
      listTitlesForTransactions(transactions.map((t) => t.id)).catch(() => [] as ErpTitleRow[]),
    ]);
    const titlesByTx = new Map<string, ErpTitleRow[]>();
    for (const t of linkedTitles) titlesByTx.set(t.bank_transaction_id!, [...(titlesByTx.get(t.bank_transaction_id!) ?? []), t]);
    const openTitles = monthTitles.filter((t) => t.status === "PENDENTE");
    // Matched by amount, but the bank paid a name that shares nothing with
    // the title's — someone has to say if it's the same person.
    const personCheck = new Set(
      transactions.filter((t) => t.status === "CONCILIADO" && needsPersonCheck(t, titlesByTx.get(t.id) ?? [], rules)).map((t) => t.id),
    );
    const ignoredTitles = monthTitles.filter((t) => t.status === "IGNORADO");

    // Running balance follows the bank's own order, before any filtering.
    let running = overview?.opening_balance ?? null;
    const balances = new Map<string, number | null>();
    for (const t of transactions) {
      running = running === null ? null : running + t.amount;
      balances.set(t.id, running === null ? null : Math.round(running * 100) / 100);
    }

    // Only money that left the account needs a title — the team posts paid
    // titles, never received ones — so an unmatched credit is just an
    // "Entrada", not something to fix (0055 counts the same way).
    const isOpenCredit = (t: BankTransaction) => t.status === "PENDENTE" && t.amount > 0;
    const counts = {
      TODOS: transactions.length,
      PENDENTE: transactions.filter((t) => t.status === "PENDENTE" && !isOpenCredit(t)).length,
      ENTRADA: transactions.filter(isOpenCredit).length,
      CONCILIADO: transactions.filter((t) => t.status === "CONCILIADO").length,
      TRANSFERENCIA: transactions.filter((t) => t.status === "TRANSFERENCIA").length,
      IGNORADO: transactions.filter((t) => t.status === "IGNORADO").length,
      CONFERIR: personCheck.size,
    };
    const term = search.trim().toLowerCase();
    const visible = transactions.filter(
      (t) =>
        (filter === "TODOS" ||
          (filter === "CONFERIR"
            ? personCheck.has(t.id)
            : filter === "ENTRADA"
              ? isOpenCredit(t)
              : filter === "PENDENTE"
                ? t.status === "PENDENTE" && !isOpenCredit(t)
                : t.status === filter)) &&
        (!term ||
          `${t.description} ${t.counterparty_name} ${t.counterparty_doc} ${t.amount.toFixed(2).replace(".", ",")} ${(titlesByTx.get(t.id) ?? []).map((x) => x.description).join(" ")}`
            .toLowerCase()
            .includes(term)),
    );

    const percent = counts.TODOS ? Math.round(((counts.TODOS - counts.PENDENTE) / counts.TODOS) * 100) : 0;
    const openTotal = openTitles.reduce((s, t) => s + t.paid_amount, 0);
    const dayLabel = (iso: string) => {
      const label = new Date(`${iso}T12:00:00`).toLocaleDateString("pt-BR", { weekday: "short", day: "2-digit", month: "short" });
      return label.charAt(0).toUpperCase() + label.slice(1).replace(/\./g, "");
    };
    const byDay = new Map<string, BankTransaction[]>();
    for (const t of visible) byDay.set(t.posted_on, [...(byDay.get(t.posted_on) ?? []), t]);

    // Plain-language reading of every line: what happened, and — for
    // what didn't match — the most likely reason (bankMatching hints).
    const { lineHints, titleHints } = explainUnmatched(
      transactions.filter((t) => t.status === "PENDENTE" && !isOpenCredit(t)),
      openTitles.map((t) => ({ ...t, account_id: t.account_id })),
      rules,
    );
    const short = (iso?: string) => (iso ? brDate(iso).slice(0, 5) : "");

    type Verdict = { tone: "ok" | "info" | "warn" | "bad" | "muted"; icon: string; title: string; text: string };
    const pendingVerdict = (t: BankTransaction, hint: MatchHint | undefined): Verdict => {
      const abs = Math.abs(t.amount);
      if (hint?.kind === "PESSOA") {
        return {
          tone: "bad",
          icon: ICON_X,
          title: "Pessoa errada",
          text: `O valor e a data batem com o título "${hint.otherName}", mas o banco pagou outra pessoa. Pagamento feito para a pessoa errada — confira com quem pagou.`,
        };
      }
      if (hint?.kind === "VALOR") {
        const other = hint.otherCount && hint.otherCount > 1 ? `${hint.otherCount} títulos desta pessoa que somam ${formatBRL(hint.otherAmount!)}` : `um título desta pessoa de ${formatBRL(hint.otherAmount!)}`;
        return {
          tone: "warn",
          icon: ICON_WARN,
          title: "Valor diferente",
          text: `No sistema há ${other} (dia ${short(hint.otherDate)}), mas no banco ${t.amount < 0 ? "saiu" : "entrou"} ${formatBRL(abs)}. Diferença de ${formatBRL(Math.abs(hint.difference ?? 0))}.`,
        };
      }
      if (hint?.kind === "DATA") {
        return {
          tone: "warn",
          icon: ICON_WARN,
          title: "Data diferente",
          text: `O valor bate com um título do sistema, mas lá a data é ${short(hint.otherDate)}. Se for o mesmo, clique em "Escolher título".`,
        };
      }
      return {
        tone: "bad",
        icon: ICON_X,
        title: "Não está no sistema",
        text: t.amount < 0
          ? "Saiu dinheiro do banco, mas não existe título no sistema com esse valor. Lance no sistema ou marque como ignorado."
          : "Entrou dinheiro no banco, mas não existe título no sistema com esse valor.",
      };
    };

    const txRow = (t: BankTransaction) => {
      const pair = t.transfer_pair_id ? pairs.get(t.transfer_pair_id) : undefined;
      const linked = titlesByTx.get(t.id) ?? [];
      const name = t.counterparty_name || t.description;
      const meta: string[] = [];
      if (t.counterparty_name) meta.push(escapeHtml(t.description));
      if (t.counterparty_doc) meta.push(escapeHtml(t.counterparty_doc));
      const linkedSum = linked.reduce((sum, x) => sum + x.paid_amount, 0);
      const linkedToggle = linked.length ? ` <button type="button" class="bk-see" data-expand="${t.id}">ver ${linked.length === 1 ? "título" : "títulos"} ▾</button>` : "";

      let v: Verdict;
      if (t.status === "CONCILIADO" && personCheck.has(t.id)) {
        v = {
          tone: "warn",
          icon: ICON_WARN,
          title: "Valor bateu — confira quem recebeu",
          text: `No sistema: ${escapeHtml(linked.map((x) => x.description || x.party).join(" + "))}. No banco, quem recebeu foi ${escapeHtml(t.counterparty_name)}. Está certo?${linkedToggle}`,
        };
      } else if (t.status === "CONCILIADO") {
        v = {
          tone: "ok",
          icon: STATUS_ICON.CONCILIADO,
          title: "Bateu",
          text: linked.length === 1
            ? `Encontrado no sistema com o mesmo valor: ${escapeHtml(linked[0].description || linked[0].party)}.${linkedToggle}`
            : `Bateu com ${linked.length} títulos do sistema que somam ${formatBRL(linkedSum)}.${linkedToggle}`,
        };
      } else if (t.status === "TRANSFERENCIA") {
        v = {
          tone: "info",
          icon: STATUS_ICON.TRANSFERENCIA,
          title: "Transferência entre contas",
          text: `${pair ? `Dinheiro ${t.amount < 0 ? "enviado para" : "recebido de"} ${escapeHtml(accountName(pair.account_id))}. ` : ""}Não é despesa nem receita — só mudou de conta.${linked.length ? ` Também ligado a ${linked.length === 1 ? "1 título" : `${linked.length} títulos`} do sistema.${linkedToggle}` : ""}`,
        };
      } else if (isOpenCredit(t)) {
        v = {
          tone: "info",
          icon: ICON_IN,
          title: "Entrada",
          text: "Dinheiro que entrou na conta. Os recebimentos não são lançados no sistema, então não precisa conferir.",
        };
      } else if (t.status === "IGNORADO") {
        v = { tone: "muted", icon: STATUS_ICON.IGNORADO, title: "Ignorado", text: `Marcado para não conciliar${t.note ? `: ${escapeHtml(t.note)}` : ""}.` };
      } else {
        const p = pendingVerdict(t, lineHints.get(t.id));
        v = { ...p, text: escapeHtml(p.text).replace(/&quot;/g, '"') };
      }

      const actions =
        isOpenCredit(t)
          ? `<button type="button" class="bk-btn bk-btn-ghost" data-match="${t.id}">Ligar título</button>`
          : t.status === "PENDENTE"
          ? `<button type="button" class="bk-btn bk-btn-primary" data-match="${t.id}">Escolher título</button><button type="button" class="bk-btn bk-btn-ghost" data-ignore="${t.id}">Ignorar</button>`
          : personCheck.has(t.id)
            ? `<button type="button" class="bk-btn bk-btn-primary" data-same-person="${t.id}">Está certo</button><button type="button" class="bk-btn bk-btn-danger" data-wrong-person="${t.id}">Pessoa errada</button><button type="button" class="bk-btn bk-btn-ghost" data-unmatch="${t.id}">Desfazer</button>`
          : linked.length
            ? `<button type="button" class="bk-btn bk-btn-ghost" data-unmatch="${t.id}">Desfazer</button>`
            : t.status === "TRANSFERENCIA"
              ? `<button type="button" class="bk-btn bk-btn-ghost" data-match="${t.id}">Ligar título</button><button type="button" class="bk-btn bk-btn-ghost" data-undo="${t.id}">Não é transferência</button>`
              : t.status === "IGNORADO"
                ? `<button type="button" class="bk-btn bk-btn-ghost" data-undo="${t.id}">Desfazer</button>`
                : "";
      return `
        <div class="bk-row bk-tone-${v.tone}${t.status === "PENDENTE" && !isOpenCredit(t) ? " bk-pendente" : ""}${personCheck.has(t.id) ? " bk-conferir" : ""}">
          <span class="bk-icon" title="${escapeHtml(v.title)}">${v.icon}</span>
          <div class="bk-main">
            <div class="bk-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
            <div class="bk-meta">${meta.join(" · ")}</div>
            <div class="bk-verdict"><b>${escapeHtml(v.title)}</b> <span>${v.text}</span></div>
          </div>
          <div class="bk-amount">
            <strong class="${amountClass(t.amount)}">${formatBRL(t.amount)}</strong>
            <small>saldo ${formatBRL(balances.get(t.id) ?? null)}</small>
          </div>
          <div class="bk-actions">${actions}</div>
          ${
            linked.length
              ? `<div class="bk-linked" id="linked-${t.id}" hidden>
                  ${linked
                    .map(
                      (x) => `<div class="bk-linked-row"><span>${escapeHtml(x.description || x.party)}<small>${escapeHtml(x.party)} · doc ${escapeHtml(x.document)} · ${escapeHtml(x.payment_method)} · ${brDate(x.paid_on)}</small></span><strong>${formatBRL(x.paid_amount)}</strong></div>`,
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>`;
    };

    const titleRow = (t: ErpTitleRow) => {
      const hint = titleHints.get(t.id);
      let v: Verdict;
      if (hint?.kind === "PESSOA") {
        v = {
          tone: "bad",
          icon: ICON_X,
          title: "Pessoa errada",
          text: `O banco pagou ${formatBRL(hint.otherAmount!)} no dia ${short(hint.otherDate)} para ${hint.otherName}, que não é a pessoa deste título. Pagamento feito para a pessoa errada.`,
        };
      } else if (hint?.kind === "VALOR") {
        const sum = Math.round(((hint.otherAmount ?? 0) + (hint.difference ?? 0)) * 100) / 100;
        v = {
          tone: "warn",
          icon: ICON_WARN,
          title: "Valor diferente",
          text: hint.otherCount && hint.otherCount > 1
            ? `Os ${hint.otherCount} títulos desta pessoa somam ${formatBRL(sum)}, mas o banco ${t.kind === "PAGO" ? "pagou" : "recebeu"} ${formatBRL(hint.otherAmount!)} no dia ${short(hint.otherDate)}. Diferença de ${formatBRL(Math.abs(hint.difference ?? 0))}.`
            : `No banco há um ${t.kind === "PAGO" ? "pagamento" : "recebimento"} desta pessoa de ${formatBRL(hint.otherAmount!)} no dia ${short(hint.otherDate)}. Diferença de ${formatBRL(Math.abs(hint.difference ?? 0))}.`,
        };
      } else if (hint?.kind === "DATA") {
        v = { tone: "warn", icon: ICON_WARN, title: "Data diferente", text: `O banco tem um lançamento de mesmo valor no dia ${short(hint.otherDate)}. Se for este, concilie por lá ("Escolher título").` };
      } else {
        v = {
          tone: "bad",
          icon: ICON_X,
          title: t.kind === "PAGO" ? "Não saiu do banco" : "Não entrou no banco",
          text: "Nenhum lançamento com esse valor nesta conta. Pode ter sido pago por outra conta, ainda não ter sido pago, ou estar errado no sistema.",
        };
      }
      return `
      <div class="bk-row bk-tone-${v.tone}">
        <span class="bk-icon" title="${escapeHtml(v.title)}">${v.icon}</span>
        <div class="bk-main">
          <div class="bk-name" title="${escapeHtml(t.description || t.party)}">${escapeHtml(t.description || t.party)}</div>
          <div class="bk-meta">${escapeHtml(t.party)} · ${escapeHtml(t.payment_method)} · doc ${escapeHtml(t.document)} · título ${escapeHtml(t.numero)}/${escapeHtml(t.seq)}</div>
          <div class="bk-verdict"><b>${escapeHtml(v.title)}</b> <span>${escapeHtml(v.text).replace(/&quot;/g, '"')}</span></div>
        </div>
        <div class="bk-amount"><strong class="${t.kind === "PAGO" ? "bank-amount-neg" : "bank-amount-pos"}">${formatBRL(t.kind === "PAGO" ? -t.paid_amount : t.paid_amount)}</strong><small>no sistema em ${short(t.paid_on)}</small></div>
        <div class="bk-actions"><button type="button" class="bk-btn bk-btn-ghost" data-ignore-title="${t.id}">Ignorar</button></div>
      </div>`;
    };

    const titlesByDay = new Map<string, ErpTitleRow[]>();
    for (const t of openTitles) titlesByDay.set(t.paid_on, [...(titlesByDay.get(t.paid_on) ?? []), t]);

    shell.innerHTML = `
      <button id="back-btn" class="link-button bk-back">&larr; Todas as contas</button>
      <header class="bk-header">
        <div>
          <span class="eyebrow">${escapeHtml(entity?.code ?? "")} · ${escapeHtml(entity?.legal_name ?? "")}</span>
          <h1>${escapeHtml(account.nickname)} <span class="bank-chip">${escapeHtml(shortBank(account.bank_name, account.bank_code))}</span></h1>
          <p>Ag ${escapeHtml(account.agency)} · CC ${escapeHtml(account.account_number)} · no sistema: <strong>${escapeHtml(account.erp_name ?? "não definido")}</strong> <button type="button" id="erp-name-btn" class="link-button">alterar</button></p>
        </div>
        <div class="bk-header-actions">
          <button type="button" id="rules-btn" class="btn-outline">Nomes (${rules.length})</button>
          <button type="button" id="import-btn" class="btn-primary bk-import">${ICON_UPLOAD} Importar extrato</button>
        </div>
      </header>

      <section class="bk-summary card">
        <div class="bk-summary-top">
          <div class="month-nav">
            <button type="button" id="prev-month-btn" class="month-nav-btn" aria-label="Mês anterior">&larr;</button>
            <span class="month-nav-label">${monthLabel(selectedMonth)}</span>
            <button type="button" id="next-month-btn" class="month-nav-btn" aria-label="Próximo mês">&rarr;</button>
          </div>
          <div class="bk-flow">
            <div><span>Saldo inicial</span><strong>${formatBRL(overview?.opening_balance ?? null)}</strong></div>
            <i>+</i>
            <div><span>Entradas</span><strong class="bank-amount-pos">${formatBRL((overview?.credits ?? 0) + (overview?.transfers_in ?? 0))}</strong></div>
            <i>−</i>
            <div><span>Saídas</span><strong class="bank-amount-neg">${formatBRL(Math.abs((overview?.debits ?? 0) + (overview?.transfers_out ?? 0)))}</strong></div>
            <i>=</i>
            <div class="bk-flow-final"><span>Saldo final</span><strong>${formatBRL(overview?.closing_balance ?? null)}</strong></div>
          </div>
        </div>
        <div class="bk-progress-wrap">
          <div class="bk-progress-label"><strong>${counts.TODOS - counts.PENDENTE} de ${counts.TODOS} lançamentos resolvidos (${percent}%)</strong> <span>${counts.PENDENTE ? `${counts.PENDENTE} ${counts.PENDENTE === 1 ? "precisa" : "precisam"} de atenção` : "nada pendente ✓"}${counts.CONFERIR ? ` · ${counts.CONFERIR} para conferir quem recebeu` : ""}</span></div>
          <div class="bk-progress">
            <i class="bk-seg-conciliado" style="width:${counts.TODOS ? (counts.CONCILIADO / counts.TODOS) * 100 : 0}%"></i>
            <i class="bk-seg-transferencia" style="width:${counts.TODOS ? (counts.TRANSFERENCIA / counts.TODOS) * 100 : 0}%"></i>
            <i class="bk-seg-ignorado" style="width:${counts.TODOS ? (counts.IGNORADO / counts.TODOS) * 100 : 0}%"></i>
          </div>
        </div>
      </section>

      <details class="bk-legend card">
        <summary>Como ler esta tela</summary>
        <div class="bk-legend-grid">
          <div class="bk-tone-ok"><span class="bk-icon">${STATUS_ICON.CONCILIADO}</span><p><b>Bateu</b>O lançamento do banco foi encontrado no sistema com o mesmo valor. Não precisa fazer nada.</p></div>
          <div class="bk-tone-info"><span class="bk-icon">${ICON_IN}</span><p><b>Entrada</b>Dinheiro que entrou na conta. Recebimentos não são lançados no sistema, então não precisam ser conferidos.</p></div>
          <div class="bk-tone-info"><span class="bk-icon">${STATUS_ICON.TRANSFERENCIA}</span><p><b>Transferência entre contas</b>Dinheiro que só passou de uma conta da empresa para outra. Não é despesa nem receita.</p></div>
          <div class="bk-tone-warn"><span class="bk-icon">${ICON_WARN}</span><p><b>Valor ou data diferente</b>Achamos algo parecido no sistema, mas o valor ou a data não bate. Confira qual dos dois está certo.</p></div>
          <div class="bk-tone-warn"><span class="bk-icon">${ICON_WARN}</span><p><b>Confira quem recebeu</b>O valor bateu, mas o nome no banco é outro. Diga se está certo (a mesma pessoa, a empresa dela, o fornecedor) ou se foi pago para a pessoa errada. O sistema lembra a resposta.</p></div>
          <div class="bk-tone-bad"><span class="bk-icon">${ICON_X}</span><p><b>Não encontrado / pessoa errada</b>Está no banco e não no sistema (ou o contrário), ou foi pago para outra pessoa. Precisa ser lançado, corrigido ou ignorado.</p></div>
        </div>
      </details>

      <div class="bk-views">
        <button type="button" class="bk-view${view === "BANCO" ? " active" : ""}" data-view="BANCO">
          ${ICON_BANK}<span><strong>Extrato do banco</strong><small>${counts.TODOS} lançamentos · ${counts.PENDENTE} precisam de atenção</small></span>
        </button>
        <button type="button" class="bk-view${view === "SISTEMA" ? " active" : ""}" data-view="SISTEMA">
          ${ICON_DOC}<span><strong>No sistema, mas não no banco</strong><small>${openTitles.length} ${openTitles.length === 1 ? "título" : "títulos"} · ${formatBRL(openTotal)}</small></span>
          ${openTitles.length ? `<em>${openTitles.length}</em>` : ""}
        </button>
      </div>

      ${
        view === "BANCO"
          ? `
      <div class="bk-toolbar">
        <div class="bk-search">${ICON_SEARCH}<input id="tx-search" type="search" placeholder="Buscar nome, descrição, CNPJ, valor..." value="${escapeHtml(search)}" /></div>
        <div class="bk-chips">
          ${(["TODOS", "PENDENTE", "CONFERIR", "CONCILIADO", "ENTRADA", "TRANSFERENCIA", "IGNORADO"] as const)
            .filter((key) => key !== "CONFERIR" || counts.CONFERIR > 0 || filter === "CONFERIR")
            .map(
              (key) =>
                `<button type="button" class="bk-chip bk-chip-${key.toLowerCase()}${filter === key ? " active" : ""}" data-filter="${key}">${key === "TODOS" ? "Todos" : key === "CONFERIR" ? "Conferir quem recebeu" : key === "ENTRADA" ? "Entradas" : STATUS_PLURAL[key]} <b>${counts[key]}</b></button>`,
            )
            .join("")}
        </div>
      </div>
      <div class="bk-list card">
        ${
          visible.length === 0
            ? `<p class="bank-empty">${transactions.length === 0 ? "Nenhum lançamento neste mês — importe o extrato." : "Nenhum lançamento com esse filtro."}</p>`
            : [...byDay.entries()]
                .map(
                  ([day, rows]) => `
          <div class="bk-day"><span>${dayLabel(day)}</span><span class="${amountClass(rows.reduce((s, r) => s + r.amount, 0))}">${formatBRL(Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100)}</span></div>
          ${rows.map(txRow).join("")}`,
                )
                .join("")
        }
      </div>`
          : `
      <p class="bk-hint">Estes títulos estão lançados no sistema como pagos por esta conta, mas não aparecem no extrato do banco. Para cada um, mostramos o motivo mais provável.</p>
      <div class="bk-list card">
        ${
          !account.erp_name
            ? `<p class="bank-empty">Defina o nome desta conta no sistema (link "alterar" no topo) para os títulos importados caírem aqui.</p>`
            : openTitles.length === 0
              ? `<p class="bank-empty">${monthTitles.length ? "Todos os títulos do mês foram encontrados no banco ✓" : "Nenhum título do sistema neste mês — importe o relatório de contas pagas."}</p>`
              : [...titlesByDay.entries()]
                  .map(([day, rows]) => `<div class="bk-day"><span>${dayLabel(day)}</span><span>${formatBRL(rows.reduce((s, r) => s + r.paid_amount, 0))}</span></div>${rows.map(titleRow).join("")}`)
                  .join("")
        }
        ${
          ignoredTitles.length
            ? `<details class="bank-ignored-titles"><summary>${ignoredTitles.length} ${ignoredTitles.length === 1 ? "título ignorado" : "títulos ignorados"}</summary>
            ${ignoredTitles
              .map(
                (t) =>
                  `<div class="bank-ignored-row"><span>${brDate(t.paid_on)} · ${escapeHtml(t.description || t.party)} · ${formatBRL(t.paid_amount)} — ${escapeHtml(t.note)}</span><button type="button" class="link-button" data-unignore-title="${t.id}">Desfazer</button></div>`,
              )
              .join("")}</details>`
            : ""
        }
      </div>`
      }

      <details class="card bank-imports">
        <summary>Histórico de importações do extrato (${imports.length})</summary>
        ${
          imports.length === 0
            ? `<p class="bank-empty">Nenhum extrato importado ainda.</p>`
            : `<table class="data-table">
          <thead><tr><th>Quando</th><th>Arquivo</th><th>Período</th><th class="num">Novos</th><th class="num">Já existiam</th><th>Conferência</th></tr></thead>
          <tbody>${imports
            .map(
              (i) => `<tr>
              <td>${brDateTime(i.imported_at)}</td>
              <td title="${escapeHtml(i.file_name)}">${escapeHtml(i.file_name)}</td>
              <td>${brDate(i.period_start)} a ${brDate(i.period_end)}</td>
              <td class="num">${i.inserted_lines}</td>
              <td class="num">${i.duplicate_lines}</td>
              <td title="${escapeHtml(i.balance_check_note)}">${i.balance_check_ok === null ? `<span class="badge badge-gray">Sem saldo diário</span>` : i.balance_check_ok ? `<span class="badge badge-green">Saldo confere</span>` : `<span class="badge badge-red">Diferença</span>`}</td>
            </tr>`,
            )
            .join("")}</tbody>
        </table>`
        }
      </details>
    `;

    shell.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((btn) =>
      btn.addEventListener("click", () => {
        view = btn.dataset.view as typeof view;
        void renderPage();
      }),
    );
    shell.querySelectorAll<HTMLButtonElement>("[data-expand]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const panel = shell.querySelector<HTMLDivElement>(`#linked-${btn.dataset.expand}`);
        if (!panel) return;
        panel.hidden = !panel.hidden;
        btn.classList.toggle("open", !panel.hidden);
      }),
    );

    shell.querySelector("#back-btn")!.addEventListener("click", onBack);
    shell.querySelector("#prev-month-btn")!.addEventListener("click", () => {
      selectedMonth = new Date(selectedMonth.getFullYear(), selectedMonth.getMonth() - 1, 1);
      void renderPage();
    });
    shell.querySelector("#next-month-btn")!.addEventListener("click", () => {
      selectedMonth = new Date(selectedMonth.getFullYear(), selectedMonth.getMonth() + 1, 1);
      void renderPage();
    });
    shell.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((btn) =>
      btn.addEventListener("click", () => {
        filter = btn.dataset.filter as typeof filter;
        void renderPage();
      }),
    );
    const searchInput = shell.querySelector<HTMLInputElement>("#tx-search");
    let searchTimer: ReturnType<typeof setTimeout> | null = null;
    searchInput?.addEventListener("input", () => {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(async () => {
        search = searchInput!.value;
        await renderPage();
        const again = shell.querySelector<HTMLInputElement>("#tx-search");
        again?.focus();
        again?.setSelectionRange(again.value.length, again.value.length);
      }, 250);
    });

    const act = (selector: string, run: (id: string) => Promise<unknown>) =>
      shell.querySelectorAll<HTMLButtonElement>(selector).forEach((btn) =>
        btn.addEventListener("click", async () => {
          const id = Object.values(btn.dataset)[0]!;
          try {
            await run(id);
            await renderPage();
          } catch (err) {
            toastError(friendlyError(err));
          }
        }),
      );
    act("[data-ignore]", async (id) => {
      const values = await openFormModal({
        title: "Ignorar lançamento do banco",
        description: "Ele deixa de contar como pendente. Use para o que não precisa de título no sistema (ex.: aplicação automática, estorno que se anulou).",
        fields: [{ name: "note", label: "Motivo", required: true }],
        confirmLabel: "Ignorar",
      });
      if (values) await setTransactionStatus(id, "IGNORADO", values.note);
    });
    act("[data-undo]", (id) => setTransactionStatus(id, "PENDENTE"));
    act("[data-unmatch]", (id) => unreconcileTransaction(id));
    act("[data-same-person]", async (id) => {
      const tx = transactions.find((t) => t.id === id)!;
      if (await openNameRuleModal(tx, titlesByTx.get(id) ?? [], true)) toastSuccess("Pronto — o sistema vai lembrar e não pergunta mais.");
    });
    act("[data-wrong-person]", async (id) => {
      const tx = transactions.find((t) => t.id === id)!;
      if (!(await openNameRuleModal(tx, titlesByTx.get(id) ?? [], false))) return;
      await unreconcileTransaction(id);
      toastSuccess("Marcado como pessoa errada. O lançamento voltou para pendente.");
    });
    act("[data-ignore-title]", async (id) => {
      const values = await openFormModal({
        title: "Ignorar título do sistema",
        description: "Use para título que não vai aparecer neste banco (ex.: baixado em outra conta, lançamento só contábil).",
        fields: [{ name: "note", label: "Motivo", required: true }],
        confirmLabel: "Ignorar",
      });
      if (values) await setTitleStatus(id, "IGNORADO", values.note);
    });
    act("[data-unignore-title]", (id) => setTitleStatus(id, "PENDENTE"));
    shell.querySelectorAll<HTMLButtonElement>("[data-match]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const tx = transactions.find((t) => t.id === btn.dataset.match)!;
        void openManualMatchModal(tx, () => void renderPage());
      }),
    );
    shell.querySelector("#erp-name-btn")!.addEventListener("click", async () => {
      const values = await openFormModal({
        title: "Nome da conta no sistema",
        description: 'Como esta conta aparece na coluna "Conta" do relatório do sistema (Átrio), antes da barra. Ex.: ITAU TB.',
        fields: [{ name: "erp", label: "Nome no sistema", defaultValue: account.erp_name ?? "" }],
        confirmLabel: "Salvar",
      });
      if (!values) return;
      try {
        account = await setAccountErpName(account.id, values.erp);
        toastSuccess("Nome no sistema atualizado.");
        await renderPage();
      } catch (err) {
        toastError(friendlyError(err));
      }
    });
    shell.querySelector("#import-btn")!.addEventListener("click", () => void openImportModal(() => void renderPage()));
    shell.querySelector("#rules-btn")!.addEventListener("click", () => void openNameRulesModal(() => void renderPage()));
  }

  await renderPage();
}

// ============================================================ name rules

// Asks for the two names (pre-filled with a guess) and saves the rule.
// Returns false when cancelled.
async function openNameRuleModal(tx: BankTransaction, linked: ErpTitleRow[], samePerson: boolean): Promise<boolean> {
  const titleText = linked.map((x) => x.description || x.party).join(" + ");
  const bankGuess = plainName(tx.counterparty_name)
    .replace(/ (LTDA|ME|EPP|EIRELI|SA)$/, "")
    .trim();
  const values = await openFormModal({
    title: samePerson ? "Está certo — lembrar" : "Pago para a pessoa errada",
    description: samePerson
      ? `Título: ${titleText}. Banco: ${tx.counterparty_name}. Daqui em diante, quando o título tiver o nome abaixo e o banco mostrar o outro, o sistema entende que está certo (a mesma pessoa, a empresa dela ou o fornecedor) e para de perguntar. Deixe no nome do título só a parte que identifica (ex.: CLAUDIA), para valer para todos os títulos dela.`
      : `Título: ${titleText}. Banco: ${tx.counterparty_name}. O lançamento volta para pendente e aparece como "Pessoa errada". O sistema nunca mais liga esses dois nomes sozinho.`,
    fields: [
      { name: "erp", label: "Nome no título (sistema)", defaultValue: guessErpName(linked[0]?.description || linked[0]?.party || ""), required: true },
      { name: "bank", label: "Nome no banco", defaultValue: bankGuess, required: true },
    ],
    confirmLabel: samePerson ? "Salvar" : "Marcar pessoa errada",
  });
  if (!values) return false;
  await saveNameRule(values.erp, values.bank, samePerson);
  return true;
}

async function openNameRulesModal(onChange: () => void): Promise<void> {
  let rules: BankNameRule[];
  try {
    rules = await listNameRules();
  } catch (err) {
    toastError(friendlyError(err));
    return;
  }
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay open";
  const draw = () => {
    overlay.innerHTML = `
    <div class="modal bank-import-modal" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div>
          <h3>Nomes lembrados</h3>
          <p>Respostas dadas em "Confira quem recebeu". Apague uma para o sistema voltar a perguntar.</p>
        </div>
        <button type="button" class="modal-close" aria-label="Fechar">&times;</button>
      </div>
      <div class="modal-body">
        ${
          rules.length === 0
            ? `<p class="bank-empty">Nenhum nome lembrado ainda. Eles aparecem aqui quando você responde "Está certo" ou "Pessoa errada" num lançamento.</p>`
            : `<div class="bank-access-list">${rules
                .map(
                  (r) => `
            <div class="bank-access-row bank-rule-row">
              <span><strong>${escapeHtml(r.erp_name)} ${r.same_person ? "=" : "≠"} ${escapeHtml(r.bank_name)}</strong><small>${r.same_person ? "está certo (mesmo favorecido)" : "pessoas diferentes — pagamento errado"}</small></span>
              <button type="button" class="link-button" data-delete-rule="${r.id}">Apagar</button>
            </div>`,
                )
                .join("")}</div>`
        }
        <div class="modal-footer"><button type="button" class="btn-primary" id="rules-close">Fechar</button></div>
      </div>
    </div>`;
    overlay.querySelector(".modal-close")!.addEventListener("click", close);
    overlay.querySelector("#rules-close")!.addEventListener("click", close);
    overlay.querySelectorAll<HTMLButtonElement>("[data-delete-rule]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        try {
          await deleteNameRule(btn.dataset.deleteRule!);
          rules = rules.filter((r) => r.id !== btn.dataset.deleteRule);
          changed = true;
          draw();
        } catch (err) {
          toastError(friendlyError(err));
        }
      }),
    );
  };
  let changed = false;
  const close = () => {
    overlay.remove();
    if (changed) onChange();
  };
  draw();
  document.body.appendChild(overlay);
}

// ======================================================= manual matching

async function openManualMatchModal(tx: BankTransaction, onDone: () => void): Promise<void> {
  let titles: ErpTitleRow[];
  try {
    titles = await listOpenTitlesNear(tx.account_id, tx.posted_on, 20);
  } catch (err) {
    toastError(friendlyError(err));
    return;
  }
  const wantKind = tx.amount < 0 ? "PAGO" : "RECEBIDO";
  titles = titles.filter((t) => t.kind === wantKind);
  const target = Math.round(Math.abs(tx.amount) * 100);
  const selected = new Set<string>();
  let term = "";

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay open";
  overlay.innerHTML = `
    <div class="modal bank-import-modal" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div>
          <h3>Qual título do sistema é este lançamento?</h3>
          <p>${brDate(tx.posted_on)} · ${escapeHtml(tx.description)} ${tx.counterparty_name ? `· ${escapeHtml(tx.counterparty_name)}` : ""} · <strong>${formatBRL(tx.amount)}</strong></p>
        </div>
        <button type="button" class="modal-close" aria-label="Fechar">&times;</button>
      </div>
      <div class="modal-body">
        <input id="match-search" class="bank-match-search" type="search" placeholder="Filtrar títulos (nome, valor, documento)..." />
        <p class="bank-match-hint">Abaixo estão os títulos do sistema desta conta que ainda não bateram com nada (20 dias antes e depois). Marque o título — ou os títulos, se o banco pagou vários de uma vez. Só dá para confirmar quando a soma for exatamente igual ao valor do banco.</p>
        <div id="match-list" class="bank-match-list"></div>
        <div class="bank-match-total" id="match-total"></div>
        <div class="modal-footer">
          <button type="button" class="btn-outline" id="match-cancel">Cancelar</button>
          <button type="button" class="btn-primary" id="match-confirm" disabled>Confirmar</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const listEl = overlay.querySelector<HTMLDivElement>("#match-list")!;
  const totalEl = overlay.querySelector<HTMLDivElement>("#match-total")!;
  const confirmBtn = overlay.querySelector<HTMLButtonElement>("#match-confirm")!;
  const close = () => overlay.remove();
  overlay.querySelector(".modal-close")!.addEventListener("click", close);
  overlay.querySelector("#match-cancel")!.addEventListener("click", close);

  function render(): void {
    const visible = titles.filter(
      (t) => selected.has(t.id) || !term || `${t.description} ${t.party} ${t.document} ${t.paid_amount.toFixed(2).replace(".", ",")}`.toLowerCase().includes(term),
    );
    listEl.innerHTML = visible.length
      ? visible
          .map(
            (t) => `
        <label class="bank-match-row${selected.has(t.id) ? " is-selected" : ""}">
          <input type="checkbox" data-id="${t.id}" ${selected.has(t.id) ? "checked" : ""} />
          <span class="bank-match-date">${brDate(t.paid_on)}</span>
          <span class="bank-match-desc"><strong>${escapeHtml(t.description || t.party)}</strong><small>${escapeHtml(t.party)} · doc ${escapeHtml(t.document)} · ${escapeHtml(t.payment_method)}</small></span>
          <span class="bank-match-value">${formatBRL(t.paid_amount)}</span>
        </label>`,
          )
          .join("")
      : `<p class="bank-empty">Nenhum título em aberto nesse período.</p>`;
    listEl.querySelectorAll<HTMLInputElement>("input[data-id]").forEach((box) =>
      box.addEventListener("change", () => {
        if (box.checked) selected.add(box.dataset.id!);
        else selected.delete(box.dataset.id!);
        render();
      }),
    );
    const sum = titles.filter((t) => selected.has(t.id)).reduce((s, t) => s + Math.round(t.paid_amount * 100), 0);
    const diff = target - sum;
    totalEl.innerHTML = `Selecionado: <strong>${formatBRL(sum / 100)}</strong> de ${formatBRL(target / 100)} ${
      selected.size === 0 ? `<span class="bk-muted">marque os títulos acima</span>` : diff === 0 ? `<span class="badge badge-green">✓ Bateu — pode confirmar</span>` : diff > 0 ? `<span class="badge badge-orange">Ainda faltam ${formatBRL(diff / 100)}</span>` : `<span class="badge badge-red">Passou ${formatBRL(-diff / 100)} do valor do banco</span>`
    }`;
    confirmBtn.disabled = selected.size === 0 || diff !== 0;
  }

  overlay.querySelector<HTMLInputElement>("#match-search")!.addEventListener("input", (event) => {
    term = (event.target as HTMLInputElement).value.trim().toLowerCase();
    render();
  });
  confirmBtn.addEventListener("click", async () => {
    confirmBtn.disabled = true;
    try {
      await reconcileTransaction(tx.id, [...selected]);
      toastSuccess("Pronto — o lançamento bateu com o sistema.");
      close();
      onDone();
    } catch (err) {
      toastError(friendlyError(err));
      render();
    }
  });
  render();
}

// ============================================================ import modal

interface PendingFile {
  file: File;
  statement: ParsedStatement | null;
  error: string | null;
  accountId: string | null;
  result: BankStatementImport | null;
  resultError: string | null;
}

async function openImportModal(onDone: () => void): Promise<void> {
  let accounts: BankAccount[];
  let entities: FinEntity[];
  try {
    [accounts, entities] = await Promise.all([listBankAccounts(), listEntities()]);
  } catch (err) {
    toastError((err as Error).message);
    return;
  }
  const label = (a: BankAccount) => `${entities.find((e) => e.id === a.entity_id)?.code ?? ""} · ${a.nickname} · ${shortBank(a.bank_name, a.bank_code)} ${a.account_number}`;
  const files: PendingFile[] = [];
  let importing = false;
  let finished = false;

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay open";
  overlay.innerHTML = `
    <div class="modal bank-import-modal" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div>
          <h3>Importar extratos</h3>
          <p>Itaú: Excel "Extrato Lançamentos" (.xlsx) · Bradesco: Excel do extrato (.xls) · BB: OFX. Pode soltar vários arquivos de uma vez — a conta de cada um é reconhecida sozinha.</p>
        </div>
        <button type="button" class="modal-close" aria-label="Fechar">&times;</button>
      </div>
      <div class="modal-body">
        <label class="bank-dropzone" id="dropzone">
          <input type="file" id="file-input" multiple accept=".xlsx,.xls,.XLS,.ofx,.OFX" hidden />
          <span class="bank-dropzone-icon">${ICON_UPLOAD}</span>
          <strong>Arraste os arquivos aqui</strong>
          <span>ou clique para escolher</span>
        </label>
        <div id="file-list" class="bank-file-list"></div>
        <div class="modal-footer">
          <button type="button" class="btn-outline" id="cancel-btn">Cancelar</button>
          <button type="button" class="btn-primary" id="confirm-btn" disabled>Importar</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const listEl = overlay.querySelector<HTMLDivElement>("#file-list")!;
  const confirmBtn = overlay.querySelector<HTMLButtonElement>("#confirm-btn")!;
  const cancelBtn = overlay.querySelector<HTMLButtonElement>("#cancel-btn")!;
  const input = overlay.querySelector<HTMLInputElement>("#file-input")!;
  const dropzone = overlay.querySelector<HTMLLabelElement>("#dropzone")!;

  const close = () => {
    overlay.remove();
    if (finished) onDone();
  };
  overlay.querySelector(".modal-close")!.addEventListener("click", close);
  cancelBtn.addEventListener("click", close);

  // Why a file can't go to the account picked for it — the file's own
  // account number disagrees, or the account is fed by the other format.
  const problem = (f: PendingFile): string | null => {
    const account = accounts.find((a) => a.id === f.accountId);
    if (!f.statement || !account) return null;
    if (!accountMatches(f.statement, account)) return `O arquivo é da conta ${f.statement.accountRef || "?"}, não de ${account.nickname} (${account.account_number}).`;
    if (account.import_format !== f.statement.format) return `${account.nickname} é importada por ${FORMAT_LABEL[account.import_format]} — este arquivo é de outro formato.`;
    return null;
  };
  const ready = () => files.filter((f) => f.statement && f.accountId && !f.result && !f.error && !problem(f));

  function render(): void {
    listEl.innerHTML = files
      .map((f, index) => {
        const s = f.statement;
        let status = "";
        if (f.result) {
          status = `<span class="badge badge-green">${f.result.inserted_lines} novos</span>${f.result.duplicate_lines ? ` <span class="badge badge-gray">${f.result.duplicate_lines} já existiam</span>` : ""}${f.result.transfers_matched ? ` <span class="badge badge-blue">${f.result.transfers_matched} transferências</span>` : ""}`;
        } else if (f.resultError) status = `<span class="badge badge-red">Erro</span> ${escapeHtml(f.resultError)}`;
        else if (f.error) status = `<span class="badge badge-red">Não lido</span> ${escapeHtml(f.error)}`;
        else if (s) {
          status =
            s.balanceCheck.ok === true
              ? `<span class="badge badge-green">Saldo confere</span>`
              : s.balanceCheck.ok === false
                ? `<span class="badge badge-red" title="${escapeHtml(s.balanceCheck.note)}">Diferença de saldo</span>`
                : `<span class="badge badge-gray">OFX</span>`;
        }
        const candidates = s ? accounts.filter((a) => a.active) : [];
        return `
        <div class="bank-file-row${f.error || f.resultError ? " is-error" : f.result ? " is-done" : ""}">
          <div class="bank-file-main">
            <strong title="${escapeHtml(f.file.name)}">${escapeHtml(f.file.name)}</strong>
            ${s ? `<span>${s.lines.length} lançamentos · ${brDate(s.periodStart)} a ${brDate(s.periodEnd)}${s.holderName ? ` · ${escapeHtml(s.holderName)}` : ""}</span>` : ""}
            ${s && s.balanceCheck.ok === false ? `<span class="error">${escapeHtml(s.balanceCheck.note)}</span>` : ""}
          </div>
          <div class="bank-file-account">
            ${
              s && !f.result
                ? `<select data-index="${index}" ${importing ? "disabled" : ""}>
                    <option value="">${f.accountId ? "" : "⚠ Conta não reconhecida — escolha"}</option>
                    ${candidates.map((a) => `<option value="${a.id}"${a.id === f.accountId ? " selected" : ""}>${escapeHtml(label(a))}</option>`).join("")}
                  </select>`
                : f.result && f.accountId
                  ? `<span>${escapeHtml(label(accounts.find((a) => a.id === f.accountId)!))}</span>`
                  : ""
            }
          </div>
          <div class="bank-file-status">${!f.result && problem(f) ? `<span class="badge badge-red">Conta errada</span> <span class="error">${escapeHtml(problem(f)!)}</span>` : status}</div>
        </div>`;
      })
      .join("");
    listEl.querySelectorAll<HTMLSelectElement>("select[data-index]").forEach((sel) =>
      sel.addEventListener("change", () => {
        files[Number(sel.dataset.index)].accountId = sel.value || null;
        render();
      }),
    );
    const count = ready().length;
    confirmBtn.disabled = importing || count === 0;
    confirmBtn.textContent = importing ? "Importando..." : count > 1 ? `Importar ${count} arquivos` : "Importar";
    cancelBtn.textContent = finished ? "Fechar" : "Cancelar";
  }

  async function addFiles(list: FileList | null): Promise<void> {
    if (!list) return;
    for (const file of Array.from(list)) {
      const entry: PendingFile = { file, statement: null, error: null, accountId: null, result: null, resultError: null };
      try {
        entry.statement = await parseStatementFile(file.name, new Uint8Array(await file.arrayBuffer()));
        const matches = accounts.filter((a) => a.active && accountMatches(entry.statement!, a));
        if (matches.length === 1) entry.accountId = matches[0].id;
        if (entry.statement.lines.length === 0) entry.error = "Nenhum lançamento encontrado no arquivo.";
      } catch (err) {
        entry.error = (err as Error).message;
      }
      files.push(entry);
    }
    render();
  }

  input.addEventListener("change", () => {
    void addFiles(input.files);
    input.value = "";
  });
  dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropzone.classList.add("is-over");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("is-over"));
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("is-over");
    void addFiles(event.dataTransfer?.files ?? null);
  });

  confirmBtn.addEventListener("click", async () => {
    const queue = ready();
    importing = true;
    render();
    for (const f of queue) {
      try {
        f.result = await importStatement(f.accountId!, f.file.name, f.statement!);
      } catch (err) {
        f.resultError = (err as Error).message;
      }
      render();
    }
    const dates = queue.flatMap((f) => (f.result ? [f.statement!.periodStart!, f.statement!.periodEnd!] : [])).filter(Boolean).sort();
    let reconciled = 0;
    if (dates.length) reconciled = (await runAutoMatch(dates[0], dates[dates.length - 1]).catch(() => ({ reconciled: 0 }))).reconciled;
    importing = false;
    finished = true;
    render();
    const inserted = queue.reduce((t, f) => t + (f.result?.inserted_lines ?? 0), 0);
    toastSuccess(`${inserted} lançamentos novos importados${reconciled ? ` · ${reconciled} conciliados com o sistema` : ""}.`);
  });

  render();
}

// ======================================================= ERP import modal

// The ERP report covers one empresa (its CNPJ is in the header) and many
// accounts at once — each title says which. Nothing is assumed: the
// person picks the empresa (it has to agree with the report's CNPJ) and
// confirms, per ERP account name, which bank account it is — pre-filled
// from what was chosen last time, saved again for next time. After
// importing, the automatic pass runs over the report's dates.
async function openErpImportModal(onDone: () => void): Promise<void> {
  let accounts: BankAccount[];
  let entities: FinEntity[];
  try {
    [accounts, entities] = await Promise.all([listBankAccounts(), listEntities()]);
  } catch (err) {
    toastError(friendlyError(err));
    return;
  }
  const SKIP = "__skip__";
  const digits = (v: string) => v.replace(/\D/g, "");
  let report: ParsedErpReport | null = null;
  let fileName = "";
  let parseError = "";
  let entityId = "";
  const choice = new Map<string, string>(); // ERP account name → bank account id | SKIP | ""
  let result: (ErpImportResult & { reconciled: number }) | null = null;
  let busy = false;

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay open";
  overlay.innerHTML = `
    <div class="modal bank-import-modal" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div>
          <h3>Importar contas pagas do sistema</h3>
          <p>O "Relatório de titulos pagos" do Átrio, do jeito que ele sai (.xls). Você confirma a empresa e para qual conta do banco vai cada conta do sistema antes de importar.</p>
        </div>
        <button type="button" class="modal-close" aria-label="Fechar">&times;</button>
      </div>
      <div class="modal-body">
        <label class="bank-dropzone" id="erp-dropzone">
          <input type="file" id="erp-file" accept=".xls,.xlsx" hidden />
          <span class="bank-dropzone-icon">${ICON_UPLOAD}</span>
          <strong>Arraste o relatório aqui</strong>
          <span>ou clique para escolher</span>
        </label>
        <div id="erp-summary"></div>
        <div class="modal-footer">
          <button type="button" class="btn-outline" id="erp-cancel">Cancelar</button>
          <button type="button" class="btn-primary" id="erp-confirm" disabled>Importar e conciliar</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const summaryEl = overlay.querySelector<HTMLDivElement>("#erp-summary")!;
  const confirmBtn = overlay.querySelector<HTMLButtonElement>("#erp-confirm")!;
  const cancelBtn = overlay.querySelector<HTMLButtonElement>("#erp-cancel")!;
  const dropzone = overlay.querySelector<HTMLLabelElement>("#erp-dropzone")!;
  const input = overlay.querySelector<HTMLInputElement>("#erp-file")!;
  const close = () => {
    overlay.remove();
    if (result) onDone();
  };
  overlay.querySelector(".modal-close")!.addEventListener("click", close);
  cancelBtn.addEventListener("click", close);

  const accountLabel = (a: BankAccount) => `${a.nickname} · ${shortBank(a.bank_name, a.bank_code)} ${a.account_number}`;

  // Everything that must be true before the import button unlocks.
  function problems(): string[] {
    if (!report) return [];
    const list: string[] = [];
    const reportEntity = entities.find((e) => digits(e.cnpj) === report!.cnpj);
    if (!reportEntity) list.push(`O CNPJ do relatório (${report.cnpj}) não é de nenhuma empresa cadastrada.`);
    if (!entityId) list.push("Escolha a empresa.");
    else if (reportEntity && entityId !== reportEntity.id) {
      list.push(`O relatório é da ${reportEntity.code} (CNPJ ${reportEntity.cnpj}), mas a empresa escolhida é outra.`);
    }
    const pending = [...choice.entries()].filter(([, v]) => !v).map(([k]) => k || "(sem conta)");
    if (pending.length) list.push(`Escolha a conta do banco para: ${pending.join(", ")}.`);
    const used = new Map<string, string>();
    for (const [erp, id] of choice) {
      if (!id || id === SKIP) continue;
      if (used.has(id)) list.push(`"${used.get(id)}" e "${erp}" estão indo para a mesma conta do banco.`);
      used.set(id, erp);
    }
    if (choice.size && [...choice.values()].every((v) => v === SKIP)) list.push("Nenhuma conta marcada para importar.");
    return list;
  }

  function render(): void {
    if (parseError) {
      summaryEl.innerHTML = `<div class="bank-file-row is-error"><div class="bank-file-main"><strong>${escapeHtml(fileName)}</strong><span class="error">${escapeHtml(parseError)}</span></div></div>`;
      confirmBtn.disabled = true;
      return;
    }
    if (!report) {
      summaryEl.innerHTML = "";
      confirmBtn.disabled = true;
      return;
    }
    const byAccount = new Map<string, { count: number; total: number }>();
    for (const t of report.titles) {
      const row = byAccount.get(t.erp_account) ?? { count: 0, total: 0 };
      row.count += 1;
      row.total += t.paid_amount;
      byAccount.set(t.erp_account, row);
    }
    const entityAccounts = accounts.filter((a) => a.entity_id === entityId && a.active);
    const issues = problems();
    const locked = busy || Boolean(result);
    summaryEl.innerHTML = `
      <div class="bank-erp-head">
        <div><span>Arquivo</span><strong title="${escapeHtml(fileName)}">${escapeHtml(fileName)}</strong></div>
        <div><span>Tipo</span><strong>${report.kind === "PAGO" ? "Títulos pagos" : "Títulos recebidos"}</strong></div>
        <div><span>Período</span><strong>${brDate(report.periodStart)} a ${brDate(report.periodEnd)}</strong></div>
        <div><span>Títulos</span><strong>${report.titles.length} · ${formatBRL(report.total)}</strong></div>
      </div>
      <label class="bank-erp-entity">
        <span>Empresa do relatório <small>(no arquivo: ${escapeHtml(report.companyName)} · CNPJ ${escapeHtml(report.cnpj)})</small></span>
        <select id="erp-entity" ${locked ? "disabled" : ""}>
          <option value="">Escolha a empresa...</option>
          ${entities.map((e) => `<option value="${e.id}"${e.id === entityId ? " selected" : ""}>${escapeHtml(e.code)} — ${escapeHtml(e.legal_name)} (${escapeHtml(e.cnpj)})</option>`).join("")}
        </select>
      </label>
      ${
        entityId
          ? `<table class="data-table bank-erp-accounts">
        <thead><tr><th>Conta no sistema</th><th class="num">Títulos</th><th class="num">Total</th><th>Vai para a conta do banco</th></tr></thead>
        <tbody>${[...byAccount.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(
            ([erp, row]) => `<tr>
            <td><strong>${escapeHtml(erp || "(sem conta)")}</strong></td>
            <td class="num">${row.count}</td>
            <td class="num">${formatBRL(row.total)}</td>
            <td><select data-erp="${escapeHtml(erp)}" class="bank-erp-select${choice.get(erp) ? "" : " is-missing"}" ${locked ? "disabled" : ""}>
              <option value="">Escolha...</option>
              ${entityAccounts.map((a) => `<option value="${a.id}"${choice.get(erp) === a.id ? " selected" : ""}>${escapeHtml(accountLabel(a))}</option>`).join("")}
              <option value="${SKIP}"${choice.get(erp) === SKIP ? " selected" : ""}>Não importar esta conta</option>
            </select></td>
          </tr>`,
          )
          .join("")}</tbody>
      </table>`
          : ""
      }
      ${
        result
          ? `<div class="bank-erp-result">
              <strong>${result.inserted_titles} títulos importados</strong>${result.duplicate_titles ? ` · ${result.duplicate_titles} já existiam` : ""}${result.updated_titles ? ` · ${result.updated_titles} com nome corrigido` : ""}
              · <strong>${result.reconciled} lançamentos do banco conciliados automaticamente</strong>
            </div>`
          : issues.length
            ? `<ul class="bank-erp-issues">${issues.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>`
            : `<p class="bank-erp-ok">Tudo conferido — pode importar.</p>`
      }`;

    summaryEl.querySelector<HTMLSelectElement>("#erp-entity")?.addEventListener("change", (event) => {
      entityId = (event.target as HTMLSelectElement).value;
      // Pre-fill from the accounts' saved ERP names, within this empresa only.
      choice.clear();
      for (const erp of byAccount.keys()) {
        const saved = accounts.find((a) => a.entity_id === entityId && a.active && (a.erp_name ?? "").toUpperCase() === erp);
        choice.set(erp, saved?.id ?? "");
      }
      render();
    });
    summaryEl.querySelectorAll<HTMLSelectElement>("select[data-erp]").forEach((sel) =>
      sel.addEventListener("change", () => {
        choice.set(sel.dataset.erp!, sel.value);
        render();
      }),
    );
    confirmBtn.disabled = locked || issues.length > 0;
    confirmBtn.textContent = busy ? "Importando e conciliando..." : "Importar e conciliar";
    cancelBtn.textContent = result ? "Fechar" : "Cancelar";
  }

  async function load(file: File | undefined): Promise<void> {
    if (!file) return;
    fileName = file.name;
    parseError = "";
    report = null;
    result = null;
    entityId = "";
    choice.clear();
    summaryEl.innerHTML = `<p class="bank-match-hint">Lendo ${escapeHtml(file.name)}...</p>`;
    try {
      const { parseErpFile } = await import("../lib/erpParsers");
      report = parseErpFile(file.name, new Uint8Array(await file.arrayBuffer()));
    } catch (err) {
      parseError = (err as Error).message;
    }
    render();
  }
  input.addEventListener("change", () => {
    void load(input.files?.[0]);
    input.value = "";
  });
  dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropzone.classList.add("is-over");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("is-over"));
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("is-over");
    void load(event.dataTransfer?.files?.[0]);
  });

  confirmBtn.addEventListener("click", async () => {
    if (!report || problems().length) return;
    busy = true;
    render();
    try {
      // Save the confirmed mapping first, so the import files every title
      // under the account chosen here. An ERP name now pointing somewhere
      // else is cleared from the account that had it before.
      for (const [erp, id] of choice) {
        if (!id || id === SKIP) continue;
        const previous = accounts.find((a) => a.entity_id === entityId && (a.erp_name ?? "").toUpperCase() === erp && a.id !== id);
        if (previous) await setAccountErpName(previous.id, "");
        const target = accounts.find((a) => a.id === id)!;
        if ((target.erp_name ?? "").toUpperCase() !== erp) await setAccountErpName(id, erp);
      }
      accounts = await listBankAccounts();
      const included = { ...report, titles: report.titles.filter((t) => choice.get(t.erp_account) && choice.get(t.erp_account) !== SKIP) };
      const imported = await importErpTitles(included, fileName);
      const matched = await runAutoMatch(report.periodStart!, report.periodEnd!);
      result = { ...imported, reconciled: matched.reconciled };
      toastSuccess(`${imported.inserted_titles} títulos importados · ${matched.reconciled} conciliados automaticamente.`);
    } catch (err) {
      toastError(friendlyError(err));
    }
    busy = false;
    render();
  });
}

// ======================================================= new account modal

async function openNewAccountModal(entities: FinEntity[], onDone: () => void): Promise<void> {
  const values = await openFormModal({
    title: "Nova conta bancária",
    fields: [
      { name: "entity", label: "Empresa", type: "select", required: true, options: entities.map((e) => ({ value: e.id, label: `${e.code} — ${e.legal_name}` })) },
      { name: "bank", label: "Banco", type: "select", required: true, options: BANKS.map((b) => ({ value: b.code, label: b.name })) },
      { name: "nickname", label: "Nome da conta", required: true },
      { name: "agency", label: "Agência", required: true },
      { name: "account", label: "Conta (com dígito)", required: true },
    ],
    confirmLabel: "Cadastrar",
  });
  if (!values) return;
  const bank = BANKS.find((b) => b.code === values.bank)!;
  try {
    await createBankAccount({
      entityId: values.entity,
      nickname: values.nickname,
      bankCode: bank.code,
      bankName: bank.name,
      agency: values.agency,
      accountNumber: values.account,
      importFormat: bank.format,
    });
    toastSuccess("Conta cadastrada.");
    onDone();
  } catch (err) {
    toastError((err as Error).message);
  }
}

function escapeHtml(value: string): string {
  const div = document.createElement("div");
  div.textContent = value;
  return div.innerHTML;
}
