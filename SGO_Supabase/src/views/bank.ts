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
  listEntities,
  lockBankModule,
  setBankModulePassword,
  setTransactionStatus,
  unlockBankModule,
  type BankAccount,
  type BankAccountOverview,
  type BankModuleStatus,
  type BankStatementImport,
  type BankTransaction,
  type FinEntity,
} from "../lib/bank";
import { accountMatches, parseStatementFile, type ParsedStatement } from "../lib/bankParsers";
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
      <p>${setup ? "Primeiro acesso: crie a senha do módulo. Ela vai ser pedida para todos (diretoria, auditoria e administrador), uma vez a cada login." : "Área protegida. Informe a senha da Conciliação para continuar."}</p>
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
          ${moduleStatus?.can_configure ? `<button type="button" id="password-btn" class="btn-outline">Alterar senha</button>` : ""}
          <button type="button" id="new-account-btn" class="btn-outline">+ Conta</button>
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
          <span class="kpi-label">Lançamentos tratados</span>
          <div class="kpi-value">${lines ? `${treated}%` : "—"}</div>
          <div class="kpi-sub">${pending} pendentes · ${transfers} transferências</div>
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
    shell.querySelector("#password-btn")?.addEventListener("click", () => void openChangePasswordModal());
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
        ${empty ? `<span class="badge badge-red">Sem extrato</span>` : r.pending_count > 0 ? `<span class="badge badge-orange">${r.pending_count} pendentes</span>` : `<span class="badge badge-green">Tudo tratado</span>`}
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

  let filter: "TODOS" | BankTransaction["status"] = "TODOS";
  let search = "";

  async function renderPage(): Promise<void> {
    let transactions: BankTransaction[];
    let overview: BankAccountOverview | undefined;
    let imports: BankStatementImport[];
    try {
      const [tx, ov, im] = await Promise.all([listAccountTransactions(accountId, selectedMonth), getAccountsOverview(selectedMonth), listAccountImports(accountId)]);
      transactions = tx;
      overview = ov.find((r) => r.account_id === accountId);
      imports = im;
    } catch (err) {
      shell.innerHTML = `<p class="error">Não foi possível carregar os lançamentos: ${escapeHtml((err as Error).message)}</p>`;
      return;
    }
    const pairs = await getTransferCounterparts(transactions.filter((t) => t.transfer_pair_id).map((t) => t.transfer_pair_id!)).catch(() => new Map());

    // Running balance follows the bank's own order, before any filtering.
    let running = overview?.opening_balance ?? null;
    const balances = new Map<string, number | null>();
    for (const t of transactions) {
      running = running === null ? null : running + t.amount;
      balances.set(t.id, running === null ? null : Math.round(running * 100) / 100);
    }

    const counts = {
      TODOS: transactions.length,
      PENDENTE: transactions.filter((t) => t.status === "PENDENTE").length,
      TRANSFERENCIA: transactions.filter((t) => t.status === "TRANSFERENCIA").length,
      IGNORADO: transactions.filter((t) => t.status === "IGNORADO").length,
      CONCILIADO: transactions.filter((t) => t.status === "CONCILIADO").length,
    };
    const term = search.trim().toLowerCase();
    const visible = transactions.filter(
      (t) =>
        (filter === "TODOS" || t.status === filter) &&
        (!term || `${t.description} ${t.counterparty_name} ${t.counterparty_doc} ${t.amount.toFixed(2).replace(".", ",")}`.toLowerCase().includes(term)),
    );

    shell.innerHTML = `
      <button id="back-btn" class="link-button" style="margin-bottom:0.6rem">&larr; Todas as contas</button>
      <header class="app-header">
        <div>
          <span class="eyebrow">${escapeHtml(entity?.code ?? "")} · ${escapeHtml(entity?.legal_name ?? "")}</span>
          <h1>${escapeHtml(account.nickname)} <span class="bank-chip">${escapeHtml(shortBank(account.bank_name, account.bank_code))}</span></h1>
          <p class="dashboard-subtitle">Agência ${escapeHtml(account.agency)} · Conta ${escapeHtml(account.account_number)} · importação por ${account.import_format === "ITAU_XLSX" ? "Excel do Itaú" : "OFX"}</p>
        </div>
        <div class="app-header-actions">
          <button type="button" id="import-btn" class="btn-primary">${ICON_UPLOAD} Importar extrato</button>
        </div>
      </header>

      <div class="month-nav">
        <button type="button" id="prev-month-btn" class="month-nav-btn" aria-label="Mês anterior">&larr;</button>
        <span class="month-nav-label">${monthLabel(selectedMonth)}</span>
        <button type="button" id="next-month-btn" class="month-nav-btn" aria-label="Próximo mês">&rarr;</button>
      </div>

      <div class="kpi-grid">
        <article class="kpi-tile tile-lavender"><span class="kpi-label">Saldo inicial</span><div class="kpi-value bank-kpi-money">${formatBRL(overview?.opening_balance ?? null)}</div><div class="kpi-sub">fim do mês anterior</div></article>
        <article class="kpi-tile tile-mint"><span class="kpi-label">Entradas</span><div class="kpi-value bank-kpi-money">${formatBRL((overview?.credits ?? 0) + (overview?.transfers_in ?? 0))}</div><div class="kpi-sub">${formatBRL(overview?.transfers_in ?? 0)} de transferências</div></article>
        <article class="kpi-tile tile-pink"><span class="kpi-label">Saídas</span><div class="kpi-value bank-kpi-money">${formatBRL(Math.abs((overview?.debits ?? 0) + (overview?.transfers_out ?? 0)))}</div><div class="kpi-sub">${formatBRL(Math.abs(overview?.transfers_out ?? 0))} de transferências</div></article>
        <article class="kpi-tile tile-blue"><span class="kpi-label">Saldo final</span><div class="kpi-value bank-kpi-money">${formatBRL(overview?.closing_balance ?? null)}</div><div class="kpi-sub">${counts.PENDENTE} pendentes de ${counts.TODOS}</div></article>
      </div>

      <div class="toolbar">
        <input id="tx-search" class="control grow" type="search" placeholder="Buscar descrição, nome, CNPJ ou valor..." value="${escapeHtml(search)}" />
      </div>
      <div class="tabs">
        ${(["TODOS", "PENDENTE", "TRANSFERENCIA", "IGNORADO"] as const)
          .map(
            (key) =>
              `<button type="button" class="tab${filter === key ? " active" : ""}" data-filter="${key}">${key === "TODOS" ? "Todos" : STATUS_LABEL[key]} <span class="tab-count">${counts[key]}</span></button>`,
          )
          .join("")}
      </div>

      <div class="card table-card bank-table-card">
        ${
          visible.length === 0
            ? `<p class="bank-empty">${transactions.length === 0 ? "Nenhum lançamento neste mês — importe o extrato." : "Nenhum lançamento com esse filtro."}</p>`
            : `<table class="data-table bank-table">
          <colgroup><col style="width:92px" /><col /><col style="width:140px" /><col style="width:140px" /><col style="width:150px" /><col style="width:104px" /></colgroup>
          <thead><tr><th>Data</th><th>Lançamento</th><th class="num">Valor</th><th class="num">Saldo</th><th>Situação</th><th></th></tr></thead>
          <tbody>
            ${visible
              .map((t) => {
                const pair = t.transfer_pair_id ? pairs.get(t.transfer_pair_id) : undefined;
                const detail =
                  t.status === "TRANSFERENCIA" && pair
                    ? `${t.amount < 0 ? "→ para" : "← de"} ${escapeHtml(accountName(pair.account_id))}`
                    : t.status === "IGNORADO" && t.note
                      ? `Motivo: ${escapeHtml(t.note)}`
                      : [t.counterparty_name, t.counterparty_doc].filter(Boolean).map(escapeHtml).join(" · ");
                return `
              <tr>
                <td>${brDate(t.posted_on)}</td>
                <td class="wrap-cell"><div class="bank-desc">${escapeHtml(t.description)}</div>${detail ? `<div class="bank-desc-sub">${detail}</div>` : ""}</td>
                <td class="num ${amountClass(t.amount)}">${formatBRL(t.amount)}</td>
                <td class="num bank-running">${formatBRL(balances.get(t.id) ?? null)}</td>
                <td><span class="badge ${STATUS_BADGE[t.status]}">${STATUS_LABEL[t.status]}</span></td>
                <td>${
                  t.status === "PENDENTE"
                    ? `<button type="button" class="link-button" data-ignore="${t.id}">Ignorar</button>`
                    : t.status === "IGNORADO" || t.status === "TRANSFERENCIA"
                      ? `<button type="button" class="link-button" data-undo="${t.id}">Desfazer</button>`
                      : ""
                }</td>
              </tr>`;
              })
              .join("")}
          </tbody>
        </table>`
        }
      </div>

      <details class="card bank-imports">
        <summary>Histórico de importações (${imports.length})</summary>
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
    const searchInput = shell.querySelector<HTMLInputElement>("#tx-search")!;
    let searchTimer: ReturnType<typeof setTimeout> | null = null;
    searchInput.addEventListener("input", () => {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(async () => {
        search = searchInput.value;
        await renderPage();
        const again = shell.querySelector<HTMLInputElement>("#tx-search");
        again?.focus();
        again?.setSelectionRange(again.value.length, again.value.length);
      }, 250);
    });
    shell.querySelectorAll<HTMLButtonElement>("[data-ignore]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const values = await openFormModal({
          title: "Ignorar lançamento",
          description: "Ele deixa de contar como pendente. Use para o que não precisa ser conciliado (ex.: aplicação automática, estorno que se anulou).",
          fields: [{ name: "note", label: "Motivo", type: "text", required: true }],
          confirmLabel: "Ignorar",
        });
        if (!values) return;
        try {
          await setTransactionStatus(btn.dataset.ignore!, "IGNORADO", values.note);
          await renderPage();
        } catch (err) {
          toastError((err as Error).message);
        }
      }),
    );
    shell.querySelectorAll<HTMLButtonElement>("[data-undo]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        try {
          await setTransactionStatus(btn.dataset.undo!, "PENDENTE");
          toastSuccess("Lançamento voltou para pendente.");
          await renderPage();
        } catch (err) {
          toastError((err as Error).message);
        }
      }),
    );
    shell.querySelector("#import-btn")!.addEventListener("click", () => void openImportModal(() => void renderPage()));
  }

  await renderPage();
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
          <p>Itaú: Excel "Extrato Lançamentos" · BB e Bradesco: OFX. Pode soltar vários arquivos de uma vez — a conta de cada um é reconhecida sozinha.</p>
        </div>
        <button type="button" class="modal-close" aria-label="Fechar">&times;</button>
      </div>
      <div class="modal-body">
        <label class="bank-dropzone" id="dropzone">
          <input type="file" id="file-input" multiple accept=".xlsx,.ofx,.OFX" hidden />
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

  const ready = () => files.filter((f) => f.statement && f.accountId && !f.result);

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
          <div class="bank-file-status">${status}</div>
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
        entry.statement = parseStatementFile(file.name, new Uint8Array(await file.arrayBuffer()));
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
    const wrongFormat = queue.find((f) => {
      const account = accounts.find((a) => a.id === f.accountId)!;
      return account.import_format !== f.statement!.format;
    });
    if (wrongFormat) {
      const account = accounts.find((a) => a.id === wrongFormat.accountId)!;
      toastError(`${account.nickname}: essa conta é importada por ${account.import_format === "ITAU_XLSX" ? "Excel do Itaú" : "OFX"} — "${wrongFormat.file.name}" é de outro formato.`);
      return;
    }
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
    importing = false;
    finished = true;
    render();
    const inserted = queue.reduce((t, f) => t + (f.result?.inserted_lines ?? 0), 0);
    toastSuccess(`${inserted} lançamentos novos importados.`);
  });

  render();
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
