-- Promote the original hand-noted Excel baseline ('excel', 2026-11-10) to become
-- November's Round 1 manual check ('portal', 2026-11-07), shifting 14 -> ครั้งที่ 2,
-- 22 -> ครั้งที่ 3, 28 -> ครั้งที่ 4. Safe/idempotent if already updated.
update public.cctv_checks
set check_date = '2026-11-07',
    source     = 'portal',
    checker    = 'กรอกมือ (จดจากหน้าจอ NVR)'
where source = 'excel';
