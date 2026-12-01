-- SGO on Supabase — Conciliação bancária, fase 2: o lado da empresa.
--
-- The ERP (Átrio) exports "Relatório de titulos pagos": one row per title,
-- each naming the bank account it left through in the ERP's own words
-- ("ITAU TB / EM PIX"). bank_accounts.erp_name maps those names onto the
-- registered accounts, so every title lands on its account on import.
--
-- Matching (which titles make up which bank line) is decided client-side
-- — see src/lib/bankMatching.ts: a document's titles summed, single
-- titles, and several titles to one person paid as a single PIX. The
-- database doesn't trust that blindly: reconcile_bank_transaction()
-- re-checks every link (same account, both still open, titles summing
-- to exactly the bank amount, right direction) before writing anything.
--
-- Same access rule as the rest of the module: privileged role AND the
-- module unlocked with its password for this session (0049).

alter table bank_accounts add column erp_name text;

create table erp_title_imports (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id),
  entity_id uuid not null references fin_entities (id),
  kind text not null check (kind in ('PAGO', 'RECEBIDO')),
  file_name text not null,
  period_start date,
  period_end date,
  total_titles integer not null default 0,
  inserted_titles integer not null default 0,
  duplicate_titles integer not null default 0,
  total_amount numeric(14, 2) not null default 0,
  imported_by uuid references profiles (id),
  imported_at timestamptz not null default now()
);

create table erp_titles (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id),
  entity_id uuid not null references fin_entities (id),
  import_id uuid references erp_title_imports (id),
  kind text not null check (kind in ('PAGO', 'RECEBIDO')),
  tipo text not null default '',
  numero text not null default '',
  seq text not null default '',
  party text not null default '',
  issued_on date,
  due_on date,
  paid_on date not null,
  description text not null default '',
  amount numeric(14, 2) not null default 0,
  interest numeric(14, 2) not null default 0,
  discount numeric(14, 2) not null default 0,
  paid_amount numeric(14, 2) not null,
  document text not null default '',
  erp_account text not null default '',
  payment_method text not null default '',
  account_id uuid references bank_accounts (id),
  bank_transaction_id uuid references bank_transactions (id),
  status text not null default 'PENDENTE' check (status in ('PENDENTE', 'CONCILIADO', 'IGNORADO')),
  note text not null default '',
  status_by uuid references profiles (id),
  status_at timestamptz,
  dedupe_key text not null,
  created_at timestamptz not null default now(),
  unique (company_id, dedupe_key)
);
create index erp_titles_account_date_idx on erp_titles (account_id, paid_on);
create index erp_titles_bank_tx_idx on erp_titles (bank_transaction_id);
create index erp_titles_entity_account_idx on erp_titles (entity_id, erp_account);

alter table erp_title_imports enable row level security;
alter table erp_titles enable row level security;

create policy erp_title_imports_select on erp_title_imports for select
  using (company_id = current_company() and bank_module_unlocked());
create policy erp_titles_select on erp_titles for select
  using (company_id = current_company() and bank_module_unlocked());

-- p_titles: [{tipo, numero, seq, party, issued_on, due_on, paid_on,
-- description, amount, interest, discount, paid_amount, document,
-- erp_account, payment_method, dedupe_key}, ...]
create function import_erp_titles(
  p_cnpj text, p_kind text, p_file_name text, p_period_start date, p_period_end date, p_titles jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_entity fin_entities;
  v_import erp_title_imports;
  v_total integer := jsonb_array_length(coalesce(p_titles, '[]'::jsonb));
  v_inserted integer;
  v_unmapped jsonb;
begin
  perform require_bank_module();
  if p_kind not in ('PAGO', 'RECEBIDO') then
    raise exception 'SGO_INVALID_KIND: tipo de relatório inválido';
  end if;
  select * into v_entity from fin_entities where company_id = current_company() and digits_only(cnpj) = digits_only(p_cnpj);
  if not found then
    raise exception 'SGO_UNKNOWN_ENTITY: o CNPJ do relatório (%) não é de nenhuma empresa cadastrada', p_cnpj;
  end if;

  insert into erp_title_imports (company_id, entity_id, kind, file_name, period_start, period_end, total_titles, total_amount, imported_by)
    values (v_entity.company_id, v_entity.id, p_kind, coalesce(p_file_name, ''), p_period_start, p_period_end, v_total,
      coalesce((select sum((t ->> 'paid_amount')::numeric) from jsonb_array_elements(p_titles) t), 0), auth.uid())
    returning * into v_import;

  insert into erp_titles (company_id, entity_id, import_id, kind, tipo, numero, seq, party, issued_on, due_on, paid_on,
      description, amount, interest, discount, paid_amount, document, erp_account, payment_method, account_id, dedupe_key)
    select v_entity.company_id, v_entity.id, v_import.id, p_kind,
      coalesce(t ->> 'tipo', ''), coalesce(t ->> 'numero', ''), coalesce(t ->> 'seq', ''), coalesce(t ->> 'party', ''),
      (t ->> 'issued_on')::date, (t ->> 'due_on')::date, (t ->> 'paid_on')::date,
      coalesce(t ->> 'description', ''), coalesce((t ->> 'amount')::numeric, 0), coalesce((t ->> 'interest')::numeric, 0),
      coalesce((t ->> 'discount')::numeric, 0), (t ->> 'paid_amount')::numeric, coalesce(t ->> 'document', ''),
      upper(coalesce(t ->> 'erp_account', '')), upper(coalesce(t ->> 'payment_method', '')),
      (select a.id from bank_accounts a where a.entity_id = v_entity.id and upper(a.erp_name) = upper(t ->> 'erp_account') limit 1),
      t ->> 'dedupe_key'
    from jsonb_array_elements(coalesce(p_titles, '[]'::jsonb)) t
    on conflict (company_id, dedupe_key) do nothing;
  get diagnostics v_inserted = row_count;

  update erp_title_imports set inserted_titles = v_inserted, duplicate_titles = v_total - v_inserted
    where id = v_import.id
    returning * into v_import;

  select coalesce(jsonb_agg(distinct erp_account), '[]'::jsonb) into v_unmapped
    from erp_titles where entity_id = v_entity.id and account_id is null and erp_account <> '';

  return to_jsonb(v_import) || jsonb_build_object('entity_code', v_entity.code, 'unmapped_accounts', v_unmapped);
end;
$$;
revoke execute on function import_erp_titles(text, text, text, date, date, jsonb) from anon, public;

-- Ties an ERP account name to a registered account, and files every
-- already-imported title carrying that name under it.
create function set_bank_account_erp_name(p_account_id uuid, p_erp_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account bank_accounts;
begin
  perform require_bank_module();
  update bank_accounts set erp_name = nullif(upper(trim(coalesce(p_erp_name, ''))), '')
    where id = p_account_id and company_id = current_company()
    returning * into v_account;
  if not found then
    raise exception 'SGO_NOT_FOUND: conta não encontrada';
  end if;
  update erp_titles set account_id = v_account.id
    where entity_id = v_account.entity_id and account_id is null and erp_account = v_account.erp_name;
  return to_jsonb(v_account);
end;
$$;
revoke execute on function set_bank_account_erp_name(uuid, text) from anon, public;

create function reconcile_bank_transaction(p_transaction_id uuid, p_title_ids uuid[])
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx bank_transactions;
  v_count integer;
  v_sum numeric;
  v_bad integer;
begin
  perform require_bank_module();
  select * into v_tx from bank_transactions where id = p_transaction_id and company_id = current_company() for update;
  if not found then
    raise exception 'SGO_NOT_FOUND: lançamento não encontrado';
  end if;
  if v_tx.status not in ('PENDENTE', 'TRANSFERENCIA') or exists (select 1 from erp_titles where bank_transaction_id = v_tx.id) then
    raise exception 'SGO_ALREADY_RECONCILED: esse lançamento já foi conciliado';
  end if;
  if coalesce(array_length(p_title_ids, 1), 0) = 0 then
    raise exception 'SGO_NO_TITLES: escolha ao menos um título';
  end if;

  perform 1 from erp_titles where id = any (p_title_ids) for update;
  select count(*), coalesce(sum(paid_amount), 0),
      count(*) filter (where status <> 'PENDENTE' or account_id is distinct from v_tx.account_id
                         or (kind = 'PAGO' and v_tx.amount >= 0) or (kind = 'RECEBIDO' and v_tx.amount <= 0))
    into v_count, v_sum, v_bad
    from erp_titles where id = any (p_title_ids) and company_id = current_company();
  if v_count <> array_length(p_title_ids, 1) or v_bad > 0 then
    raise exception 'SGO_INVALID_TITLES: algum título já foi conciliado, é de outra conta ou do lado errado (pago × recebido)';
  end if;
  if v_sum <> abs(v_tx.amount) then
    raise exception 'SGO_AMOUNT_MISMATCH: os títulos somam % e o lançamento do banco é %', v_sum, abs(v_tx.amount);
  end if;

  update erp_titles set status = 'CONCILIADO', bank_transaction_id = v_tx.id, status_by = auth.uid(), status_at = now()
    where id = any (p_title_ids);
  -- A transfer stays a transfer (the ERP books those too, as TRANF ENTRE
  -- CONTAS) — it just gains its titles.
  if v_tx.status = 'PENDENTE' then
    update bank_transactions set status = 'CONCILIADO', status_by = auth.uid(), status_at = now() where id = v_tx.id;
  end if;
  return true;
end;
$$;
revoke execute on function reconcile_bank_transaction(uuid, uuid[]) from anon, public;

-- Many links at once (the automatic pass). Each link is checked exactly
-- like a manual one; a link that no longer holds (someone reconciled it
-- meanwhile) is skipped, not fatal.
create function reconcile_bank_transactions_batch(p_links jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_link jsonb;
  v_ok integer := 0;
  v_skipped integer := 0;
begin
  perform require_bank_module();
  for v_link in select * from jsonb_array_elements(coalesce(p_links, '[]'::jsonb)) loop
    begin
      perform reconcile_bank_transaction(
        (v_link ->> 'transaction_id')::uuid,
        array(select jsonb_array_elements_text(v_link -> 'title_ids'))::uuid[]
      );
      v_ok := v_ok + 1;
    exception when others then
      v_skipped := v_skipped + 1;
    end;
  end loop;
  return jsonb_build_object('reconciled', v_ok, 'skipped', v_skipped);
end;
$$;
revoke execute on function reconcile_bank_transactions_batch(jsonb) from anon, public;

create function unreconcile_bank_transaction(p_transaction_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform require_bank_module();
  if not exists (select 1 from bank_transactions where id = p_transaction_id and company_id = current_company()) then
    raise exception 'SGO_NOT_FOUND: lançamento não encontrado';
  end if;
  update erp_titles set status = 'PENDENTE', bank_transaction_id = null, status_by = auth.uid(), status_at = now()
    where bank_transaction_id = p_transaction_id;
  update bank_transactions set status = 'PENDENTE', status_by = auth.uid(), status_at = now()
    where id = p_transaction_id and status = 'CONCILIADO';
end;
$$;
revoke execute on function unreconcile_bank_transaction(uuid) from anon, public;

create function set_erp_title_status(p_title_id uuid, p_status text, p_note text default '')
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform require_bank_module();
  if p_status not in ('PENDENTE', 'IGNORADO') then
    raise exception 'SGO_INVALID_STATUS: status inválido';
  end if;
  if p_status = 'IGNORADO' and coalesce(trim(p_note), '') = '' then
    raise exception 'SGO_NOTE_REQUIRED: informe o motivo';
  end if;
  update erp_titles set status = p_status, note = case when p_status = 'IGNORADO' then trim(p_note) else '' end,
      status_by = auth.uid(), status_at = now()
    where id = p_title_id and company_id = current_company() and status <> 'CONCILIADO';
  if not found then
    raise exception 'SGO_NOT_FOUND: título não encontrado ou já conciliado';
  end if;
end;
$$;
revoke execute on function set_erp_title_status(uuid, text, text) from anon, public;

-- Overview gains the ERP side: per account, how many of the month's
-- titles still have no bank line.
drop function bank_accounts_overview(date);
create function bank_accounts_overview(p_month date default date_trunc('month', now())::date)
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
      count(m.id) filter (where m.status = 'PENDENTE'),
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

-- A reconciled line must not be quietly flipped to IGNORADO/PENDENTE by
-- the 0048 status RPC — that would orphan its titles. Undo goes through
-- unreconcile_bank_transaction() instead.
create or replace function set_bank_transaction_status(p_transaction_id uuid, p_status text, p_note text default '')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx bank_transactions;
begin
  perform require_bank_module();
  if p_status not in ('PENDENTE', 'IGNORADO') then
    raise exception 'SGO_INVALID_STATUS: status inválido';
  end if;
  select * into v_tx from bank_transactions where id = p_transaction_id and company_id = current_company();
  if not found then
    raise exception 'SGO_NOT_FOUND: lançamento não encontrado';
  end if;
  if exists (select 1 from erp_titles where bank_transaction_id = v_tx.id) then
    raise exception 'SGO_HAS_TITLES: esse lançamento tem títulos conciliados — desfaça a conciliação primeiro';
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
