-- Re-importing an Átrio report after fixing names there (the november
-- "Correções de nomes" list) must bring the fixed names in. Until now a
-- title already in the base was skipped whole (on conflict do nothing), so
-- the old spelling stayed forever. The key (tipo/nº/seq, date, amount,
-- documento) is unchanged, so this only ever touches the same title: its
-- description and party are refreshed; links, status and account are not.

create or replace function import_erp_titles(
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
  v_updated integer;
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

  with written as (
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
      on conflict (company_id, dedupe_key) do update
        set description = excluded.description, party = excluded.party
        where (erp_titles.description, erp_titles.party) is distinct from (excluded.description, excluded.party)
      returning (xmax = 0) as is_new
  )
  select count(*) filter (where is_new), count(*) filter (where not is_new) into v_inserted, v_updated from written;

  update erp_title_imports set inserted_titles = v_inserted, duplicate_titles = v_total - v_inserted
    where id = v_import.id
    returning * into v_import;

  select coalesce(jsonb_agg(distinct erp_account), '[]'::jsonb) into v_unmapped
    from erp_titles where entity_id = v_entity.id and account_id is null and erp_account <> '';

  return to_jsonb(v_import) || jsonb_build_object('entity_code', v_entity.code, 'unmapped_accounts', v_unmapped,
    'updated_titles', v_updated);
end;
$$;
revoke execute on function import_erp_titles(text, text, text, date, date, jsonb) from anon, public;
