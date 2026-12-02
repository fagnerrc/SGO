// Statement file parsers for the Conciliação bancária module. Pure
// functions on purpose (no DOM, no Supabase) — they run in the browser at
// import time, and the exact same code is exercised from Node against the
// real November/2026 statements (see 0048_bank_reconciliation.sql for
// the server side).
//
// Two formats, picked per bank after checking the real files:
//   - Itaú: the "Extrato Lançamentos" Excel export. Unlike the OFX it
//     carries the counterparty's name and CNPJ/CPF in their own columns,
//     plus a balance line per day ("SALDO TOTAL DISPONÍVEL DIA"), which is
//     what lets every import verify itself line by line.
//   - BB and Bradesco: OFX (BB's Excel export is nearly empty; Bradesco's
//     is a legacy .xls). Bradesco writes amounts with a decimal comma.

import { unzipSync, strFromU8 } from "fflate";

export interface StatementLine {
  posted_on: string; // yyyy-mm-dd
  description: string;
  counterparty_name: string;
  counterparty_doc: string;
  amount: number;
  dedupe_key: string;
}

export interface BalanceCheck {
  ok: boolean | null; // null = the format has nothing to check against
  daysChecked: number;
  note: string;
}

export type StatementFormat = "ITAU_XLSX" | "OFX" | "BRADESCO_XLS";

export const FORMAT_LABEL: Record<StatementFormat, string> = {
  ITAU_XLSX: "Excel do Itaú",
  OFX: "OFX",
  BRADESCO_XLS: "Excel do Bradesco",
};

export interface ParsedStatement {
  format: StatementFormat;
  bankCode: string; // "341", "1", "237" — leading zeros stripped
  agency: string;
  accountRef: string; // account identifier exactly as the file states it
  holderName: string;
  lines: StatementLine[];
  periodStart: string | null;
  periodEnd: string | null;
  openingBalance: number | null; // balance at the END of openingDate
  openingDate: string | null;
  closingBalance: number | null;
  balanceCheck: BalanceCheck;
}

// ---------------------------------------------------------------- helpers

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizeText(value: string): string {
  return value.normalize("NFC").replace(/\s+/g, " ").trim().toUpperCase();
}

export function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

function stripLeadingZeros(value: string): string {
  return value.replace(/^0+(?=\d)/, "");
}

// "1.234,56" / "-4,80" / "1234.56" / 1234.56 → number
function parseAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  let text = value.trim().replace(/\s/g, "").replace(/^R\$/, "");
  if (!text) return null;
  if (text.includes(",")) text = text.replace(/\./g, "").replace(",", ".");
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// "31/10/2026" or an Excel date serial → yyyy-mm-dd
function parseBrDate(value: unknown): string | null {
  if (typeof value === "number" && value > 20000 && value < 80000) {
    const date = new Date(Date.UTC(1899, 11, 30) + value * 86400000);
    return isoDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
  }
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return match ? isoDate(Number(match[3]), Number(match[2]), Number(match[1])) : null;
}

function addDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// Content-derived key: the same movement always produces the same key, so
// re-importing an overlapping statement inserts only what's new. The #n
// suffix keeps genuinely identical movements on the same day apart (BB
// charged the same consórcio installment twice on 10/11) — and still lines
// up across files, since every file lists a given day's lines in order.
function assignDedupeKeys(lines: Omit<StatementLine, "dedupe_key">[]): StatementLine[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const base = [line.posted_on, line.amount.toFixed(2), normalizeText(line.description), normalizeText(line.counterparty_name), digitsOnly(line.counterparty_doc)].join("|");
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { ...line, dedupe_key: `${base}#${occurrence}` };
  });
}

function periodOf(lines: { posted_on: string }[]): { start: string | null; end: string | null } {
  if (lines.length === 0) return { start: null, end: null };
  const dates = lines.map((l) => l.posted_on).sort();
  return { start: dates[0], end: dates[dates.length - 1] };
}

// ------------------------------------------------------------ xlsx reader

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}

function textOf(xml: string): string {
  return decodeXml(Array.from(xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g), (m) => m[1]).join(""));
}

function columnIndex(ref: string): number {
  const letters = ref.replace(/\d+/g, "");
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

// Minimal reader for the first worksheet of an .xlsx — enough for bank
// exports (strings, numbers, no formulas that matter). Regex-based rather
// than DOMParser so the same code also runs under Node.
export function readXlsxRows(data: Uint8Array): unknown[][] {
  const files = unzipSync(data);
  const read = (path: string) => (files[path] ? strFromU8(files[path]) : "");

  const shared = Array.from(read("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g), (m) => textOf(m[1]));

  const workbook = read("xl/workbook.xml");
  const rels = read("xl/_rels/workbook.xml.rels");
  const firstSheetRid = workbook.match(/<sheet\b[^>]*\br:id="([^"]+)"/)?.[1];
  let sheetPath = "xl/worksheets/sheet1.xml";
  if (firstSheetRid) {
    const rel = Array.from(rels.matchAll(/<Relationship\b[^>]*>/g), (m) => m[0]).find((tag) => tag.includes(`Id="${firstSheetRid}"`));
    const target = rel?.match(/Target="([^"]+)"/)?.[1];
    if (target) sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
  }

  const rows: unknown[][] = [];
  for (const rowMatch of read(sheetPath).matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const row: unknown[] = [];
    for (const cell of (rowMatch[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cell[1];
      const body = cell[2] ?? "";
      const ref = attrs.match(/\br="([A-Z]+\d+)"/)?.[1];
      const type = attrs.match(/\bt="([^"]+)"/)?.[1];
      const raw = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let value: unknown = null;
      if (type === "s" && raw !== undefined) value = shared[Number(raw)] ?? "";
      else if (type === "inlineStr") value = textOf(body);
      else if (type === "str" || type === "e") value = raw !== undefined ? decodeXml(raw) : "";
      else if (type === "b") value = raw === "1";
      else if (raw !== undefined) value = Number(raw);
      row[ref ? columnIndex(ref) : row.length] = value;
    }
    rows.push(row);
  }
  return rows;
}

// -------------------------------------------------------- Itaú Excel

export function isItauXlsx(rows: unknown[][]): boolean {
  const labels = rows.slice(0, 15).map((r) => String(r?.[0] ?? "").trim());
  return labels.includes("Agência:") && labels.includes("Conta:") && labels.includes("Data");
}

// Checked against all ten November/2026 Itaú exports: the running total
// matches the bank's own balance on every single day once "SALDO TOTAL"
// (or, when absent, "DISPONÍVEL DIA" + "BLOQUEADO" — blocked cheque
// deposits) is used as the reference. "SALDO EM CONTA CORRENTE" is the
// live balance at download time and can differ by a few cents of
// not-yet-posted AUT MAIS yield, so it's deliberately NOT checked.
export function parseItauXlsx(rows: unknown[][]): ParsedStatement {
  const header = (label: string) => String(rows.find((r) => String(r?.[0] ?? "").trim() === label)?.[1] ?? "").trim();
  const headerRow = rows.findIndex((r) => String(r?.[0] ?? "").trim() === "Data");
  if (headerRow < 0) throw new Error("Arquivo do Itaú sem a linha de cabeçalho \"Data\".");

  const raw: Omit<StatementLine, "dedupe_key">[] = [];
  let openingBalance: number | null = null;
  let openingDate: string | null = null;
  let running: number | null = null;
  let currentDay: string | null = null;
  let dayBalances: { total?: number; available?: number; blocked?: number } = {};
  let daysChecked = 0;
  const divergences: string[] = [];

  const closeDay = () => {
    if (currentDay === null || running === null) return;
    const reference =
      dayBalances.total !== undefined
        ? dayBalances.total
        : dayBalances.available !== undefined
          ? dayBalances.available + (dayBalances.blocked ?? 0)
          : undefined;
    if (reference === undefined) return;
    daysChecked += 1;
    if (Math.abs(round2(running) - reference) > 0.009) {
      divergences.push(`${currentDay.split("-").reverse().join("/")}: calculado ${round2(running).toFixed(2)}, banco ${reference.toFixed(2)}`);
    }
  };

  for (const row of rows.slice(headerRow + 1)) {
    const date = parseBrDate(row?.[0]);
    if (!date) continue;
    const label = String(row?.[1] ?? "").trim();
    const upper = normalizeText(label);
    const value = parseAmount(row?.[4]);
    const balance = parseAmount(row?.[5]) ?? value;

    if (date !== currentDay) {
      closeDay();
      currentDay = date;
      dayBalances = {};
    }

    if (upper.startsWith("SALDO")) {
      if (upper.startsWith("SALDO ANTERIOR")) {
        openingBalance = balance;
        openingDate = date;
        running = balance;
      } else if (upper === "SALDO TOTAL") dayBalances.total = balance ?? undefined;
      else if (upper.includes("DISPON")) dayBalances.available = balance ?? undefined;
      else if (upper.includes("BLOQUEADO")) dayBalances.blocked = balance ?? undefined;
      continue;
    }
    if (value === null) continue;

    raw.push({
      posted_on: date,
      description: label,
      counterparty_name: String(row?.[2] ?? "").trim(),
      counterparty_doc: String(row?.[3] ?? "").trim(),
      amount: round2(value),
    });
    if (running !== null) running += value;
  }
  closeDay();

  const lines = assignDedupeKeys(raw);
  const period = periodOf(lines);
  const ok = openingBalance === null ? null : divergences.length === 0;
  return {
    format: "ITAU_XLSX",
    bankCode: "341",
    agency: stripLeadingZeros(digitsOnly(header("Agência:"))),
    accountRef: header("Conta:"),
    holderName: header("Nome:"),
    lines,
    periodStart: period.start,
    periodEnd: period.end,
    openingBalance,
    openingDate,
    closingBalance: running === null ? null : round2(running),
    balanceCheck: {
      ok,
      daysChecked,
      note:
        ok === null
          ? "Arquivo sem SALDO ANTERIOR — não foi possível conferir os saldos."
          : ok
            ? `Saldo conferido em ${daysChecked} ${daysChecked === 1 ? "dia" : "dias"}.`
            : `Diferença de saldo em ${divergences.length} ${divergences.length === 1 ? "dia" : "dias"} — ${divergences.slice(0, 3).join("; ")}`,
    },
  };
}

// ------------------------------------------------------------------ OFX

// Files declare CHARSET:1252 but some (Itaú) are plain ASCII/UTF-8 — try
// strict UTF-8 first and fall back to Windows-1252 for BB's accented text.
export function decodeOfx(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return new TextDecoder("windows-1252").decode(data);
  }
}

export function isOfx(text: string): boolean {
  return /OFXHEADER|<OFX>/i.test(text.slice(0, 2000));
}

function ofxTag(block: string, tag: string): string | null {
  const match = block.match(new RegExp(`<${tag}>([^<\\r\\n]*)`, "i"));
  return match ? match[1].trim() : null;
}

function ofxDate(value: string | null): string | null {
  const match = value?.match(/^(\d{4})(\d{2})(\d{2})/);
  return match ? isoDate(Number(match[1]), Number(match[2]), Number(match[3])) : null;
}

// Itaú memos end in a formatted CPF/CNPJ; BB's carry the payer's CNPJ as
// 14 bare digits ("PIX - RECEBIDO - 10/11 09:42 59940971000164 GQ ...").
function extractDocument(text: string): string {
  const formatted = text.match(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{3}\.\d{3}\.\d{3}-\d{2}/);
  if (formatted) return formatted[0];
  const bare = text.match(/(?<!\d)\d{14}(?!\d)/);
  return bare ? bare[0] : "";
}

export function parseOfx(text: string): ParsedStatement {
  const bankCode = stripLeadingZeros(digitsOnly(ofxTag(text, "BANKID") ?? ""));
  const accountRef = ofxTag(text, "ACCTID") ?? "";
  const ledger = text.match(/<LEDGERBAL>([\s\S]*?)<\/LEDGERBAL>/i)?.[1] ?? "";
  const closingBalance = parseAmount(ofxTag(ledger, "BALAMT") ?? "");

  const raw: Omit<StatementLine, "dedupe_key">[] = [];
  let openingBalance: number | null = null;
  let openingDate: string | null = null;
  for (const match of text.matchAll(/<STMTTRN>([\s\S]*?)<\/STMTTRN>/gi)) {
    const block = match[1];
    const date = ofxDate(ofxTag(block, "DTPOSTED"));
    const amount = parseAmount(ofxTag(block, "TRNAMT") ?? "");
    const memo = ofxTag(block, "MEMO") ?? ofxTag(block, "NAME") ?? "";
    if (!date || amount === null) continue;
    // Itaú's OFX lists the previous balance as if it were a transaction.
    if (normalizeText(memo).startsWith("SALDO")) {
      if (normalizeText(memo).startsWith("SALDO ANTERIOR")) {
        openingBalance = round2(amount);
        openingDate = date;
      }
      continue;
    }
    raw.push({ posted_on: date, description: memo.replace(/\s+/g, " ").trim(), counterparty_name: "", counterparty_doc: extractDocument(memo), amount: round2(amount) });
  }

  const lines = assignDedupeKeys(raw);
  const period = periodOf(lines);
  // Without a SALDO ANTERIOR line, the opening balance is derived from the
  // ledger balance — approximate by however much moved after the last line
  // (the ledger is "as of download time", e.g. a few cents of yield).
  if (openingBalance === null && closingBalance !== null && period.start) {
    openingBalance = round2(closingBalance - lines.reduce((sum, l) => sum + l.amount, 0));
    openingDate = addDays(period.start, -1);
  }

  return {
    format: "OFX",
    bankCode,
    agency: stripLeadingZeros(digitsOnly(ofxTag(text, "BRANCHID") ?? "")),
    accountRef,
    holderName: "",
    lines,
    periodStart: period.start,
    periodEnd: period.end,
    openingBalance,
    openingDate,
    closingBalance,
    balanceCheck: { ok: null, daysChecked: 0, note: "OFX não traz saldo diário — confira o saldo final com o extrato do banco." },
  };
}

// ------------------------------------------------------- Bradesco Excel

export function isBradescoXls(rows: unknown[][]): boolean {
  const top = rows.slice(0, 12).map((r) => (r ?? []).map((c) => String(c ?? "")).join(" ")).join(" ");
  return /Bradesco/i.test(top) && /Extrato de:\s*Ag[êe]ncia:/i.test(top);
}

// Bradesco Net Empresa's .xls ("Extrato Mensal / Por Período"). Unlike its
// OFX it states the previous balance and the balance after EVERY line, so
// each line is verified — on November/2026 the OFX-derived opening was
// R$ 0,19 off (its ledger balance included Invest Fácil yield not yet
// posted); this file's own numbers are exact.
//
// Layout: header "Data | Lançamento | Dcto. | Crédito | Débito | Saldo",
// a SALDO ANTERIOR row, the lines, a "Total" row — then the same again
// under "Últimos Lançamentos" (continuing from where the first stopped),
// and finally "Saldos Invest Fácil / Plus", a different table (Data |
// Histórico | Valor) that's ignored. Débito values come already negative.
export function parseBradescoRows(rows: unknown[][]): ParsedStatement {
  const text = (v: unknown) => String(v ?? "").trim();
  const header = rows.map((r) => text(r?.[0])).find((c) => /Extrato de:/i.test(c)) ?? "";
  const agency = header.match(/Ag[êe]ncia:\s*([\d-]+)/i)?.[1] ?? "";
  const accountRef = header.match(/Conta:\s*([\d-]+)/i)?.[1] ?? "";

  const raw: Omit<StatementLine, "dedupe_key">[] = [];
  let inSection = false;
  let openingBalance: number | null = null;
  let openingDate: string | null = null;
  let running: number | null = null;
  let linesChecked = 0;
  const divergences: string[] = [];
  const days = new Set<string>();

  for (const row of rows) {
    const first = text(row?.[0]);
    const label = text(row?.[1]);
    if (first === "Data") {
      // Only the statement tables carry a "Saldo" column; the Invest Fácil
      // summary at the end doesn't, and must not be read as movements.
      inSection = (row ?? []).some((c) => /^Saldo/i.test(text(c))) && /Lan[çc]amento/i.test(label);
      continue;
    }
    if (!inSection) continue;
    if (/^Total/i.test(first)) {
      inSection = false;
      continue;
    }
    const date = parseBrDate(first);
    if (!date) continue;
    const balance = parseAmount(row?.[5]);

    if (normalizeText(label).startsWith("SALDO ANTERIOR")) {
      if (openingBalance === null) {
        openingBalance = balance;
        openingDate = date;
        running = balance;
      } else if (balance !== null && running !== null && Math.abs(round2(running) - balance) > 0.009) {
        divergences.push(`continuação em ${first}: calculado ${round2(running).toFixed(2)}, banco ${balance.toFixed(2)}`);
      }
      continue;
    }
    const credit = parseAmount(row?.[3]);
    const debit = parseAmount(row?.[4]);
    const amount = credit ?? (debit === null ? null : -Math.abs(debit));
    if (amount === null) continue;

    raw.push({ posted_on: date, description: label.replace(/\s+/g, " "), counterparty_name: "", counterparty_doc: "", amount: round2(amount) });
    if (running !== null) {
      running += amount;
      if (balance !== null) {
        linesChecked += 1;
        days.add(date);
        if (Math.abs(round2(running) - balance) > 0.009) divergences.push(`${first} ${label}: calculado ${round2(running).toFixed(2)}, banco ${balance.toFixed(2)}`);
      }
    }
  }

  const lines = assignDedupeKeys(raw);
  const period = periodOf(lines);
  const ok = openingBalance === null ? null : divergences.length === 0;
  return {
    format: "BRADESCO_XLS",
    bankCode: "237",
    agency: stripLeadingZeros(digitsOnly(agency)),
    accountRef,
    holderName: "",
    lines,
    periodStart: period.start,
    periodEnd: period.end,
    openingBalance,
    openingDate,
    closingBalance: running === null ? null : round2(running),
    balanceCheck: {
      ok,
      daysChecked: days.size,
      note:
        ok === null
          ? "Arquivo sem SALDO ANTERIOR — não foi possível conferir os saldos."
          : ok
            ? `Saldo conferido em todos os ${linesChecked} lançamentos (${days.size} dias).`
            : `Diferença de saldo — ${divergences.slice(0, 3).join("; ")}`,
    },
  };
}

// ------------------------------------------------------- dispatch

// Async only because the legacy .xls reader (SheetJS) is loaded on demand —
// it's large and only Bradesco needs it.
export async function parseStatementFile(fileName: string, data: Uint8Array): Promise<ParsedStatement> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".ofx")) {
    const text = decodeOfx(data);
    if (!isOfx(text)) throw new Error("O arquivo não parece ser um OFX válido.");
    return parseOfx(text);
  }
  if (lower.endsWith(".xlsx")) {
    const rows = readXlsxRows(data);
    if (!isItauXlsx(rows)) throw new Error("Planilha não reconhecida — o Excel aceito é o \"Extrato Lançamentos\" do Itaú (.xlsx) ou o extrato do Bradesco (.xls).");
    return parseItauXlsx(rows);
  }
  if (lower.endsWith(".xls")) {
    const { read, utils } = await import("xlsx");
    const workbook = read(data, { type: "array" });
    const rows = utils.sheet_to_json<unknown[]>(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: false, defval: null });
    if (!isBradescoXls(rows)) throw new Error("Planilha .xls não reconhecida — o .xls aceito é o extrato do Bradesco Net Empresa. Para o BB, use o OFX.");
    return parseBradescoRows(rows);
  }
  throw new Error("Formato não aceito. Use o Excel do Itaú (.xlsx), o Excel do Bradesco (.xls) ou OFX.");
}

// Which registered account a statement belongs to. Banks disagree on how
// they write the account: Itaú Excel "0097504-9", Itaú OFX "8934975049"
// (agency glued on), BB "6682-6", Bradesco "215667" (no check digit).
export function accountMatches(
  statement: Pick<ParsedStatement, "bankCode" | "accountRef">,
  account: { bank_code: string; account_number: string },
): boolean {
  if (stripLeadingZeros(digitsOnly(account.bank_code)) !== statement.bankCode) return false;
  const full = stripLeadingZeros(digitsOnly(account.account_number));
  const ref = stripLeadingZeros(digitsOnly(statement.accountRef));
  if (!full || !ref) return false;
  return ref === full || ref === full.slice(0, -1) || ref.endsWith(full);
}
