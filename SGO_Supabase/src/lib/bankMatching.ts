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

const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z]+/g, " ");

export function nameTokens(text: string): Set<string> {
  return new Set(
    plain(text)
      .split(" ")
      .filter((word) => word.length >= 4 && !STOPWORDS.has(word)),
  );
}

// Name rules saved by whoever reconciles (bank_name_rules, 0054): an ERP
// name and a bank name that are the same person (a nickname, or the
// salesperson's own company — GLAUBER ↔ PACHECO REPRESENTACOES), or that
// look alike but are different people (MAURO ≠ MAURINA). Both texts are
// stored in plainName() form.
export interface NameRule {
  erp_name: string;
  bank_name: string;
  same_person: boolean;
}

export const plainName = (text: string) => plain(text).trim().replace(/ +/g, " ");

const hasWords = (haystack: string, needle: string) => ` ${plainName(haystack)} `.includes(` ${plainName(needle)} `);
const bankText = (line: Pick<MatchBankLine, "counterparty_name" | "description">) => `${line.counterparty_name} ${line.description}`;

// The bank payee, when a "different people" rule forbids this pair.
function wrongPerson(title: Pick<MatchTitle, "description">, line: Pick<MatchBankLine, "counterparty_name" | "description">, rules: NameRule[]): string | null {
  for (const r of rules) {
    if (!r.same_person && hasWords(title.description, r.erp_name) && hasWords(bankText(line), r.bank_name)) {
      return (line.counterparty_name || line.description).trim();
    }
  }
  return null;
}

// Name words of a bank line, plus the ERP name of any "same person" rule
// whose bank name appears in it.
function lineNameTokens(line: Pick<MatchBankLine, "counterparty_name" | "description">, rules: NameRule[]): Set<string> {
  const text = bankText(line);
  const tokens = nameTokens(text);
  for (const r of rules) if (r.same_person && hasWords(text, r.bank_name)) for (const w of plainName(r.erp_name).split(" ")) tokens.add(w);
  return tokens;
}

// Names are typed by hand on both sides and often differ by one letter
// (ROSEMERI × ROSIMERI, ROSIMERE × ROSIMERI): one edit apart counts as the
// same name, within the limits in sameWord().
function oneEditApart(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

// A swapped letter is accepted from 5 letters up (ROSEMERI × ROSIMERI);
// an extra/missing letter only from 6 up, since short names collide too
// easily that way (MARIA × MARCIA are different people).
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (a.length === b.length) return shorter >= 5 && oneEditApart(a, b);
  return shorter >= 6 && oneEditApart(a, b);
}

// How many words of `a` have a match in `b`.
function sharedWords(a: Set<string>, b: Set<string>): number {
  let count = 0;
  for (const w of a) if ([...b].some((x) => sameWord(w, x))) count++;
  return count;
}

// The bank amount a title (or titles) should produce: paid titles leave
// the account (negative), received ones arrive (positive).
const signed = (title: MatchTitle) => (title.kind === "PAGO" ? -cents(title.paid_amount) : cents(title.paid_amount));

export function matchTitles(bankLines: MatchBankLine[], titles: MatchTitle[], rules: NameRule[] = []): MatchLink[] {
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

  // Every possible single title→line pair (same amount, close date),
  // scored by how many name words they share. Same-amount payments on one
  // day are common (ten R$ 414,00 ajudas de custo on 10/11), so pairs are
  // never taken in file order: Maria Divina's title goes to Maria Divina's
  // PIX, not to whichever R$ 414,00 came first.
  const pairs: { t: MatchTitle; l: MatchBankLine; score: number; days: number }[] = [];
  for (const t of open) {
    const titleNames = nameTokens(t.description);
    for (const l of linesByAccount.get(t.account_id!) ?? []) {
      if (cents(l.amount) !== signed(t)) continue;
      const days = dayDiff(l.posted_on, t.paid_on);
      if (days > MAX_DAYS || wrongPerson(t, l, rules)) continue;
      pairs.push({ t, l, score: sharedWords(titleNames, lineNameTokens(l, rules)), days });
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.days - b.days || a.l.posted_on.localeCompare(b.l.posted_on));
  const takePairs = (minScore: number) => {
    for (const pair of pairs) {
      if (pair.score < minScore || usedTitles.has(pair.t.id) || usedLines.has(pair.l.id)) continue;
      take(pair.l, [pair.t]);
    }
  };

  // 1. a single title whose name matches the bank line — the strongest
  //    evidence there is, so it goes before any sum can claim that line
  //    (a document's R$ 300 + R$ 100 must not take Fabiana's R$ 400 PIX).
  takePairs(1);

  // 2. document groups: the still-open titles sharing a "Documento" on the
  //    same payment date, summed, equal one bank line (a batch of boletos).
  const groups = new Map<string, MatchTitle[]>();
  for (const t of open) {
    if (!t.document || usedTitles.has(t.id)) continue;
    const key = `${t.account_id}|${t.kind}|${t.document}|${t.paid_on}`;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const line = closestLine(group[0].account_id!, group.reduce((sum, t) => sum + signed(t), 0), group[0].paid_on, MAX_DAYS);
    if (line && !group.some((t) => wrongPerson(t, line, rules))) take(line, group);
  }

  // 3. single titles by amount alone (tariffs, boletos — no name to compare).
  takePairs(0);

  // 4. same person, several titles, one bank line
  for (const line of bankLines) {
    if (usedLines.has(line.id)) continue;
    const lineNames = lineNameTokens(line, rules);
    if (lineNames.size === 0) continue;
    const candidates = open.filter(
      (t) =>
        !usedTitles.has(t.id) &&
        t.account_id === line.account_id &&
        dayDiff(t.paid_on, line.posted_on) <= PERSON_MAX_DAYS &&
        Math.sign(signed(t)) === Math.sign(line.amount) &&
        !wrongPerson(t, line, rules) &&
        sharedWords(nameTokens(t.description), lineNames) > 0,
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
//   PESSOA — same amount and date, but paid to someone a "different
//            people" rule says is NOT the title's person: a payment error.
//   NADA  — nothing in the other side resembles it.

export type HintKind = "PESSOA" | "DATA" | "VALOR" | "NADA";

export interface MatchHint {
  kind: HintKind;
  otherDate?: string;
  otherAmount?: number; // absolute value on the other side (summed, for a group)
  otherCount?: number; // how many items on the other side make up otherAmount
  difference?: number; // this side minus the other side, absolute amounts
  otherName?: string; // PESSOA: the other side's name (title text / bank payee)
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
  rules: NameRule[] = [],
): { lineHints: Map<string, MatchHint>; titleHints: Map<string, MatchHint> } {
  const titleSide: Side[] = titles.map((t) => ({ id: t.id, date: t.paid_on, amountAbs: t.paid_amount, names: nameTokens(t.description), out: t.kind === "PAGO" }));
  const lineSide: Side[] = lines.map((l) => ({
    id: l.id,
    date: l.posted_on,
    amountAbs: Math.abs(l.amount),
    names: lineNameTokens(l, rules),
    out: l.amount < 0,
  }));
  const lineHints = new Map<string, MatchHint>();
  const titleHints = new Map<string, MatchHint>();

  // Wrong person first: it is the one real error among the hints.
  for (const l of lines) {
    for (const t of titles) {
      if (titleHints.has(t.id) || (t.kind === "PAGO") !== l.amount < 0 || cents(Math.abs(l.amount)) !== cents(t.paid_amount)) continue;
      if (dayDiff(l.posted_on, t.paid_on) > MAX_DAYS) continue;
      const payee = wrongPerson(t, l, rules);
      if (!payee) continue;
      lineHints.set(l.id, { kind: "PESSOA", otherDate: t.paid_on, otherAmount: t.paid_amount, otherCount: 1, difference: 0, otherName: t.description });
      titleHints.set(t.id, { kind: "PESSOA", otherDate: l.posted_on, otherAmount: Math.abs(l.amount), otherCount: 1, difference: 0, otherName: payee });
      break;
    }
  }

  const sameAmount = (me: Side, others: Side[]) =>
    others
      .filter((o) => o.out === me.out && cents(o.amountAbs) === cents(me.amountAbs) && dayDiff(o.date, me.date) <= DATE_HINT_DAYS)
      .sort((a, b) => dayDiff(a.date, me.date) - dayDiff(b.date, me.date))[0];
  // Same person = the shorter of the two names is fully contained in the
  // other, up to two words ("ANA MARCIA" in "ANA MARCIA CARDOSO DOS
  // SANTOS"), so a shared first name alone ("MARIA") isn't enough.
  const sharesName = (a: Set<string>, b: Set<string>) => {
    const shared = sharedWords(a, b);
    return shared > 0 && shared >= Math.min(2, a.size, b.size);
  };
  const samePerson = (me: Side, others: Side[]) =>
    others.filter((o) => o.out === me.out && dayDiff(o.date, me.date) <= VALUE_HINT_DAYS && sharesName(o.names, me.names));

  for (const line of lineSide) {
    if (lineHints.has(line.id)) continue;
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

// ------------------------------------------------------- "confira a pessoa"
//
// A line matched by amount alone, paid by PIX/TED to a named payee that
// shares no name with its titles ("COMISSAO Q4 MULTI CLAUDIA" × "CM
// REPRESENTACOES DE VENDAS LTDA"). The amount proves a lot but not who got
// the money, so the screen asks a person to confirm once; the answer
// becomes a rule and the question doesn't come back.
export function needsPersonCheck(
  line: Pick<MatchBankLine, "counterparty_name" | "description">,
  titles: { description: string; payment_method?: string }[],
  rules: NameRule[],
): boolean {
  if (!line.counterparty_name.trim() || titles.length === 0) return false;
  const transfer = / (PIX|TED|DOC) /.test(` ${plainName(line.description)} `) || titles.some((t) => /PIX|TED/.test(plainName(t.payment_method ?? "")));
  if (!transfer) return false;
  const lineNames = lineNameTokens(line, rules);
  return !titles.some((t) => sharedWords(nameTokens(t.description), lineNames) > 0);
}

// Words of a title that aren't the person: what it's for, which brand/store.
const NOT_A_NAME = new Set([
  "DESP", "ACAO", "BONUS", "ABERTURA", "MULTI", "VONA", "FREE", "SALARIO", "MATERIAL", "CARRO", "VEND", "AJUDA", "CUSTO",
  "ENVIO", "MERCADO", "LIVRE", "ALGODAO", "DOCE", "CHARME", "VIGOR", "LIMPEZA", "ALUGUEL", "MAQUINA", "COMP",
]);

// Best guess at the person's name inside a title description — only to
// pre-fill the rule form; the user can change it.
export function guessErpName(description: string): string {
  const head = plainName(description.split(/\s-\s|\s-|-\s/)[0]);
  const words = [...nameTokens(head)].filter((w) => !NOT_A_NAME.has(w));
  return words.length ? words[words.length - 1] : head;
}
