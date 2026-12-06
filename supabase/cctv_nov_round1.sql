-- Promote the original hand-noted Excel baseline ('excel', 2026-11-10) to become
-- November's Round 1 manual check ('portal', 2026-11-07), shifting 14 -> ครั้งที่ 2,
-- 22 -> ครั้งที่ 3, 28 -> ครั้งที่ 4. Uses each active camera's capacity (the
-- "ข้อมูลเดิม" figures shown below 14 พ.ย.) and preserves broken cameras from 'excel'.
update public.cctv_checks c
set check_date = '2026-11-07',
    source     = 'portal',
    checker    = 'กรอกมือ (จดจากหน้าจอ NVR)',
    items      = (
      select jsonb_agg(
        case
          when coalesce((m.i->>'ok')::boolean, true) = false
            then jsonb_build_object(
              'name', a.name,
              'days', null,
              'ok', false,
              'note', coalesce(nullif(m.i->>'note', ''), 'ไม่สามารถบันทึกย้อนหลังได้')
            )
          else jsonb_build_object(
              'name', a.name,
              'days', a.capacity,
              'ok', true,
              'note', ''
            )
        end
        order by a.sort
      )
      from public.cctv_cameras a
      left join lateral (
        select el as i
        from jsonb_array_elements(c.items) el
        where el->>'name' = a.name
        limit 1
      ) m on true
      where a.nvr = c.nvr and a.active = true
    )
where c.source = 'excel';
