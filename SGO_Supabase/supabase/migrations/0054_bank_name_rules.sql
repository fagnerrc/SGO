-- Name rules for the Conciliação, decided by whoever reconciles — not
-- hard-coded. Each one says that a name in the ERP title and a name the
-- bank shows are:
--   same_person = true  — the same person (a nickname, or the salesperson's
--                         own company: GLAUBER ↔ PACHECO REPRESENTACOES);
--                         the matcher then treats them as a name match.
--   same_person = false — different people (MAURO ≠ MAURINA): a payment to
--                         one is never matched to the other's title, and
--                         shows up as "pessoa errada".
-- Both texts arrive already normalized by the client (upper case, no
-- accents, letters/digits and single spaces only — bankMatching.plain).

create table bank_name_rules (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id),
  erp_name text not null,
  bank_name text not null,
  same_person boolean not null,
  created_by uuid references profiles (id),
  created_at timestamptz not null default now(),
  unique (company_id, erp_name, bank_name)
);

alter table bank_name_rules enable row level security;
create policy bank_name_rules_select on bank_name_rules for select
  using (company_id = current_company() and bank_module_unlocked());

create function save_bank_name_rule(p_erp_name text, p_bank_name text, p_same_person boolean)
returns bank_name_rules
language plpgsql
security definer
set search_path = public
as $$
declare
  v_erp text := upper(btrim(regexp_replace(coalesce(p_erp_name, ''), '\s+', ' ', 'g')));
  v_bank text := upper(btrim(regexp_replace(coalesce(p_bank_name, ''), '\s+', ' ', 'g')));
  v_rule bank_name_rules;
begin
  perform require_bank_module();
  if length(v_erp) < 3 or length(v_bank) < 3 then
    raise exception 'SGO_INVALID_NAME: informe os dois nomes (pelo menos 3 letras cada)';
  end if;
  insert into bank_name_rules (company_id, erp_name, bank_name, same_person, created_by)
    values (current_company(), v_erp, v_bank, coalesce(p_same_person, true), auth.uid())
    on conflict (company_id, erp_name, bank_name) do update
      set same_person = excluded.same_person, created_by = excluded.created_by, created_at = now()
    returning * into v_rule;
  return v_rule;
end;
$$;
revoke execute on function save_bank_name_rule(text, text, boolean) from anon, public;

create function delete_bank_name_rule(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform require_bank_module();
  delete from bank_name_rules where id = p_id and company_id = current_company();
end;
$$;
revoke execute on function delete_bank_name_rule(uuid) from anon, public;
