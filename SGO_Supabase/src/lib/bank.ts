// Conciliação bancária — data access. See 0048_bank_reconciliation.sql
// for the design: RLS gates every read to privileged roles, every write
// goes through a SECURITY DEFINER RPC. File parsing lives in
// bankParsers.ts (pure, no I/O).

import type { ParsedStatement } from "./bankParsers";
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
  import_format: "ITAU_XLSX" | "OFX";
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
  import_format: "ITAU_XLSX" | "OFX";
  active: boolean;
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
  importFormat: "ITAU_XLSX" | "OFX";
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
export const BANKS: { code: string; name: string; format: "ITAU_XLSX" | "OFX" }[] = [
  { code: "341", name: "Itaú", format: "ITAU_XLSX" },
  { code: "1", name: "Banco do Brasil", format: "OFX" },
  { code: "237", name: "Bradesco", format: "OFX" },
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
