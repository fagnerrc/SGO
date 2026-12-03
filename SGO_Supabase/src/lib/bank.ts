// Conciliação bancária — data access. See 0048_bank_reconciliation.sql
// for the design: RLS gates every read to privileged roles, every write
// goes through a SECURITY DEFINER RPC. File parsing lives in
// bankParsers.ts (pure, no I/O).

import { matchTitles, plainName, type MatchBankLine, type MatchTitle, type NameRule } from "./bankMatching";
import type { ParsedStatement, StatementFormat } from "./bankParsers";
import type { ParsedErpReport } from "./erpParsers";
import { getClient, throwSupabaseError } from "./supabase";

export interface FinEntity {
  id: string;
  code: string;
  legal_name: string;
  cnpj: string;
}

export interface BankAccount {
  id: string;
  entity_id: string;
  nickname: string;
  bank_code: string;
  bank_name: string;
  agency: string;
  account_number: string;
  import_format: StatementFormat;
  erp_name: string | null;
  base_balance: number | null;
  base_date: string | null;
  active: boolean;
}

export interface BankAccountOverview {
  account_id: string;
  entity_code: string;
  nickname: string;
  bank_name: string;
  agency: string;
  account_number: string;
  import_format: StatementFormat;
  active: boolean;
  erp_name: string | null;
  opening_balance: number | null;
  closing_balance: number | null;
  credits: number;
  debits: number;
  transfers_in: number;
  transfers_out: number;
  line_count: number;
  pending_count: number;
  transfer_count: number;
  ignored_count: number;
  reconciled_count: number;
  title_count: number;
  title_pending_count: number;
  last_import_at: string | null;
  last_posted_on: string | null;
}

export type BankTransactionStatus = "PENDENTE" | "CONCILIADO" | "TRANSFERENCIA" | "IGNORADO";

export interface BankTransaction {
  id: string;
  account_id: string;
  posted_on: string;
  description: string;
  counterparty_name: string;
  counterparty_doc: string;
  amount: number;
  status: BankTransactionStatus;
  transfer_pair_id: string | null;
  note: string;
  status_at: string | null;
}

export interface BankStatementImport {
  id: string;
  account_id: string;
  file_name: string;
  source_format: string;
  period_start: string | null;
  period_end: string | null;
  total_lines: number;
  inserted_lines: number;
  duplicate_lines: number;
  balance_check_ok: boolean | null;
  balance_check_note: string;
  imported_at: string;
  transfers_matched?: number;
}

const toNumber = (value: unknown) => (value === null || value === undefined ? null : Number(value));

export function monthStart(month: Date): string {
  return `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}-01`;
}

function nextMonthStart(month: Date): string {
  return monthStart(new Date(month.getFullYear(), month.getMonth() + 1, 1));
}

export async function listEntities(): Promise<FinEntity[]> {
  const { data, error } = await getClient().from("fin_entities").select("*").order("code");
  if (error) throwSupabaseError(error);
  return data as FinEntity[];
}

export async function listBankAccounts(): Promise<BankAccount[]> {
  const { data, error } = await getClient().from("bank_accounts").select("*").order("nickname");
  if (error) throwSupabaseError(error);
  return (data as BankAccount[]).map((a) => ({ ...a, base_balance: toNumber(a.base_balance) }));
}

export async function getBankAccount(accountId: string): Promise<BankAccount> {
  const { data, error } = await getClient().from("bank_accounts").select("*").eq("id", accountId).single();
  if (error) throwSupabaseError(error);
  return { ...(data as BankAccount), base_balance: toNumber((data as BankAccount).base_balance) };
}

export async function getAccountsOverview(month: Date): Promise<BankAccountOverview[]> {
  const { data, error } = await getClient().rpc("bank_accounts_overview", { p_month: monthStart(month) });
  if (error) throwSupabaseError(error);
  return ((data ?? []) as BankAccountOverview[]).map((row) => ({
    ...row,
    opening_balance: toNumber(row.opening_balance),
    closing_balance: toNumber(row.closing_balance),
    credits: Number(row.credits),
    debits: Number(row.debits),
    transfers_in: Number(row.transfers_in),
    transfers_out: Number(row.transfers_out),
    line_count: Number(row.line_count),
    pending_count: Number(row.pending_count),
    transfer_count: Number(row.transfer_count),
    ignored_count: Number(row.ignored_count),
    reconciled_count: Number(row.reconciled_count),
    title_count: Number(row.title_count),
    title_pending_count: Number(row.title_pending_count),
  }));
}

export async function listAccountTransactions(accountId: string, month: Date): Promise<BankTransaction[]> {
  const { data, error } = await getClient()
    .from("bank_transactions")
    .select("id, account_id, posted_on, description, counterparty_name, counterparty_doc, amount, status, transfer_pair_id, note, status_at")
    .eq("account_id", accountId)
    .gte("posted_on", monthStart(month))
    .lt("posted_on", nextMonthStart(month))
    .order("posted_on", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) throwSupabaseError(error);
  return (data as BankTransaction[]).map((t) => ({ ...t, amount: Number(t.amount) }));
}

// The other side of each transfer, to show "→ TB · Itaú" next to a line.
export async function getTransferCounterparts(pairIds: string[]): Promise<Map<string, { account_id: string; posted_on: string }>> {
  const result = new Map<string, { account_id: string; posted_on: string }>();
  if (pairIds.length === 0) return result;
  const { data, error } = await getClient().from("bank_transactions").select("id, account_id, posted_on").in("id", pairIds);
  if (error) throwSupabaseError(error);
  for (const row of data as { id: string; account_id: string; posted_on: string }[]) result.set(row.id, row);
  return result;
}

export async function listAccountImports(accountId: string): Promise<BankStatementImport[]> {
  const { data, error } = await getClient()
    .from("bank_statement_imports")
    .select("*")
    .eq("account_id", accountId)
    .order("imported_at", { ascending: false })
    .limit(20);
  if (error) throwSupabaseError(error);
  return data as BankStatementImport[];
}

async function callAction<T = unknown>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await getClient().rpc(fn, args);
  if (error) throwSupabaseError(error);
  return data as T;
}

export const importStatement = (accountId: string, fileName: string, statement: ParsedStatement) =>
  callAction<BankStatementImport>("import_bank_statement", {
    p_account_id: accountId,
    p_file_name: fileName,
    p_source_format: statement.format,
    p_period_start: statement.periodStart,
    p_period_end: statement.periodEnd,
    p_opening_balance: statement.openingBalance,
    p_opening_date: statement.openingDate,
    p_closing_balance: statement.closingBalance,
    p_balance_check_ok: statement.balanceCheck.ok,
    p_balance_check_note: statement.balanceCheck.note,
    p_lines: statement.lines,
  });

export const setTransactionStatus = (transactionId: string, status: "PENDENTE" | "IGNORADO", note = "") =>
  callAction<BankTransaction>("set_bank_transaction_status", { p_transaction_id: transactionId, p_status: status, p_note: note });

export const matchInternalTransfers = () => callAction<number>("match_internal_transfers", {});

export interface BankAccountInput {
  entityId: string;
  nickname: string;
  bankCode: string;
  bankName: string;
  agency: string;
  accountNumber: string;
  importFormat: StatementFormat;
}

export const createBankAccount = (input: BankAccountInput) =>
  callAction<BankAccount>("create_bank_account", {
    p_entity_id: input.entityId,
    p_nickname: input.nickname,
    p_bank_code: input.bankCode,
    p_bank_name: input.bankName,
    p_agency: input.agency,
    p_account_number: input.accountNumber,
    p_import_format: input.importFormat,
  });

export const updateBankAccount = (accountId: string, nickname: string, active: boolean) =>
  callAction<BankAccount>("update_bank_account", { p_account_id: accountId, p_nickname: nickname, p_active: active });

// Banks offered when registering an account — the code is what
// accountMatches() compares against the statement's own bank id.
export const BANKS: { code: string; name: string; format: StatementFormat }[] = [
  { code: "341", name: "Itaú", format: "ITAU_XLSX" },
  { code: "1", name: "Banco do Brasil", format: "OFX" },
  { code: "237", name: "Bradesco", format: "BRADESCO_XLS" },
  { code: "104", name: "Caixa", format: "OFX" },
  { code: "33", name: "Santander", format: "OFX" },
  { code: "756", name: "Sicoob", format: "OFX" },
  { code: "77", name: "Inter", format: "OFX" },
];

export function formatBRL(value: number | null): string {
  if (value === null) return "—";
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

// ------------------------------------------------- module password (0049)

export interface BankModuleStatus {
  configured: boolean;
  unlocked: boolean;
  can_configure: boolean;
  locked_until: string | null;
}

export const getBankModuleStatus = () => callAction<BankModuleStatus>("bank_module_status", {});

export const unlockBankModule = (password: string) => callAction<boolean>("unlock_bank_module", { p_password: password });

export const lockBankModule = () => callAction<void>("lock_bank_module", {});

export const setBankModulePassword = (current: string, next: string) =>
  callAction<void>("set_bank_module_password", { p_current: current, p_new: next });

// ------------------------------------------- ERP titles & matching (0050)

export interface ErpTitleRow {
  id: string;
  account_id: string | null;
  kind: "PAGO" | "RECEBIDO";
  tipo: string;
  numero: string;
  seq: string;
  party: string;
  paid_on: string;
  description: string;
  paid_amount: number;
  document: string;
  erp_account: string;
  payment_method: string;
  bank_transaction_id: string | null;
  status: "PENDENTE" | "CONCILIADO" | "IGNORADO";
  note: string;
}

export interface ErpImportResult {
  id: string;
  entity_code: string;
  kind: "PAGO" | "RECEBIDO";
  total_titles: number;
  inserted_titles: number;
  duplicate_titles: number;
  // Already-imported titles whose name changed in the ERP since (0053).
  updated_titles: number;
  total_amount: number;
  unmapped_accounts: string[];
}

const TITLE_COLUMNS = "id, account_id, kind, tipo, numero, seq, party, paid_on, description, paid_amount, document, erp_account, payment_method, bank_transaction_id, status, note";

// PostgREST caps a response at 1000 rows — a month of every account
// together goes past that, so the automatic pass reads in pages.
async function fetchAllPages<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
  const pageSize = 1000;
  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build(from, from + pageSize - 1);
    if (error) throwSupabaseError(error);
    const page = (data ?? []) as T[];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

export async function listAccountTitles(accountId: string, month: Date): Promise<ErpTitleRow[]> {
  const rows = await fetchAllPages<ErpTitleRow>((from, to) =>
    getClient()
      .from("erp_titles")
      .select(TITLE_COLUMNS)
      .eq("account_id", accountId)
      .gte("paid_on", monthStart(month))
      .lt("paid_on", nextMonthStart(month))
      .order("paid_on")
      .order("id")
      .range(from, to),
  );
  return rows.map((t) => ({ ...t, paid_amount: Number(t.paid_amount) }));
}

// Titles already tied to these bank lines (whatever their month).
export async function listTitlesForTransactions(transactionIds: string[]): Promise<ErpTitleRow[]> {
  if (transactionIds.length === 0) return [];
  const rows: ErpTitleRow[] = [];
  for (let i = 0; i < transactionIds.length; i += 200) {
    const { data, error } = await getClient().from("erp_titles").select(TITLE_COLUMNS).in("bank_transaction_id", transactionIds.slice(i, i + 200));
    if (error) throwSupabaseError(error);
    rows.push(...(data as ErpTitleRow[]));
  }
  return rows.map((t) => ({ ...t, paid_amount: Number(t.paid_amount) }));
}

// Open titles of one account near a date — the manual matching picker.
export async function listOpenTitlesNear(accountId: string, date: string, days: number): Promise<ErpTitleRow[]> {
  const shift = (d: number) => {
    const x = new Date(`${date}T00:00:00Z`);
    x.setUTCDate(x.getUTCDate() + d);
    return x.toISOString().slice(0, 10);
  };
  const { data, error } = await getClient()
    .from("erp_titles")
    .select(TITLE_COLUMNS)
    .eq("account_id", accountId)
    .eq("status", "PENDENTE")
    .gte("paid_on", shift(-days))
    .lte("paid_on", shift(days))
    .order("paid_on")
    .limit(500);
  if (error) throwSupabaseError(error);
  return (data as ErpTitleRow[]).map((t) => ({ ...t, paid_amount: Number(t.paid_amount) }));
}

export const importErpTitles = (report: ParsedErpReport, fileName: string) =>
  callAction<ErpImportResult>("import_erp_titles", {
    p_cnpj: report.cnpj,
    p_kind: report.kind,
    p_file_name: fileName,
    p_period_start: report.periodStart,
    p_period_end: report.periodEnd,
    p_titles: report.titles,
  });

export const reconcileTransaction = (transactionId: string, titleIds: string[]) =>
  callAction<boolean>("reconcile_bank_transaction", { p_transaction_id: transactionId, p_title_ids: titleIds });

export const unreconcileTransaction = (transactionId: string) => callAction<void>("unreconcile_bank_transaction", { p_transaction_id: transactionId });

export const setTitleStatus = (titleId: string, status: "PENDENTE" | "IGNORADO", note = "") =>
  callAction<void>("set_erp_title_status", { p_title_id: titleId, p_status: status, p_note: note });

export const setAccountErpName = (accountId: string, erpName: string) =>
  callAction<BankAccount>("set_bank_account_erp_name", { p_account_id: accountId, p_erp_name: erpName });

// The automatic pass over a date range: every still-open title against
// every bank line that has no titles yet (pending, or a transfer — the
// ERP books those too), then the proposals go to the database in one
// batch, which re-checks each before writing.
export async function runAutoMatch(start: string, end: string): Promise<{ reconciled: number; skipped: number }> {
  const widen = (date: string, days: number) => {
    const x = new Date(`${date}T00:00:00Z`);
    x.setUTCDate(x.getUTCDate() + days);
    return x.toISOString().slice(0, 10);
  };
  const [titles, lines, linked] = await Promise.all([
    fetchAllPages<MatchTitle>((from, to) =>
      getClient()
        .from("erp_titles")
        .select("id, account_id, kind, paid_on, paid_amount, document, description")
        .eq("status", "PENDENTE")
        .not("account_id", "is", null)
        .gte("paid_on", start)
        .lte("paid_on", end)
        .order("id")
        .range(from, to),
    ),
    fetchAllPages<MatchBankLine & { status: string }>((from, to) =>
      getClient()
        .from("bank_transactions")
        .select("id, account_id, posted_on, amount, description, counterparty_name, status")
        .in("status", ["PENDENTE", "TRANSFERENCIA"])
        .gte("posted_on", widen(start, -5))
        .lte("posted_on", widen(end, 5))
        .order("id")
        .range(from, to),
    ),
    fetchAllPages<{ bank_transaction_id: string }>((from, to) =>
      getClient()
        .from("erp_titles")
        .select("bank_transaction_id")
        .not("bank_transaction_id", "is", null)
        .gte("paid_on", widen(start, -10))
        .lte("paid_on", widen(end, 10))
        .order("id")
        .range(from, to),
    ),
  ]);
  const taken = new Set(linked.map((r) => r.bank_transaction_id));
  const rules = await listNameRules();
  const links = matchTitles(
    lines.filter((l) => !taken.has(l.id)).map((l) => ({ ...l, amount: Number(l.amount) })),
    titles.map((t) => ({ ...t, paid_amount: Number(t.paid_amount) })),
    rules,
  );
  if (links.length === 0) return { reconciled: 0, skipped: 0 };
  let reconciled = 0;
  let skipped = 0;
  for (let i = 0; i < links.length; i += 200) {
    const result = await callAction<{ reconciled: number; skipped: number }>("reconcile_bank_transactions_batch", { p_links: links.slice(i, i + 200) });
    reconciled += result.reconciled;
    skipped += result.skipped;
  }
  return { reconciled, skipped };
}

// ------------------------------------------------ per-person access (0051)

// Cached per tab like the other nav-gating lookups — nav.ts asks on every
// render just to decide whether "Conciliação" shows up.
let cachedCanUse: Promise<boolean> | null = null;

export function canUseBankModule(): Promise<boolean> {
  if (!cachedCanUse) cachedCanUse = callAction<boolean>("can_use_bank_module", {}).catch(() => false);
  return cachedCanUse;
}

export function clearCachedBankAccess(): void {
  cachedCanUse = null;
}

export interface BankAccessRow {
  profile_id: string;
  full_name: string;
  role: string;
  area: string;
  by_role: boolean;
  granted: boolean;
}

export const listBankAccess = () => callAction<BankAccessRow[]>("list_bank_module_access", {});

export const setBankAccess = (profileId: string, granted: boolean) =>
  callAction<void>("set_bank_module_access", { p_profile_id: profileId, p_granted: granted });

// ------------------------------------------------------------ name rules
// "Same person" / "different people" decisions made on the screen (0054).

export interface BankNameRule extends NameRule {
  id: string;
  created_at: string;
}

export async function listNameRules(): Promise<BankNameRule[]> {
  const { data, error } = await getClient()
    .from("bank_name_rules")
    .select("id, erp_name, bank_name, same_person, created_at")
    .order("erp_name");
  if (error) throwSupabaseError(error);
  return (data ?? []) as BankNameRule[];
}

export const saveNameRule = (erpName: string, bankName: string, samePerson: boolean) =>
  callAction<BankNameRule>("save_bank_name_rule", { p_erp_name: plainName(erpName), p_bank_name: plainName(bankName), p_same_person: samePerson });

export const deleteNameRule = (id: string) => callAction<void>("delete_bank_name_rule", { p_id: id });
