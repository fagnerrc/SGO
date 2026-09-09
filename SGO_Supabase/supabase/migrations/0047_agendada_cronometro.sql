-- Give Tarefa Agendada a real, controllable Cronômetro (start/pause/
-- resume, any number of times) — same mechanism Tarefa cronometrada
-- already uses. Explicitly excludes routine-generated tasks (routine_id
-- is not null): those keep behaving exactly as before, per explicit
-- request ("não vamos mexer na rotina").
--
-- start_task/pause_task/resume_task/complete_task already work on any
-- task regardless of tipo (they never checked it — see 0007/0034), so
-- the only backend piece that was scoped to "Tarefa cronometrada only"
-- is pause_other_running_timers()'s "one running timer at a time" rule.
-- Broadening that is the entire backend change; the rest of this
-- feature is frontend-only (exposing the timer panel UI that was
-- already there, just hidden for this task type).

create or replace function pause_other_running_timers(p_responsavel_id uuid, p_except_task_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_other tasks;
  v_open task_timer_sessions;
  v_duration bigint;
begin
  for v_other in
    select * from tasks
    where responsavel_id = p_responsavel_id
      and id <> p_except_task_id
      and (tipo = 'Tarefa cronometrada' or (tipo = 'Tarefa agendada' and routine_id is null))
      and timer_state = 'running'
      and excluido = false
    for update
  loop
    select * into v_open from task_timer_sessions
      where task_id = v_other.id and ended_at is null
      order by started_at desc limit 1;
    v_duration := 0;
    if found then
      v_duration := extract(epoch from (now() - v_open.started_at)) * 1000;
      update task_timer_sessions
        set ended_at = now(), duration_ms = v_duration, outcome = 'paused'
        where id = v_open.id;
    end if;

    update tasks
      set timer_state = 'paused',
          timer_active_started_at = null,
          timer_total_ms = timer_total_ms + v_duration,
          record_version = record_version + 1
      where id = v_other.id;

    insert into task_history (task_id, user_id, action, to_status)
      values (v_other.id, auth.uid(), 'Cronômetro pausado automaticamente (outra tarefa iniciada)', v_other.status);
  end loop;
end;
$$;

revoke execute on function pause_other_running_timers(uuid, uuid) from public, anon, authenticated;
