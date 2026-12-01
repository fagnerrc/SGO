// Automatic matching of ERP titles (the company side) to bank lines.
// Pure — the result is a list of proposed links that the database
// re-validates one by one (reconcile_bank_transaction, 0050).
//
// Calibrated on November/2026 (Q4, 676 paid titles): 97% matched. Three
// passes, per account, each only looking at what earlier passes left:
//   1. Every title sharing a "Documento" on the same payment date, summed,
//      equals one bank line (a batch of boletos paid in one go).
//   2. A single title equals one bank line.
//   3. Several titles for the same person, paid together as one PIX: the
//      bank line's counterparty shares a name with the titles' text
//      ("AJUDA DE CUSTO EMILY ALMEIDA" + another → "PIX ... EMILLY ALMEIDA
//      DE SOUZA") and a subset of them sums to the bank amount.
// Amounts must match to the cent; dates within MAX_DAYS (closest wins).

export interface MatchBankLine {
  id: string;
  account_id: string;
  posted_on: string;
  amount: number;
  description: string;
  counterparty_name: string;
}

export interface MatchTitle {
  id: string;
  account_id: string | null;
  kind: "PAGO" | "RECEBIDO";
  paid_on: string;
  paid_amount: number;
  document: string;
  description: string;
}

export interface MatchLink {
  transaction_id: string;
  title_ids: string[];
}

const MAX_DAYS = 3;
const PERSON_MAX_DAYS = 1;
const PERSON_MAX_CANDIDATES = 12; // subset search is 2^n

// Words that say what a payment is for, not who it's to — plus surnames
// so common here that sharing one proves nothing.
const STOPWORDS = new Set([
  "AJUDA", "CUSTO", "CUSTA", "PAGAMENTO", "PAGTO", "SALARIO", "DESPESA", "PESSOAL", "ENVIADO", "RECEBIDO",
  "LTDA", "PARA", "COMISSAO", "PREMIO", "GUELTA", "VALE", "ADIANTAMENTO", "BOLETO", "TARIFA", "COBRANCA",
  "SANTOS", "SILVA", "JESUS", "SOUZA", "OLIVEIRA", "PEREIRA", "COSTA", "LIMA", "ALVES", "FERREIRA", "RODRIGUES",
]);

const cents = (value: number) => Math.round(value * 100);
const dayDiff = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

function nameTokens(text: string): Set<string> {
  return new Set(
    text
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toUpperCase()
      .split(/[^A-Z]+/)
      .filter((word) => word.length >= 4 && !STOPWORDS.has(word)),
  );
}

// The bank amount a title (or titles) should produce: paid titles leave
// the account (negative), received ones arrive (positive).
const signed = (title: MatchTitle) => (title.kind === "PAGO" ? -cents(title.paid_amount) : cents(title.paid_amount));

export function matchTitles(bankLines: MatchBankLine[], titles: MatchTitle[]): MatchLink[] {
  const links: MatchLink[] = [];
  const usedLines = new Set<string>();
  const usedTitles = new Set<string>();

  const linesByAccount = new Map<string, MatchBankLine[]>();
  for (const line of bankLines) linesByAccount.set(line.account_id, [...(linesByAccount.get(line.account_id) ?? []), line]);

  const closestLine = (accountId: string, amountCents: number, date: string, maxDays: number) =>
    (linesByAccount.get(accountId) ?? [])
      .filter((l) => !usedLines.has(l.id) && cents(l.amount) === amountCents && dayDiff(l.posted_on, date) <= maxDays)
      .sort((a, b) => dayDiff(a.posted_on, date) - dayDiff(b.posted_on, date) || a.posted_on.localeCompare(b.posted_on))[0];

  const take = (line: MatchBankLine, group: MatchTitle[]) => {
    usedLines.add(line.id);
    for (const t of group) usedTitles.add(t.id);
    links.push({ transaction_id: line.id, title_ids: group.map((t) => t.id) });
  };

  const open = titles.filter((t) => t.account_id);

  // 1. document groups
  const groups = new Map<string, MatchTitle[]>();
  for (const t of open) {
    if (!t.document) continue;
    const key = `${t.account_id}|${t.kind}|${t.document}|${t.paid_on}`;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const line = closestLine(group[0].account_id!, group.reduce((sum, t) => sum + signed(t), 0), group[0].paid_on, MAX_DAYS);
    if (line) take(line, group);
  }

  // 2. single titles
  for (const t of open) {
    if (usedTitles.has(t.id)) continue;
    const line = closestLine(t.account_id!, signed(t), t.paid_on, MAX_DAYS);
    if (line) take(line, [t]);
  }

  // 3. same person, several titles, one bank line
  for (const line of bankLines) {
    if (usedLines.has(line.id)) continue;
    const lineNames = nameTokens(`${line.counterparty_name} ${line.description}`);
    if (lineNames.size === 0) continue;
    const candidates = open.filter(
      (t) =>
        !usedTitles.has(t.id) &&
        t.account_id === line.account_id &&
        dayDiff(t.paid_on, line.posted_on) <= PERSON_MAX_DAYS &&
        Math.sign(signed(t)) === Math.sign(line.amount) &&
        [...nameTokens(t.description)].some((w) => lineNames.has(w)),
    );
    if (candidates.length < 2 || candidates.length > PERSON_MAX_CANDIDATES) continue;
    const target = cents(line.amount);
    for (let mask = 1; mask < 1 << candidates.length; mask++) {
      let sum = 0;
      for (let i = 0; i < candidates.length; i++) if (mask & (1 << i)) sum += signed(candidates[i]);
      if (sum === target) {
        take(line, candidates.filter((_, i) => mask & (1 << i)));
        break;
      }
    }
  }

  return links;
}
