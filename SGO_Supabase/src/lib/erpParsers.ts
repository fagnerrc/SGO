// Reader for the company side of the reconciliation: the ERP's (Átrio /
// Alltomatize) "Relatório de titulos pagos" export, a legacy .xls. Pure
// on purpose, same as bankParsers.ts — runs in the browser at import time
// and under Node against the real November/2026 report.
//
// Layout (one sheet, "Dados"): company name, report title, a line with
// "CNPJ EMPRESA:...", then the header row (Tipo, Numero, Seq, Fornecedor,
// Emissao, Vencimento, Dt. Pgto, Complemento, Valor, Juros, Desconto,
// Valor Pago, Documento, Conta), one row per title, and summary blocks at
// the end (rows whose first cell isn't a number — skipped). "Conta" reads
// "ITAU TB / EM PIX": the ERP's name for the bank account, then how it
// was paid. Titles sharing a "Documento" left the bank as ONE movement.

import { read, utils } from "xlsx";

export interface ErpTitle {
  tipo: string;
  numero: string;
  seq: string;
  party: string;
  issued_on: string | null;
  due_on: string | null;
  paid_on: string;
  description: string;
  amount: number;
  interest: number;
  discount: number;
  paid_amount: number;
  document: string;
  erp_account: string;
  payment_method: string;
  dedupe_key: string;
}

export interface ParsedErpReport {
  kind: "PAGO" | "RECEBIDO";
  companyName: string;
  cnpj: string; // digits only
  titles: ErpTitle[];
  periodStart: string | null;
  periodEnd: string | null;
  total: number;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(value);
  return String(value).trim();
}

function cellNumber(value: unknown): number {
  if (typeof value === "number") return value;
  const text = cellText(value).replace(/\./g, "").replace(",", ".");
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

function brDate(value: unknown): string | null {
  const match = cellText(value).match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : null;
}

function normalize(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

// Header aliases, so the "recebidos" variant of the same report (Cliente /
// Dt. Receb / Valor Recebido) reads with the same code.
const COLUMNS: Record<keyof Omit<ErpTitle, "dedupe_key" | "erp_account" | "payment_method"> | "conta", string[]> = {
  tipo: ["TIPO"],
  numero: ["NUMERO", "NUMERO TITULO"],
  seq: ["SEQ"],
  party: ["FORNECEDOR", "CLIENTE", "SACADO"],
  issued_on: ["EMISSAO"],
  due_on: ["VENCIMENTO"],
  paid_on: ["DT. PGTO", "DT PGTO", "DATA PGTO", "DT. RECEB", "DT RECEB", "DATA RECEB", "DT. RECEBIMENTO", "DT. BAIXA"],
  description: ["COMPLEMENTO", "HISTORICO"],
  amount: ["VALOR"],
  interest: ["JUROS"],
  discount: ["DESCONTO"],
  paid_amount: ["VALOR PAGO", "VALOR RECEBIDO", "VALOR BAIXADO"],
  document: ["DOCUMENTO"],
  conta: ["CONTA"],
};

export function isErpTitlesReport(rows: unknown[][]): boolean {
  const top = rows.slice(0, 6).map((r) => normalize(cellText(r?.[0]))).join(" ");
  return /RELATORIO DE TITULOS (PAGOS|RECEBIDOS)/.test(top);
}

export function parseErpTitlesReport(rows: unknown[][]): ParsedErpReport {
  const top = rows.slice(0, 6).map((r) => cellText(r?.[0]));
  const kind = /RECEBIDOS/.test(normalize(top.join(" "))) ? "RECEBIDO" : "PAGO";
  const cnpjMatch = top.join(" ").match(/CNPJ EMPRESA:\s*([\d./-]+)/i);
  const headerIndex = rows.findIndex((r) => normalize(cellText(r?.[0])) === "TIPO");
  if (headerIndex < 0) throw new Error("Relatório sem a linha de cabeçalho (Tipo, Numero, ...).");

  const header = (rows[headerIndex] ?? []).map((c) => normalize(cellText(c)));
  const col = {} as Record<keyof typeof COLUMNS, number>;
  for (const [key, aliases] of Object.entries(COLUMNS) as [keyof typeof COLUMNS, string[]][]) {
    col[key] = header.findIndex((h) => aliases.includes(h));
  }
  for (const required of ["paid_on", "paid_amount", "conta"] as const) {
    if (col[required] < 0) throw new Error(`Coluna obrigatória não encontrada no relatório: ${COLUMNS[required][0]}.`);
  }

  const titles: ErpTitle[] = [];
  const seen = new Map<string, number>();
  for (const row of rows.slice(headerIndex + 1)) {
    // Title rows start with a numeric "Tipo"; summary blocks don't.
    if (typeof row?.[0] !== "number" && !/^\d+$/.test(cellText(row?.[0]))) continue;
    const paidOn = brDate(row[col.paid_on]);
    if (!paidOn) continue;
    const [account, method] = cellText(row[col.conta]).split("/").map((part) => part.replace(/\s+/g, " ").trim());
    const title: Omit<ErpTitle, "dedupe_key"> = {
      tipo: cellText(row[col.tipo]),
      numero: col.numero >= 0 ? cellText(row[col.numero]) : "",
      seq: col.seq >= 0 ? cellText(row[col.seq]) : "",
      party: col.party >= 0 ? cellText(row[col.party]) : "",
      issued_on: col.issued_on >= 0 ? brDate(row[col.issued_on]) : null,
      due_on: col.due_on >= 0 ? brDate(row[col.due_on]) : null,
      paid_on: paidOn,
      description: col.description >= 0 ? cellText(row[col.description]) : "",
      amount: Math.round(cellNumber(row[col.amount]) * 100) / 100,
      interest: col.interest >= 0 ? Math.round(cellNumber(row[col.interest]) * 100) / 100 : 0,
      discount: col.discount >= 0 ? Math.round(cellNumber(row[col.discount]) * 100) / 100 : 0,
      paid_amount: Math.round(cellNumber(row[col.paid_amount]) * 100) / 100,
      document: col.document >= 0 ? cellText(row[col.document]) : "",
      erp_account: normalize(account ?? ""),
      payment_method: normalize(method ?? ""),
    };
    // Tipo/Numero/Seq identifies a title in the ERP; the payment date and
    // amount are part of the key so a partial payment of the same title
    // on another day is still its own line.
    const base = [kind, title.tipo, title.numero, title.seq, title.paid_on, title.paid_amount.toFixed(2), title.document].join("|");
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    titles.push({ ...title, dedupe_key: `${base}#${occurrence}` });
  }

  const dates = titles.map((t) => t.paid_on).sort();
  return {
    kind,
    companyName: top[0] ?? "",
    cnpj: cnpjMatch ? cnpjMatch[1].replace(/\D/g, "") : "",
    titles,
    periodStart: dates[0] ?? null,
    periodEnd: dates[dates.length - 1] ?? null,
    total: Math.round(titles.reduce((sum, t) => sum + t.paid_amount, 0) * 100) / 100,
  };
}

export function parseErpFile(fileName: string, data: Uint8Array): ParsedErpReport {
  if (!/\.(xls|xlsx)$/i.test(fileName)) throw new Error("Use o relatório do sistema em Excel (.xls ou .xlsx).");
  const workbook = read(data, { type: "array", cellDates: false });
  const sheet = workbook.Sheets[workbook.SheetNames.find((n) => normalize(n) === "DADOS") ?? workbook.SheetNames[0]];
  const rows = utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: null });
  if (!isErpTitlesReport(rows)) throw new Error("Relatório não reconhecido — use o \"Relatório de titulos pagos\" do sistema.");
  const report = parseErpTitlesReport(rows);
  if (report.titles.length === 0) throw new Error("Nenhum título encontrado no relatório.");
  return report;
}
