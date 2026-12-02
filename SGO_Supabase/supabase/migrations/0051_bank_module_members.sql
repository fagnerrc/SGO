-- SGO on Supabase — Conciliação bancária: acesso liberado por pessoa.
--
-- Until now only privileged roles (admin/diretoria/auditoria) could open
-- the module. Some people who do the work day to day (e.g. Jeane, in
-- Faturamento, who pulls the ERP reports) are ordinary 'colaborador' —
-- so access can now also be granted per person, by the admin, without
-- touching anyone's role. The module password (0049) still applies to
-- everyone.

create table bank_module_members (
  profile_id uuid primary key references profiles (id) on delete cascade,
  company_id uuid not null references companies (id),
  granted_by uuid references profiles (id),
  granted_at timestamptz not null default now()
);
alter table bank_module_members enable row level security; -- no policies: RPCs only

create function can_use_bank_module()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select is_privileged() or exists (
    select 1 from bank_module_members m join profiles p on p.id = m.profile_id
    where m.profile_id = auth.uid() and m.company_id = p.company_id and p.active and not p.excluido and session_is_valid()
  );
$$;
revoke execute on function can_use_bank_module() from anon, public;

-- The four access checks from 0049, now accepting granted people too.
create or replace function bank_module_unlocked()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select can_use_bank_module() and exists (
    select 1 from bank_module_unlocks where session_id = current_session_id() and profile_id = auth.uid()
  );
$$;

create or replace function require_bank_module()
returns void
language plpgsql
security definer
stable
set search_path = public
as $$
begin
  if not can_use_bank_module() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  if not bank_module_unlocked() then
    raise exception 'SGO_BANK_LOCKED: módulo bloqueado — informe a senha da Conciliação';
  end if;
end;
$$;

create or replace function bank_module_status()
returns jsonb
language plpgsql
security definer
stable
set search_path = public
as $$
declare
  v_attempt bank_module_attempts;
begin
  if not can_use_bank_module() then
    raise exception 'SGO_FORBIDDEN: acesso restrito à diretoria, auditoria e administradores';
  end if;
  select * into v_attempt from bank_module_attempts where profile_id = auth.uid();
  return jsonb_build_object(
    'can_access', true,
    'configured', exists (select 1 from bank_module_settings where company_id = current_company()),
    'unlocked', bank_module_unlocked(),
    'can_configure', (select role = 'admin' from profiles where id = auth.uid()),
    'locked_until', case when v_attempt.locked_until > now() then v_attempt.locked_until end
  );
end;
$$;

create or replace function unlock_bank_module(p_password text)
returns boolean
language plpgsql
security definer
set search_path = extensions, public
as $$
declare
  v_hash text;
  v_attempt bank_module_attempts;
begin
  if not can_use_bank_module() then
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

-- Admin-only: who can open the module. Privileged roles always can
-- ("por cargo"); everyone else only if granted here.
create function list_bank_module_access()
returns table (profile_id uuid, full_name text, role text, area text, by_role boolean, granted boolean)
language plpgsql
security definer
stable
set search_path = public
as $$
begin
  if not coalesce((select role = 'admin' from profiles where id = auth.uid() and session_is_valid()), false) then
    raise exception 'SGO_FORBIDDEN: só o administrador gerencia os acessos da Conciliação';
  end if;
  return query
    select p.id, p.full_name, p.role::text, coalesce(p.area, ''), p.role in ('admin', 'diretoria', 'auditoria'),
      exists (select 1 from bank_module_members m where m.profile_id = p.id)
    from profiles p
    where p.company_id = current_company() and p.active and not p.excluido
    order by p.full_name;
end;
$$;
revoke execute on function list_bank_module_access() from anon, public;

create function set_bank_module_access(p_profile_id uuid, p_granted boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not coalesce((select role = 'admin' from profiles where id = auth.uid() and session_is_valid()), false) then
    raise exception 'SGO_FORBIDDEN: só o administrador gerencia os acessos da Conciliação';
  end if;
  if not exists (select 1 from profiles where id = p_profile_id and company_id = current_company()) then
    raise exception 'SGO_NOT_FOUND: usuário não encontrado';
  end if;
  if p_granted then
    insert into bank_module_members (profile_id, company_id, granted_by) values (p_profile_id, current_company(), auth.uid())
      on conflict (profile_id) do nothing;
  else
    delete from bank_module_members where profile_id = p_profile_id;
    -- Access removed = module closed for them right away.
    delete from bank_module_unlocks where profile_id = p_profile_id;
  end if;
end;
$$;
revoke execute on function set_bank_module_access(uuid, boolean) from anon, public;
