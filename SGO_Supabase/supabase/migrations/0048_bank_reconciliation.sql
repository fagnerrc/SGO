-- SGO on Supabase — Conciliação bancária, fase 1: contas, importação de
-- extratos e transferências internas.
--
-- The group runs several legal entities (GQ, Q4, DNN — each its own
-- CNPJ) under the single SGO company "Grupo Quintao", so `fin_entities`
-- sits between `companies` and `bank_accounts` instead of adding real
-- SGO companies: the same users and logins cover every entity, and a
-- money move between two of them is still an *internal* transfer.
--
-- Statement files are parsed in the browser (Itaú's Excel export, OFX
-- for BB/Bradesco — see src/lib/bank.ts) and arrive here as plain JSON
-- lines. Re-importing the same or an overlapping file is expected (a
-- statement downloaded mid-day, then again the next morning), so every
-- line carries a content-derived `dedupe_key` and the unique index on
-- (account_id, dedupe_key) silently drops what's already there — no
-- separate "was this file imported before?" bookkeeping needed.
--
-- Access: financial data, so only privileged roles (admin/diretoria/
-- auditoria) — reads through RLS, writes only through the SECURITY
-- DEFINER RPCs below, same split as every other module.

create table fin_entities (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id),
  code text not null,
  legal_name text not null,
  cnpj text not null,
  created_at timestamptz not null default now(),
  unique (company_id, code),
  unique (company_id, cnpj)
);

create table bank_accounts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id),
  entity_id uuid not null references fin_entities (id),
  nickname text not null,
  bank_code text not null,
  bank_name text not null,
  agency text not null,
  account_number text not null,
  -- Which statement format this account is fed with. One format per
  -- account on purpose: the same movement imported once via Excel and
  -- once via OFX would carry different descriptions and slip past the
  -- dedupe key.
  import_format text not null check (import_format in ('ITAU_XLSX', 'OFX')),
  -- Balance anchor: the balance at the END of base_date. The account's
  -- balance on any later day is base_balance + every transaction after
  -- base_date — set by the earliest import (see import_bank_statement).
  base_balance numeric(14, 2),
  base_date date,
  active boolean not null default true,
  created_by uuid references profiles (id),
  created_at timestamptz not null default now(),
  unique (company_id, bank_code, agency, account_number)
);
create index bank_accounts_entity_idx on bank_accounts (entity_id);

create table bank_statement_imports (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id),
  account_id uuid not null references bank_accounts (id),
  file_name text not null,
  source_format text not null,
  period_start date,
  period_end date,
  opening_balance numeric(14, 2),
  closing_balance numeric(14, 2),
  total_lines integer not null default 0,
  inserted_lines integer not null default 0,
  duplicate_lines integer not null default 0,
  -- null = the format carries no per-day balances to verify against (OFX)
  balance_check_ok boolean,
  balance_check_note text not null default '',
  imported_by uuid references profiles (id),
  imported_at timestamptz not null default now()
);
create index bank_statement_imports_account_idx on bank_statement_imports (account_id, imported_at desc);

create table bank_transactions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id),
  account_id uuid not null references bank_accounts (id),
  import_id uuid references bank_statement_imports (id),
  posted_on date not null,
  description text not null,
  counterparty_name text not null default '',
  counterparty_doc text not null default '',
  amount numeric(14, 2) not null,
  dedupe_key text not null,
  status text not null default 'PENDENTE' check (status in ('PENDENTE', 'CONCILIADO', 'TRANSFERENCIA', 'IGNORADO')),
  transfer_pair_id uuid references bank_transactions (id),
  note text not null default '',
  status_by uuid references profiles (id),
  status_at timestamptz,
  created_at timestamptz not null default now(),
  unique (account_id, dedupe_key)
);
create index bank_transactions_account_date_idx on bank_transactions (account_id, posted_on);
create index bank_transactions_company_status_idx on bank_transactions (company_id, status, posted_on);

alter table fin_entities enable row level security;
alter table bank_accounts enable row level security;
alter table bank_statement_imports enable row level security;
alter table bank_transactions enable row level security;

create policy fin_entities_select on fin_entities for select
  using (company_id = current_company() and is_privileged());
create policy bank_accounts_select on bank_accounts for select
  using (company_id = current_company() and is_privileged());
create policy bank_statement_imports_select on bank_statement_imports for select
  using (company_id = current_company() and is_privileged());
create policy bank_transactions_select on bank_transactions for select
  using (company_id = current_company() and is_privileged());

create function digits_only(p_value text)
returns text
language sql
immutable
as $$
  select regexp_replace(coalesce(p_value, ''), '\D', '', 'g');
$$;
revoke execute on function digits_only(text) from anon, public;

create function create_bank_account(
  p_entity_id uuid, p_nickname text, p_bank_code text, p_bank_name text,
  p_agency text, p_account_number text, p_import_format text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account bank_accounts;
begin
  if not is_privileged() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  if not exists (select 1 from fin_entities where id = p_entity_id and company_id = current_company()) then
    raise exception 'SGO_INVALID_ENTITY: empresa inválida';
  end if;
  if coalesce(trim(p_nickname), '') = '' then
    raise exception 'SGO_NAME_REQUIRED: informe o nome da conta';
  end if;
  if coalesce(trim(p_agency), '') = '' or coalesce(trim(p_account_number), '') = '' then
    raise exception 'SGO_ACCOUNT_REQUIRED: informe agência e conta';
  end if;

  insert into bank_accounts (company_id, entity_id, nickname, bank_code, bank_name, agency, account_number, import_format, created_by)
    values (current_company(), p_entity_id, trim(p_nickname), trim(p_bank_code), trim(p_bank_name), trim(p_agency), trim(p_account_number), p_import_format, auth.uid())
    returning * into v_account;
  return to_jsonb(v_account);
exception
  when unique_violation then
    raise exception 'SGO_DUPLICATE_ACCOUNT: essa conta já está cadastrada';
end;
$$;
revoke execute on function create_bank_account(uuid, text, text, text, text, text, text) from anon, public;

create function update_bank_account(p_account_id uuid, p_nickname text, p_active boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account bank_accounts;
begin
  if not is_privileged() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  if coalesce(trim(p_nickname), '') = '' then
    raise exception 'SGO_NAME_REQUIRED: informe o nome da conta';
  end if;
  update bank_accounts set nickname = trim(p_nickname), active = coalesce(p_active, active)
    where id = p_account_id and company_id = current_company()
    returning * into v_account;
  if not found then
    raise exception 'SGO_NOT_FOUND: conta não encontrada';
  end if;
  return to_jsonb(v_account);
end;
$$;
revoke execute on function update_bank_account(uuid, text, boolean) from anon, public;

-- Pairs a money move that leaves one of the group's accounts with the one
-- that lands in another. A candidate is any PENDENTE line whose
-- counterparty document — or, failing that, whose description (BB's
-- "PIX - RECEBIDO ... 59940971000164 GQ DISTRIBU") — carries one of the
-- group's own CNPJs. It's paired with a PENDENTE line of the exact
-- opposite amount, in a different account, at most 3 days apart; only
-- ONE side needs the CNPJ, since Bradesco's descriptions carry none.
-- Closest date wins, then oldest first, so re-running is deterministic
-- and idempotent (paired lines are no longer PENDENTE).
create function match_internal_transfers()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_company uuid := current_company();
  v_cnpjs text[];
  v_tx record;
  v_pair uuid;
  v_count integer := 0;
begin
  if not is_privileged() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  select array_agg(digits_only(cnpj)) into v_cnpjs from fin_entities where company_id = v_company;
  if v_cnpjs is null then
    return 0;
  end if;

  for v_tx in
    select t.id, t.account_id, t.amount, t.posted_on
    from bank_transactions t
    where t.company_id = v_company and t.status = 'PENDENTE' and t.amount < 0
      and (digits_only(t.counterparty_doc) = any (v_cnpjs)
           or exists (select 1 from unnest(v_cnpjs) c where digits_only(t.description) like '%' || c || '%'))
    order by t.posted_on, t.id
  loop
    -- The outgoing side may already have been consumed as the pair of an
    -- earlier iteration's incoming candidate below.
    continue when not exists (select 1 from bank_transactions where id = v_tx.id and status = 'PENDENTE');

    select o.id into v_pair
    from bank_transactions o
    where o.company_id = v_company and o.status = 'PENDENTE'
      and o.account_id <> v_tx.account_id
      and o.amount = -v_tx.amount
      and abs(o.posted_on - v_tx.posted_on) <= 3
    order by abs(o.posted_on - v_tx.posted_on), o.posted_on, o.id
    limit 1;
    continue when v_pair is null;

    update bank_transactions set status = 'TRANSFERENCIA', transfer_pair_id = v_pair, status_by = auth.uid(), status_at = now()
      where id = v_tx.id;
    update bank_transactions set status = 'TRANSFERENCIA', transfer_pair_id = v_tx.id, status_by = auth.uid(), status_at = now()
      where id = v_pair;
    v_count := v_count + 1;
  end loop;

  -- Second pass, mirror image: incoming lines that carry the CNPJ whose
  -- outgoing side didn't (e.g. money that left Bradesco for an Itaú
  -- account — only the Itaú side names the payer).
  for v_tx in
    select t.id, t.account_id, t.amount, t.posted_on
    from bank_transactions t
    where t.company_id = v_company and t.status = 'PENDENTE' and t.amount > 0
      and (digits_only(t.counterparty_doc) = any (v_cnpjs)
           or exists (select 1 from unnest(v_cnpjs) c where digits_only(t.description) like '%' || c || '%'))
    order by t.posted_on, t.id
  loop
    continue when not exists (select 1 from bank_transactions where id = v_tx.id and status = 'PENDENTE');

    select o.id into v_pair
    from bank_transactions o
    where o.company_id = v_company and o.status = 'PENDENTE'
      and o.account_id <> v_tx.account_id
      and o.amount = -v_tx.amount
      and abs(o.posted_on - v_tx.posted_on) <= 3
    order by abs(o.posted_on - v_tx.posted_on), o.posted_on, o.id
    limit 1;
    continue when v_pair is null;

    update bank_transactions set status = 'TRANSFERENCIA', transfer_pair_id = v_pair, status_by = auth.uid(), status_at = now()
      where id = v_tx.id;
    update bank_transactions set status = 'TRANSFERENCIA', transfer_pair_id = v_tx.id, status_by = auth.uid(), status_at = now()
      where id = v_pair;
    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$$;
revoke execute on function match_internal_transfers() from anon, public;

-- p_lines: [{posted_on, description, counterparty_name, counterparty_doc,
-- amount, dedupe_key}, ...]. p_opening_balance is the balance at the END
-- of p_opening_date (Itaú's "SALDO ANTERIOR" row; derived for OFX).
create function import_bank_statement(
  p_account_id uuid, p_file_name text, p_source_format text,
  p_period_start date, p_period_end date,
  p_opening_balance numeric, p_opening_date date, p_closing_balance numeric,
  p_balance_check_ok boolean, p_balance_check_note text,
  p_lines jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account bank_accounts;
  v_import bank_statement_imports;
  v_total integer := jsonb_array_length(coalesce(p_lines, '[]'::jsonb));
  v_inserted integer;
  v_transfers integer;
begin
  if not is_privileged() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  select * into v_account from bank_accounts where id = p_account_id and company_id = current_company();
  if not found then
    raise exception 'SGO_NOT_FOUND: conta não encontrada';
  end if;

  insert into bank_statement_imports (company_id, account_id, file_name, source_format, period_start, period_end,
      opening_balance, closing_balance, total_lines, balance_check_ok, balance_check_note, imported_by)
    values (v_account.company_id, v_account.id, coalesce(p_file_name, ''), coalesce(p_source_format, ''), p_period_start, p_period_end,
      p_opening_balance, p_closing_balance, v_total, p_balance_check_ok, coalesce(p_balance_check_note, ''), auth.uid())
    returning * into v_import;

  insert into bank_transactions (company_id, account_id, import_id, posted_on, description, counterparty_name, counterparty_doc, amount, dedupe_key)
    select v_account.company_id, v_account.id, v_import.id,
      (l ->> 'posted_on')::date, coalesce(l ->> 'description', ''), coalesce(l ->> 'counterparty_name', ''),
      coalesce(l ->> 'counterparty_doc', ''), (l ->> 'amount')::numeric, l ->> 'dedupe_key'
    from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) l
    on conflict (account_id, dedupe_key) do nothing;
  get diagnostics v_inserted = row_count;

  update bank_statement_imports set inserted_lines = v_inserted, duplicate_lines = v_total - v_inserted
    where id = v_import.id
    returning * into v_import;

  -- The earliest statement seen so far anchors the account's balance.
  if p_opening_balance is not null and p_opening_date is not null
     and (v_account.base_date is null or p_opening_date < v_account.base_date) then
    update bank_accounts set base_balance = p_opening_balance, base_date = p_opening_date where id = v_account.id;
  end if;

  v_transfers := match_internal_transfers();

  return to_jsonb(v_import) || jsonb_build_object('transfers_matched', v_transfers);
end;
$$;
revoke execute on function import_bank_statement(uuid, text, text, date, date, numeric, date, numeric, boolean, text, jsonb) from anon, public;

-- Manual status changes: IGNORADO (with a reason) and back to PENDENTE.
-- Undoing a TRANSFERENCIA releases both sides of the pair together.
create function set_bank_transaction_status(p_transaction_id uuid, p_status text, p_note text default '')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx bank_transactions;
begin
  if not is_privileged() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  if p_status not in ('PENDENTE', 'IGNORADO') then
    raise exception 'SGO_INVALID_STATUS: status inválido';
  end if;
  select * into v_tx from bank_transactions where id = p_transaction_id and company_id = current_company();
  if not found then
    raise exception 'SGO_NOT_FOUND: lançamento não encontrado';
  end if;
  if p_status = 'IGNORADO' and coalesce(trim(p_note), '') = '' then
    raise exception 'SGO_NOTE_REQUIRED: informe o motivo';
  end if;

  if v_tx.transfer_pair_id is not null then
    update bank_transactions set status = 'PENDENTE', transfer_pair_id = null, note = '', status_by = auth.uid(), status_at = now()
      where id = v_tx.transfer_pair_id;
  end if;

  update bank_transactions set status = p_status, transfer_pair_id = null,
      note = case when p_status = 'IGNORADO' then trim(p_note) else '' end,
      status_by = auth.uid(), status_at = now()
    where id = p_transaction_id
    returning * into v_tx;
  return to_jsonb(v_tx);
end;
$$;
revoke execute on function set_bank_transaction_status(uuid, text, text) from anon, public;

-- One row per account for the month containing p_month: balances at the
-- start/end of the month (from the anchor), the month's money in/out and
-- how many of its lines are still waiting for someone. Transfers are
-- reported apart from real credits/debits, which is the whole point of
-- tagging them.
create function bank_accounts_overview(p_month date default date_trunc('month', now())::date)
returns table (
  account_id uuid, entity_code text, nickname text, bank_name text, agency text, account_number text,
  import_format text, active boolean,
  opening_balance numeric, closing_balance numeric,
  credits numeric, debits numeric, transfers_in numeric, transfers_out numeric,
  line_count bigint, pending_count bigint, transfer_count bigint, ignored_count bigint, reconciled_count bigint,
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
  if not is_privileged() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;

  return query
    select a.id, e.code, a.nickname, a.bank_name, a.agency, a.account_number, a.import_format, a.active,
      case when a.base_date is null then null
        else a.base_balance + coalesce((select sum(t.amount) from bank_transactions t where t.account_id = a.id and t.posted_on > a.base_date and t.posted_on < v_start), 0) end,
      case when a.base_date is null then null
        else a.base_balance + coalesce((select sum(t.amount) from bank_transactions t where t.account_id = a.id and t.posted_on > a.base_date and t.posted_on < v_end), 0) end,
      coalesce(sum(m.amount) filter (where m.amount > 0 and m.status <> 'TRANSFERENCIA'), 0),
      coalesce(sum(m.amount) filter (where m.amount < 0 and m.status <> 'TRANSFERENCIA'), 0),
      coalesce(sum(m.amount) filter (where m.amount > 0 and m.status = 'TRANSFERENCIA'), 0),
      coalesce(sum(m.amount) filter (where m.amount < 0 and m.status = 'TRANSFERENCIA'), 0),
      count(m.id),
      count(m.id) filter (where m.status = 'PENDENTE'),
      count(m.id) filter (where m.status = 'TRANSFERENCIA'),
      count(m.id) filter (where m.status = 'IGNORADO'),
      count(m.id) filter (where m.status = 'CONCILIADO'),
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
