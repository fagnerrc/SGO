-- SGO on Supabase — Conciliação: Bradesco passa a entrar pelo Excel.
--
-- Bradesco's OFX has no previous balance, so the opening had to be derived
-- from its ledger balance — which, on November/2026, carried R$ 0,19 of
-- Invest Fácil yield not present in any line, leaving every computed
-- balance R$ 0,19 off. Its .xls export states the previous balance and the
-- balance after every line (parsed and checked line by line in
-- src/lib/bankParsers.ts), so Bradesco accounts switch to it.

alter table bank_accounts drop constraint bank_accounts_import_format_check;
alter table bank_accounts add constraint bank_accounts_import_format_check
  check (import_format in ('ITAU_XLSX', 'OFX', 'BRADESCO_XLS'));

-- Only accounts with nothing imported yet: lines already brought in via
-- OFX carry OFX-shaped dedupe keys, and mixing formats would duplicate them.
update bank_accounts a set import_format = 'BRADESCO_XLS'
  where a.bank_code = '237' and a.import_format = 'OFX'
    and not exists (select 1 from bank_transactions t where t.account_id = a.id);
