-- A separate decision preserves the original appeal, reviewer and credit for historical cases.
create table public.hr_late_appeal_decisions (
  appeal_id uuid primary key references public.hr_score_appeals(id),
  outcome text not null check (outcome in ('points_only','exempt')),
  reason text not null check (btrim(reason) <> ''),
  decided_by uuid not null references auth.users(id),
  decided_at timestamptz not null default now()
);
alter table public.hr_late_appeal_decisions enable row level security;
revoke all on public.hr_late_appeal_decisions from public, anon, authenticated;
grant select on public.hr_late_appeal_decisions to authenticated;
create policy hr_late_decisions_read on public.hr_late_appeal_decisions
  for select to authenticated using (public.hr_is_admin());

-- A cumulative penalty (e.g. late_repeat) cannot establish attendance for one day.
create function public.hr_is_late_appeal(p_code text) returns boolean
language sql stable security definer set search_path = public as $$
  select starts_with(p_code,'late_') and p_code <> 'late_repeat'
    and right(p_code,9) <> '_reversed'
    and not exists (select 1 from hr_score_rules r where r.event_code=p_code
      and (r.group_code <> 'attendance' or r.counts_event_prefix is not null));
$$;
revoke all on function public.hr_is_late_appeal(text) from public, anon, authenticated;

create function public.hr_review_late_appeal(p_appeal uuid, p_outcome text, p_note text, p_historical boolean)
returns void language plpgsql security definer set search_path = public as $$
declare
  a hr_score_appeals;
  previous hr_late_exceptions;
begin
  if not hr_is_admin() then raise exception 'ไม่มีสิทธิ์ตัดสินคำทักท้วง'; end if;
  if p_outcome is null or p_outcome not in ('points_only','exempt') or nullif(btrim(p_note),'') is null then
    raise exception 'กรุณาเลือกผลการพิจารณาและระบุเหตุผล';
  end if;
  select * into a from hr_score_appeals where id=p_appeal for update;
  if not found or not hr_is_late_appeal(a.event_code) or a.points >= 0
    or a.event_date > (now() at time zone 'Asia/Bangkok')::date then
    raise exception 'พิจารณาได้เฉพาะคำทักท้วงการมาสายรายวัน';
  end if;
  if p_historical is null or a.status <> (case when p_historical then 'accepted' else 'pending' end)
      or exists(select 1 from hr_late_appeal_decisions where appeal_id=a.id) then
    raise exception 'สถานะคำทักท้วงเปลี่ยนไปหรือพิจารณาแล้ว กรุณาโหลดข้อมูลใหม่';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(a.employee_id::text,653));
  if not p_historical then
    perform hr_score_accept_appeal(a.id, btrim(p_note));
  end if;
  insert into hr_late_appeal_decisions(appeal_id,outcome,reason,decided_by)
    values(a.id,p_outcome,btrim(p_note),auth.uid());
  select * into previous from hr_late_exceptions where employee_id=a.employee_id and work_date=a.event_date;
  -- Keep prior exemptions and their original evidence. Older appeals may predate the counter.
  if p_outcome='exempt' and not coalesce(previous.exempt,false) then
    insert into hr_late_exceptions(employee_id,work_date,exempt,reason,decided_by)
      values(a.employee_id,a.event_date,true,'รับรองจากคำทักท้วง · '||btrim(p_note),auth.uid())
    on conflict(employee_id,work_date) do update set exempt=true, reason=excluded.reason,
      decided_at=now(),decided_by=excluded.decided_by;
  end if;
  insert into hr_late_audit(action,actor,old_data,new_data)
    values('appeal_decision',auth.uid(),to_jsonb(previous),jsonb_build_object(
      'appeal_id',a.id,'employee_id',a.employee_id,'work_date',a.event_date,
      'historical',p_historical,'outcome',p_outcome,'reason',btrim(p_note)));
end;
$$;

-- One JSON result, independent of the selected score month/category and PostgREST row limit.
create function public.hr_late_appeal_backlog() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not hr_is_admin() then raise exception 'ไม่มีสิทธิ์ตรวจคำทักท้วงย้อนหลัง'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id',a.id,'employee_code',e.employee_code,'employee_name',concat_ws(' ',e.first_name,e.last_name),
    'event_date',a.event_date,'reason',a.reason,'decision_note',a.decision_note,
    'existing_exemption',case when x.exempt then x.reason end,
    'cases',array(select w.case_number from hr_warnings w
      where w.employee_id=a.employee_id and w.late_generated and w.status<>'cancelled'
        and w.late_incidents_snapshot @> jsonb_build_array(jsonb_build_object('work_date',a.event_date)))
    ) order by a.event_date desc,e.employee_code),'[]'::jsonb)
    from hr_score_appeals a join hr_employees e on e.id=a.employee_id
    left join hr_late_exceptions x on x.employee_id=a.employee_id and x.work_date=a.event_date
    where a.status='accepted' and hr_is_late_appeal(a.event_code) and a.points<0
      and not exists(select 1 from hr_late_appeal_decisions d where d.appeal_id=a.id));
end;
$$;
revoke all on function public.hr_review_late_appeal(uuid,text,text,boolean),public.hr_late_appeal_backlog() from public,anon;
grant execute on function public.hr_review_late_appeal(uuid,text,text,boolean),public.hr_late_appeal_backlog() to authenticated;


-- Keep concurrent legacy and new approvals from crediting the same appeal twice.
CREATE OR REPLACE FUNCTION public.hr_score_accept_appeal(p_appeal uuid, p_note text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_appeal hr_score_appeals;
BEGIN
  IF NOT hr_is_admin() THEN
    RAISE EXCEPTION 'ไม่มีสิทธิ์ตัดสินคำทักท้วง';
  END IF;

  SELECT * INTO v_appeal FROM hr_score_appeals WHERE id = p_appeal FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ไม่พบคำทักท้วง'; END IF;
  IF v_appeal.status <> 'pending' THEN RAISE EXCEPTION 'คำทักท้วงนี้ตัดสินไปแล้ว'; END IF;

  -- เหตุการณ์ชดเชย: คะแนนตรงข้ามกับที่ถูกหัก · ไม่ลบของเดิม ประวัติต้องอยู่ครบ
  -- source='manual' จึงไม่ถูกลบตอนคำนวณคะแนนใหม่
  INSERT INTO hr_score_events
    (employee_id, event_date, category_id, event_code, points, source, ref_table, ref_id, detail, note, created_by)
  VALUES (
    v_appeal.employee_id,
    v_appeal.event_date,
    v_appeal.category_id,
    v_appeal.event_code || '_reversed',
    -v_appeal.points,
    'manual',
    'hr_score_appeals',
    p_appeal,
    jsonb_build_object('reversed_code', v_appeal.event_code, 'appeal_id', p_appeal),
    COALESCE(p_note, 'ยอมรับคำทักท้วง'),
    hr_my_employee_id()
  );

  UPDATE hr_score_appeals
  SET status = 'accepted', reviewed_by = hr_my_employee_id(), reviewed_at = now(), decision_note = p_note
  WHERE id = p_appeal;
END;
$$;

-- Use the explicitly certified clock-in for discipline, preserving the raw scan.
CREATE OR REPLACE FUNCTION public.hr_late_events_internal(p_start date, p_today date) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE f RECORD; lv RECORD; ex RECORD; expected INT; actual INT; delay INT;
  approved_full BOOLEAN; approved_at_arrival BOOLEAN; waiting BOOLEAN; occurred TIMESTAMPTZ;
  event_status TEXT; event_reason TEXT; result JSONB := '[]';
BEGIN
  IF p_start>p_today THEN RETURN result; END IF;
  FOR f IN SELECT * FROM hr_late_attendance_facts(p_start,p_today,NULL) LOOP
    IF f.day_type<>'work' OR f.actual_in_min IS NULL THEN CONTINUE; END IF;
    -- Floor seconds, do not round 08:35:31 up to 08:36.
    SELECT coalesce(
      (SELECT certified_time FROM hr_time_certifications WHERE employee_id=f.employee_id
        AND work_date=f.work_date AND entry_type='clock_in'),
      (SELECT entry_time FROM hr_time_entries WHERE id=f.actual_in_ref)
    ) INTO occurred;
    actual := floor(extract(epoch FROM ((occurred AT TIME ZONE 'Asia/Bangkok')-f.work_date::TIMESTAMP))/60)::INT;
    expected := f.expected_start_min;
    IF actual-expected<=5 THEN CONTINUE; END IF;
    approved_full := false; approved_at_arrival := false; waiting := false;
    FOR lv IN SELECT r.* FROM hr_leave_requests r
      WHERE r.employee_id=f.employee_id AND r.start_date<=f.work_date AND r.end_date>=f.work_date
        AND r.status='approved' ORDER BY r.start_time NULLS FIRST LOOP
      IF lv.leave_mode IS DISTINCT FROM 'hourly' THEN approved_full := true;
      ELSIF lv.start_time IS NOT NULL AND lv.end_time IS NOT NULL THEN
        IF actual >= extract(epoch FROM lv.start_time)/60 AND actual <= extract(epoch FROM lv.end_time)/60 THEN
          approved_at_arrival := true;
        END IF;
        IF extract(epoch FROM lv.start_time)/60<=expected AND extract(epoch FROM lv.end_time)/60>expected THEN
          expected := (extract(epoch FROM lv.end_time)/60)::INT;
        END IF;
      END IF;
    END LOOP;
    SELECT EXISTS(SELECT 1 FROM hr_leave_requests r WHERE r.employee_id=f.employee_id
      AND r.start_date<=f.work_date AND r.end_date>=f.work_date AND r.status='pending' AND r.is_emergency
      AND (r.leave_mode IS DISTINCT FROM 'hourly' OR
        (extract(epoch FROM r.start_time)/60<=actual AND extract(epoch FROM r.end_time)/60>=f.expected_start_min))) INTO waiting;
    SELECT * INTO ex FROM hr_late_exceptions WHERE employee_id=f.employee_id AND work_date=f.work_date;
    delay := greatest(actual-expected,0);
    IF approved_full OR approved_at_arrival OR delay<=5 OR COALESCE(ex.exempt,false) THEN
      event_status := 'exempt';
      event_reason := CASE WHEN COALESCE(ex.exempt,false) THEN ex.reason ELSE 'ช่วงลาที่อนุมัติ / เข้างานภายในเวลาหลังลา' END;
    ELSIF waiting THEN event_status := 'pending'; event_reason := 'รอพิจารณาลากิจฉุกเฉิน';
    ELSE event_status := 'included'; event_reason := ex.reason; END IF;
    result := result || jsonb_build_array(jsonb_build_object('employee_id',f.employee_id,'work_date',f.work_date,
      'occurred_at',occurred,'expected_min',expected,'actual_min',actual,'late_min',delay,'status',event_status,'reason',event_reason));
  END LOOP;
  RETURN result;
END; $$;

-- Compare every non-cancelled snapshot to the current facts, even after acknowledgement.
CREATE OR REPLACE FUNCTION public.hr_late_summary_internal() RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE start_day DATE; today DATE := (now() AT TIME ZONE 'Asia/Bangkok')::DATE; result JSONB;
BEGIN
  SELECT start_date INTO start_day FROM hr_late_settings WHERE singleton;
  WITH events AS MATERIALIZED (
    SELECT x.* FROM jsonb_to_recordset(hr_late_events_internal(start_day,today)) AS x(
      employee_id UUID, work_date DATE, occurred_at TIMESTAMPTZ, expected_min INT,
      actual_min INT, late_min INT, status TEXT, reason TEXT)
  ), changed AS (
    SELECT w.employee_id,w.id,w.case_number,w.status,w.incident_date,
      (w.acknowledged_at IS NULL OR (w.incident_date+interval '1 year')::date>today) blocking,
      jsonb_agg(s->>'work_date' ORDER BY s->>'work_date') changed_dates
    FROM hr_warnings w CROSS JOIN LATERAL jsonb_array_elements(w.late_incidents_snapshot) s
    WHERE w.late_generated AND w.status<>'cancelled'
      AND NOT EXISTS (SELECT 1 FROM events x WHERE x.employee_id=w.employee_id
        AND x.work_date=(s->>'work_date')::date AND x.status='included'
        AND x.expected_min=(s->>'expected_min')::int AND x.actual_min=(s->>'actual_min')::int
        AND x.late_min=(s->>'late_min')::int)
    GROUP BY w.id
  ), employees AS (
    SELECT e.id, e.employee_code,e.employment_status, trim(e.first_name||' '||e.last_name) employee_name, d.name department_name
    FROM hr_employees e LEFT JOIN hr_departments d ON d.id=e.department_id
    WHERE EXISTS (SELECT 1 FROM changed WHERE employee_id=e.id) OR e.employment_status IN ('active','probation') AND
      (EXISTS(SELECT 1 FROM events WHERE employee_id=e.id) OR EXISTS(SELECT 1 FROM hr_warnings WHERE employee_id=e.id AND late_generated))
  ), base AS (
    SELECT e.*, e.employment_status IN ('active','probation') is_active, w.warning_level,
      (w.incident_date+INTERVAL '1 year')::DATE expires_on,
      CASE WHEN (w.incident_date+INTERVAL '1 year')::DATE<=today
        THEN (w.incident_date+INTERVAL '1 year')::TIMESTAMP AT TIME ZONE 'Asia/Bangkok'
        ELSE COALESCE(w.acknowledged_at,w.approved_at) END cutoff,
      p.id pending_warning_id, p.case_number pending_case_number, p.status pending_status,
      (SELECT max(work_date) FROM events WHERE employee_id=e.id AND status<>'exempt' AND late_min>5) last_late_date
    FROM employees e
    LEFT JOIN LATERAL (
      SELECT * FROM hr_warnings WHERE employee_id=e.id AND late_generated AND status<>'cancelled'
        AND (acknowledged_at IS NOT NULL OR (warning_level='termination_review' AND approved_at IS NOT NULL))
      ORDER BY COALESCE(approved_at,acknowledged_at,created_at) DESC,id DESC LIMIT 1
    ) w ON true
    LEFT JOIN LATERAL (
      SELECT * FROM hr_warnings WHERE employee_id=e.id AND late_generated
        AND status IN ('draft','pending_review','changes_requested','pending_approval','approved','pending_acknowledgement','termination_review')
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) p ON true
  ), ordered AS (
    SELECT x.*,lag(x.work_date) OVER(PARTITION BY x.employee_id ORDER BY x.work_date) previous_date
    FROM events x JOIN base b ON b.id=x.employee_id
    WHERE x.status<>'exempt' AND x.late_min>5 AND (b.cutoff IS NULL OR x.occurred_at>b.cutoff)
  ), rounds AS (
    SELECT x.*,sum(CASE WHEN previous_date IS NULL OR work_date-previous_date>=120 THEN 1 ELSE 0 END)
      OVER(PARTITION BY employee_id ORDER BY work_date) round_number FROM ordered x
  ), current_events AS (
    SELECT x.* FROM rounds x WHERE round_number=(SELECT max(y.round_number) FROM rounds y WHERE y.employee_id=x.employee_id)
      AND today-(SELECT max(y.work_date) FROM rounds y WHERE y.employee_id=x.employee_id)<120
  ), totals AS (
    SELECT b.*,
      CASE WHEN expires_on>today THEN warning_level END current_level,
      greatest(COALESCE(today-last_late_date,0),0) clean_days,
      (SELECT count(*) FROM current_events WHERE employee_id=b.id AND status='included')::INT late_count,
      COALESCE((SELECT sum(late_min) FROM current_events WHERE employee_id=b.id AND status='included'),0)::INT late_minutes,
      (SELECT count(*) FROM current_events WHERE employee_id=b.id AND status='pending')::INT pending_emergency_count,
      COALESCE((SELECT jsonb_agg(to_jsonb(x)-'previous_date'-'round_number' ORDER BY work_date) FROM current_events x WHERE employee_id=b.id AND status='included'),'[]') incidents,
      COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY work_date DESC) FROM events x WHERE employee_id=b.id),'[]') history,
      EXISTS(SELECT 1 FROM changed c WHERE c.employee_id=b.id AND c.blocking) review_required,
      COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.incident_date) FROM changed c
        WHERE c.employee_id=b.id),'[]') review_cases
    FROM base b
  ), rows AS (
    SELECT employee_id,employee_code,employee_name,department_name,late_count,late_minutes,last_late_date,clean_days,
      current_level,CASE WHEN current_level IS NOT NULL THEN expires_on END effective_until,
      CASE current_level WHEN 'verbal' THEN 'written_1' WHEN 'written_1' THEN 'final'
        WHEN 'final' THEN 'termination_review' WHEN 'termination_review' THEN 'termination_review' ELSE 'verbal' END next_level,
      pending_warning_id,pending_case_number,pending_status,pending_emergency_count,review_required,review_cases,incidents,history,
      (is_active AND NOT review_required AND (late_count>=3 OR late_minutes>=120) AND pending_warning_id IS NULL AND pending_emergency_count=0
        AND COALESCE(current_level,'')<>'termination_review') eligible
    FROM (SELECT id employee_id,totals.* FROM totals) t
  ) SELECT jsonb_build_object('start_date',start_day,
      'settings_locked',EXISTS(SELECT 1 FROM hr_warnings WHERE late_generated),
      'ready_count',(SELECT count(*) FROM rows WHERE eligible),
      'rows',COALESCE((SELECT jsonb_agg(to_jsonb(rows) ORDER BY eligible DESC,employee_code) FROM rows),'[]')) INTO result;
  RETURN result;
END; $$;

-- Do not allow closing an affected case while its evidence is disputed.
CREATE OR REPLACE FUNCTION public.hr_late_warning_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE summary JSONB; row_data JSONB; base_day DATE; evidence JSONB; evidence_count INT; evidence_minutes INT;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.late_generated THEN RAISE EXCEPTION 'กรุณายกเลิกเคสแทนการลบ เพื่อรักษาประวัติ'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND OLD.late_generated AND NOT NEW.late_generated THEN RAISE EXCEPTION 'ไม่สามารถยกเลิกการเชื่อมยอดมาสายได้'; END IF;
  IF TG_OP='UPDATE' AND NOT OLD.late_generated AND NEW.late_generated THEN RAISE EXCEPTION 'กรุณาสร้างเคสผ่านหน้าสะสมการมาสาย'; END IF;
  IF NOT NEW.late_generated THEN RETURN NEW; END IF;
  IF NOT check_user_role(auth.uid(),ARRAY['superadmin','admin','account','hr']) THEN
    IF TG_OP<>'UPDATE' OR OLD.employee_id IS DISTINCT FROM hr_my_employee_id()
      OR OLD.status<>'pending_acknowledgement' OR NEW.status NOT IN ('acknowledged','acknowledgement_refused') THEN
      RAISE EXCEPTION 'ไม่มีสิทธิ์แก้ไขเคสสะสมการมาสาย';
    END IF;
    IF (to_jsonb(NEW)-ARRAY['status','acknowledged_at','employee_response','updated_at']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['status','acknowledged_at','employee_response','updated_at']) THEN
      RAISE EXCEPTION 'พนักงานบันทึกได้เฉพาะการรับทราบและคำชี้แจง';
    END IF;
    NEW.acknowledged_at := now();
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.employee_id::TEXT,653));
  IF TG_OP='UPDATE' THEN
    IF NEW.employee_id IS DISTINCT FROM OLD.employee_id OR NEW.offense_type_id IS DISTINCT FROM OLD.offense_type_id
      OR NEW.warning_level IS DISTINCT FROM OLD.warning_level OR NEW.incident_date IS DISTINCT FROM OLD.incident_date
      OR NEW.late_start_date IS DISTINCT FROM OLD.late_start_date THEN
      RAISE EXCEPTION 'เคสสะสมมาสายไม่สามารถเปลี่ยนพนักงาน ขั้น หรือวันที่เหตุได้ กรุณายกเลิกและสร้างใหม่';
    END IF;
    IF NEW.status='cancelled' AND OLD.status<>'cancelled' AND NULLIF(btrim(NEW.resolution_note),'') IS NULL THEN
      RAISE EXCEPTION 'กรุณาระบุเหตุผลที่ยกเลิกหรือเพิกถอน';
    END IF;
    IF NEW.status='closed' AND OLD.status<>'closed' AND EXISTS(
      SELECT 1 FROM jsonb_array_elements(hr_late_summary_internal()->'rows') r
        CROSS JOIN LATERAL jsonb_array_elements(r->'review_cases') c WHERE c->>'id'=NEW.id::text
    ) THEN RAISE EXCEPTION 'ข้อมูลการมาสายเปลี่ยนแปลง กรุณาทบทวนก่อนปิดเคส'; END IF;
    IF NEW.status IN ('cancelled','closed','changes_requested') THEN RETURN NEW; END IF;
  END IF;
  IF TG_OP='INSERT' OR (TG_OP='UPDATE' AND NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN
    ('pending_review','pending_approval','pending_acknowledgement','termination_review','acknowledged','acknowledgement_refused')) THEN
    summary := hr_late_summary_internal();
    SELECT x INTO row_data FROM jsonb_array_elements(summary->'rows') x WHERE x->>'employee_id'=NEW.employee_id::TEXT;
    IF row_data IS NULL OR (row_data->>'pending_emergency_count')::INT>0 THEN
      RAISE EXCEPTION 'ยอดไม่ถึงเกณฑ์ หรือมีลาฉุกเฉินรอพิจารณา กรุณาทบทวนเคส';
    END IF;
    IF TG_OP='INSERT' AND NOT (row_data->>'eligible')::BOOLEAN THEN RAISE EXCEPTION 'มีเคสรอดำเนินการแล้ว'; END IF;
    IF (row_data->>'review_required')::BOOLEAN THEN RAISE EXCEPTION 'เวลา/ข้อยกเว้นเปลี่ยนแปลง กรุณาทบทวนยอดและส่งตรวจใหม่'; END IF;
    -- A warning expiring while this draft waits must not silently escalate the new cycle.
    IF NEW.warning_level IS DISTINCT FROM row_data->>'next_level' THEN RAISE EXCEPTION 'ขั้นเตือนเปลี่ยนแปลง กรุณายกเลิกเคสและสร้างร่างใหม่'; END IF;
    -- A 120-day counter reset does not erase the evidence of an already-created case.
    evidence := CASE WHEN TG_OP='INSERT' THEN '[]'::JSONB ELSE OLD.late_incidents_snapshot END || (row_data->'incidents');
    SELECT COALESCE(jsonb_agg(x ORDER BY x->>'work_date'),'[]') INTO evidence FROM (
      SELECT DISTINCT ON (x->>'work_date') x FROM jsonb_array_elements(evidence) WITH ORDINALITY a(x,n)
      ORDER BY x->>'work_date',n DESC
    ) unique_events;
    SELECT count(*)::INT,COALESCE(sum((x->>'late_min')::INT),0)::INT INTO evidence_count,evidence_minutes FROM jsonb_array_elements(evidence) x;
    IF evidence_count<3 AND evidence_minutes<120 THEN RAISE EXCEPTION 'ยอดไม่ถึงเกณฑ์ กรุณาทบทวนเคส'; END IF;
    IF NEW.status IN ('acknowledged','acknowledgement_refused') AND NEW.acknowledged_at IS NULL THEN
      RAISE EXCEPTION 'กรุณาบันทึกวันและเวลาที่แจ้งรับทราบ';
    END IF;
    NEW.late_incidents_snapshot := evidence;
    SELECT min((x->>'work_date')::DATE) INTO base_day FROM jsonb_array_elements(NEW.late_incidents_snapshot) x;
    IF (base_day+INTERVAL '1 year')::DATE<=(now() AT TIME ZONE 'Asia/Bangkok')::DATE THEN
      RAISE EXCEPTION 'เหตุที่ใช้เตือนเกินอายุหนึ่งปีแล้ว กรุณายกเลิกและพิจารณาใหม่';
    END IF;
    NEW.incident_date := base_day;
    NEW.effective_until := (base_day+INTERVAL '1 year')::DATE;
    NEW.description := 'สะสม '||evidence_count||' ครั้ง รวม '||evidence_minutes||E' นาที\n'||
      (SELECT string_agg((x->>'work_date')||' เริ่ม '||to_char(make_interval(mins=>(x->>'expected_min')::INT),'HH24:MI')||
        ' เข้า '||to_char(make_interval(mins=>(x->>'actual_min')::INT),'HH24:MI')||' สาย '||(x->>'late_min')||' นาที',E'\n' ORDER BY x->>'work_date')
        FROM jsonb_array_elements(NEW.late_incidents_snapshot) x);
  ELSE
    IF NEW.late_incidents_snapshot IS DISTINCT FROM OLD.late_incidents_snapshot THEN
      RAISE EXCEPTION 'ไม่สามารถแก้ไขหลักฐานสะสมโดยตรงได้ กรุณาทบทวนยอด';
    END IF;
    NEW.effective_until := (NEW.incident_date+INTERVAL '1 year')::DATE;
  END IF;
  RETURN NEW;
END; $$;

-- Employees see their own day's outcome only. HR evidence stays restricted.
create function public.hr_my_clock_in_review(p_date date) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'exempt',exists(select 1 from hr_late_exceptions x where x.employee_id=hr_my_employee_id()
      and x.work_date=p_date and x.exempt),
    'certified_time',(select certified_time from hr_time_certifications c
      where c.employee_id=hr_my_employee_id() and c.work_date=p_date and c.entry_type='clock_in'));
$$;
revoke all on function public.hr_my_clock_in_review(date) from public,anon;
grant execute on function public.hr_my_clock_in_review(date) to authenticated;
