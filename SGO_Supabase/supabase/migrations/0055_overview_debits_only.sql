-- Only money that LEFT the account needs a title: the finance team posts
-- paid titles (contas pagas) in the ERP, never received ones. Pending
-- credits (entradas) are therefore not "para conferir" — they no longer
-- count in pending_count. Everything else is unchanged from 0050.
-- If received titles are ever imported, credits still match them; they
-- just never show as a problem when they don't.

create or replace function bank_accounts_overview(p_month date default date_trunc('month', now())::date)
returns table (
  account_id uuid, entity_code text, nickname text, bank_name text, agency text, account_number text,
  import_format text, active boolean, erp_name text,
  opening_balance numeric, closing_balance numeric,
  credits numeric, debits numeric, transfers_in numeric, transfers_out numeric,
  line_count bigint, pending_count bigint, transfer_count bigint, ignored_count bigint, reconciled_count bigint,
  title_count bigint, title_pending_count bigint,
  last_import_at timestamptz, last_posted_on date
)
language plpgsql
security definer
stable
set search_path = public
as $$
declare
  v_start date := date_trunc('month', p_month)::date;
  v_end date := (date_trunc('month', p_month) + interval '1 month')::date;
begin
  perform require_bank_module();

  return query
    select a.id, e.code, a.nickname, a.bank_name, a.agency, a.account_number, a.import_format, a.active, a.erp_name,
      case when a.base_date is null then null
        else a.base_balance + coalesce((select sum(t.amount) from bank_transactions t where t.account_id = a.id and t.posted_on > a.base_date and t.posted_on < v_start), 0) end,
      case when a.base_date is null then null
        else a.base_balance + coalesce((select sum(t.amount) from bank_transactions t where t.account_id = a.id and t.posted_on > a.base_date and t.posted_on < v_end), 0) end,
      coalesce(sum(m.amount) filter (where m.amount > 0 and m.status <> 'TRANSFERENCIA'), 0),
      coalesce(sum(m.amount) filter (where m.amount < 0 and m.status <> 'TRANSFERENCIA'), 0),
      coalesce(sum(m.amount) filter (where m.amount > 0 and m.status = 'TRANSFERENCIA'), 0),
      coalesce(sum(m.amount) filter (where m.amount < 0 and m.status = 'TRANSFERENCIA'), 0),
      count(m.id),
      count(m.id) filter (where m.status = 'PENDENTE' and m.amount < 0),
      count(m.id) filter (where m.status = 'TRANSFERENCIA'),
      count(m.id) filter (where m.status = 'IGNORADO'),
      count(m.id) filter (where m.status = 'CONCILIADO'),
      (select count(*) from erp_titles et where et.account_id = a.id and et.paid_on >= v_start and et.paid_on < v_end),
      (select count(*) from erp_titles et where et.account_id = a.id and et.paid_on >= v_start and et.paid_on < v_end and et.status = 'PENDENTE'),
      (select max(i.imported_at) from bank_statement_imports i where i.account_id = a.id),
      (select max(t.posted_on) from bank_transactions t where t.account_id = a.id)
    from bank_accounts a
    join fin_entities e on e.id = a.entity_id
    left join bank_transactions m on m.account_id = a.id and m.posted_on >= v_start and m.posted_on < v_end
    where a.company_id = current_company()
    group by a.id, e.code
    order by e.code, a.nickname, a.bank_name;
end;
$$;
revoke execute on function bank_accounts_overview(date) from anon, public;
