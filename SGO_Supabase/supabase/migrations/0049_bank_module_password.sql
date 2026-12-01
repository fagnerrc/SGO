-- SGO on Supabase — Conciliação bancária: senha própria do módulo.
--
-- Being admin/diretoria/auditoria is no longer enough to see bank data:
-- the module also has to be unlocked with its own password, once per
-- login session. Enforced in the database, not just hidden in the UI —
-- every RLS read policy and every RPC from 0048 now goes through
-- bank_module_unlocked()/require_bank_module(), keyed on the JWT's
-- session_id (see 0008), so logging out or a PIN reset re-locks it.
--
-- Only role='admin' defines or changes the password (changing it
-- requires the current one, and re-locks every other open session).
-- Stored as a bcrypt hash, same as PINs. Five wrong attempts lock that
-- person out of trying again for 15 minutes.

create table bank_module_settings (
  company_id uuid primary key references companies (id),
  password_hash text not null,
  updated_by uuid references profiles (id),
  updated_at timestamptz not null default now()
);

create table bank_module_unlocks (
  session_id uuid primary key references sessions (id) on delete cascade,
  profile_id uuid not null references profiles (id) on delete cascade,
  unlocked_at timestamptz not null default now()
);

create table bank_module_attempts (
  profile_id uuid primary key references profiles (id) on delete cascade,
  failed_count integer not null default 0,
  locked_until timestamptz,
  last_attempt_at timestamptz not null default now()
);

-- No policies at all: only the SECURITY DEFINER functions below touch these.
alter table bank_module_settings enable row level security;
alter table bank_module_unlocks enable row level security;
alter table bank_module_attempts enable row level security;

create function bank_module_unlocked()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select is_privileged() and exists (
    select 1 from bank_module_unlocks where session_id = current_session_id() and profile_id = auth.uid()
  );
$$;
revoke execute on function bank_module_unlocked() from anon, public;

create function require_bank_module()
returns void
language plpgsql
security definer
stable
set search_path = public
as $$
begin
  if not is_privileged() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  if not bank_module_unlocked() then
    raise exception 'SGO_BANK_LOCKED: módulo bloqueado — informe a senha da Conciliação';
  end if;
end;
$$;
revoke execute on function require_bank_module() from anon, public;

create function bank_module_status()
returns jsonb
language plpgsql
security definer
stable
set search_path = public
as $$
declare
  v_attempt bank_module_attempts;
begin
  if not is_privileged() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  select * into v_attempt from bank_module_attempts where profile_id = auth.uid();
  return jsonb_build_object(
    'configured', exists (select 1 from bank_module_settings where company_id = current_company()),
    'unlocked', bank_module_unlocked(),
    'can_configure', (select role = 'admin' from profiles where id = auth.uid()),
    'locked_until', case when v_attempt.locked_until > now() then v_attempt.locked_until end
  );
end;
$$;
revoke execute on function bank_module_status() from anon, public;

create function unlock_bank_module(p_password text)
returns boolean
language plpgsql
security definer
set search_path = extensions, public
as $$
declare
  v_hash text;
  v_attempt bank_module_attempts;
begin
  if not is_privileged() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  if current_session_id() is null then
    raise exception 'SGO_SESSION_INVALID: sessão inválida';
  end if;
  select password_hash into v_hash from bank_module_settings where company_id = current_company();
  if v_hash is null then
    raise exception 'SGO_BANK_NOT_CONFIGURED: a senha da Conciliação ainda não foi definida pelo administrador';
  end if;

  perform pg_advisory_xact_lock(hashtext('bank_module_unlock:' || auth.uid()::text));
  select * into v_attempt from bank_module_attempts where profile_id = auth.uid();
  if found and v_attempt.locked_until is not null and v_attempt.locked_until > now() then
    raise exception 'SGO_BANK_ATTEMPTS: muitas tentativas erradas — tente de novo depois das %', to_char(v_attempt.locked_until at time zone 'America/Sao_Paulo', 'HH24:MI');
  end if;

  if crypt(coalesce(p_password, ''), v_hash) <> v_hash then
    insert into bank_module_attempts (profile_id, failed_count, last_attempt_at)
      values (auth.uid(), 1, now())
      on conflict (profile_id) do update set
        failed_count = case when bank_module_attempts.locked_until is not null and bank_module_attempts.locked_until <= now() then 1 else bank_module_attempts.failed_count + 1 end,
        locked_until = case
          when (case when bank_module_attempts.locked_until is not null and bank_module_attempts.locked_until <= now() then 1 else bank_module_attempts.failed_count + 1 end) >= 5
            then now() + interval '15 minutes'
          else null
        end,
        last_attempt_at = now();
    return false;
  end if;

  delete from bank_module_attempts where profile_id = auth.uid();
  insert into bank_module_unlocks (session_id, profile_id) values (current_session_id(), auth.uid())
    on conflict (session_id) do nothing;
  return true;
end;
$$;
revoke execute on function unlock_bank_module(text) from anon, public;

create function lock_bank_module()
returns void
language sql
security definer
set search_path = public
as $$
  delete from bank_module_unlocks where session_id = current_session_id();
$$;
revoke execute on function lock_bank_module() from anon, public;

create function set_bank_module_password(p_current text, p_new text)
returns void
language plpgsql
security definer
set search_path = extensions, public
as $$
declare
  v_hash text;
begin
  if not coalesce((select role = 'admin' from profiles where id = auth.uid() and session_is_valid()), false) then
    raise exception 'SGO_FORBIDDEN: só o administrador define a senha da Conciliação';
  end if;
  if length(coalesce(p_new, '')) < 6 then
    raise exception 'SGO_PASSWORD_TOO_SHORT: a senha precisa ter pelo menos 6 caracteres';
  end if;
  select password_hash into v_hash from bank_module_settings where company_id = current_company();
  if v_hash is not null and crypt(coalesce(p_current, ''), v_hash) <> v_hash then
    raise exception 'SGO_WRONG_PASSWORD: senha atual incorreta';
  end if;

  insert into bank_module_settings (company_id, password_hash, updated_by, updated_at)
    values (current_company(), crypt(p_new, gen_salt('bf')), auth.uid(), now())
    on conflict (company_id) do update set password_hash = excluded.password_hash, updated_by = excluded.updated_by, updated_at = now();

  -- A new password re-locks everyone else; the admin who set it stays in.
  delete from bank_module_unlocks u using profiles p
    where p.id = u.profile_id and p.company_id = current_company() and u.session_id <> current_session_id();
  insert into bank_module_unlocks (session_id, profile_id) values (current_session_id(), auth.uid())
    on conflict (session_id) do nothing;
end;
$$;
revoke execute on function set_bank_module_password(text, text) from anon, public;

-- Reads: same rule as before, plus the unlock.
drop policy fin_entities_select on fin_entities;
drop policy bank_accounts_select on bank_accounts;
drop policy bank_statement_imports_select on bank_statement_imports;
drop policy bank_transactions_select on bank_transactions;
create policy fin_entities_select on fin_entities for select
  using (company_id = current_company() and bank_module_unlocked());
create policy bank_accounts_select on bank_accounts for select
  using (company_id = current_company() and bank_module_unlocked());
create policy bank_statement_imports_select on bank_statement_imports for select
  using (company_id = current_company() and bank_module_unlocked());
create policy bank_transactions_select on bank_transactions for select
  using (company_id = current_company() and bank_module_unlocked());

-- Writes: every 0048 RPC, unchanged except for the gate at the top.

create or replace function create_bank_account(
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
  perform require_bank_module();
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

create or replace function update_bank_account(p_account_id uuid, p_nickname text, p_active boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account bank_accounts;
begin
  perform require_bank_module();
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

create or replace function match_internal_transfers()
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
  perform require_bank_module();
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

create or replace function import_bank_statement(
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
  perform require_bank_module();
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

create or replace function bank_accounts_overview(p_month date default date_trunc('month', now())::date)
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
  perform require_bank_module();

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
