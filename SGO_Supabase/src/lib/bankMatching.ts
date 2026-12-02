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

export function nameTokens(text: string): Set<string> {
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

// ------------------------------------------------------ plain-language hints
//
// For what did NOT match, the likely reason — so the screen can say "the
// ERP has R$ 420,00 for this person, the bank paid R$ 464,00" instead of
// just "pendente". Hints only: nothing is linked or changed.
//   DATA  — same amount, but booked a few days further apart than the
//           automatic pass accepts (up to 20 days).
//   VALOR — same person (a shared name), close date, different amount.
//   NADA  — nothing in the other side resembles it.

export type HintKind = "DATA" | "VALOR" | "NADA";

export interface MatchHint {
  kind: HintKind;
  otherDate?: string;
  otherAmount?: number; // absolute value on the other side (summed, for a group)
  otherCount?: number; // how many items on the other side make up otherAmount
  difference?: number; // this side minus the other side, absolute amounts
}

const DATE_HINT_DAYS = 20;
const VALUE_HINT_DAYS = 5;

interface Side {
  id: string;
  date: string;
  amountAbs: number;
  names: Set<string>;
  out: boolean;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

// Both directions at once: hints for unmatched bank lines (looking at open
// titles) and for open titles (looking at unmatched bank lines). Only
// compares things moving the same way (money out <-> paid titles).
// "Same person" compares a bank line with the SUM of that person's open
// titles around that day, since one PIX often pays several titles — so
// R$ 768,00 + R$ 358,50 in the ERP against a R$ 1.126,00 PIX reads as
// "R$ 0,50 de diferença", not R$ 358,00.
export function explainUnmatched(
  lines: MatchBankLine[],
  titles: MatchTitle[],
): { lineHints: Map<string, MatchHint>; titleHints: Map<string, MatchHint> } {
  const titleSide: Side[] = titles.map((t) => ({ id: t.id, date: t.paid_on, amountAbs: t.paid_amount, names: nameTokens(t.description), out: t.kind === "PAGO" }));
  const lineSide: Side[] = lines.map((l) => ({
    id: l.id,
    date: l.posted_on,
    amountAbs: Math.abs(l.amount),
    names: nameTokens(`${l.counterparty_name} ${l.description}`),
    out: l.amount < 0,
  }));
  const lineHints = new Map<string, MatchHint>();
  const titleHints = new Map<string, MatchHint>();

  const sameAmount = (me: Side, others: Side[]) =>
    others
      .filter((o) => o.out === me.out && cents(o.amountAbs) === cents(me.amountAbs) && dayDiff(o.date, me.date) <= DATE_HINT_DAYS)
      .sort((a, b) => dayDiff(a.date, me.date) - dayDiff(b.date, me.date))[0];
  // Same person = the shorter of the two names is fully contained in the
  // other, up to two words ("ANA MARCIA" in "ANA MARCIA CARDOSO DOS
  // SANTOS"), so a shared first name alone ("MARIA") isn't enough.
  const sharesName = (a: Set<string>, b: Set<string>) => {
    const shared = [...a].filter((w) => b.has(w)).length;
    return shared > 0 && shared >= Math.min(2, a.size, b.size);
  };
  const samePerson = (me: Side, others: Side[]) =>
    others.filter((o) => o.out === me.out && dayDiff(o.date, me.date) <= VALUE_HINT_DAYS && sharesName(o.names, me.names));

  for (const line of lineSide) {
    const date = sameAmount(line, titleSide);
    if (date) {
      lineHints.set(line.id, { kind: "DATA", otherDate: date.date, otherAmount: date.amountAbs, otherCount: 1, difference: 0 });
      continue;
    }
    const person = samePerson(line, titleSide);
    if (person.length) {
      const sum = round2(person.reduce((s, t) => s + t.amountAbs, 0));
      const hint: MatchHint = { kind: "VALOR", otherDate: person[0].date, otherAmount: sum, otherCount: person.length, difference: round2(line.amountAbs - sum) };
      lineHints.set(line.id, hint);
      // The person's titles get the mirror image of the same explanation.
      for (const t of person) {
        if (!titleHints.has(t.id)) titleHints.set(t.id, { kind: "VALOR", otherDate: line.date, otherAmount: line.amountAbs, otherCount: person.length, difference: round2(sum - line.amountAbs) });
      }
      continue;
    }
    lineHints.set(line.id, { kind: "NADA" });
  }

  for (const title of titleSide) {
    if (titleHints.has(title.id)) continue;
    const date = sameAmount(title, lineSide);
    if (date) {
      titleHints.set(title.id, { kind: "DATA", otherDate: date.date, otherAmount: date.amountAbs, otherCount: 1, difference: 0 });
      continue;
    }
    const person = samePerson(title, lineSide).sort((a, b) => Math.abs(a.amountAbs - title.amountAbs) - Math.abs(b.amountAbs - title.amountAbs))[0];
    titleHints.set(
      title.id,
      person ? { kind: "VALOR", otherDate: person.date, otherAmount: person.amountAbs, otherCount: 1, difference: round2(title.amountAbs - person.amountAbs) } : { kind: "NADA" },
    );
  }
  return { lineHints, titleHints };
}
