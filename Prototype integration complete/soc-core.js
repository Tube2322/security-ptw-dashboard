/* ============================================================
   SOC Command Center — CENTRAL DATA LAYER (single source of truth)
   window.SOCCore
     • Form registry  : fields per module (stable fieldId, order, active)
     • Records        : reportDate vs submittedAt kept separate
     • Aggregation    : COUNT / SUM / AVERAGE / MIN / MAX / LATEST
     • Date index     : months → dates that actually have records
     • Reactive       : subscribe() fires on every write, cross-tab AND cross-device
     • Auth           : email/password session for the Admin Console only
   No UI code lives here. No dashboard keeps its own dataset.

   Backed by Supabase (see soc-config.js for the client). Every read method below (fields(),
   query(), allRecords(), ...) stays fully SYNCHRONOUS over an in-memory `state` object — nothing
   in either .dc.html file had to change to a Promise-based call. `state` starts empty and is
   populated by the initial fetch below; once it resolves, subscribe() fires exactly like it did
   for a localStorage write, so already-mounted components just re-render with real data.
   Row Level Security, not this file, is what actually keeps the data safe — see the
   `init_soc_schema` migration for the policies. This file only shapes rows into/out of the JS
   objects the dashboards expect.
   ============================================================ */
(function () {
  var sb = window.supabaseClient;
  var EVT = 'soc:core';
  var PORTAL_EVT = 'soc:portal';
  var AUTH_EVT = 'soc:auth';
  var PROFILE_EVT = 'soc:profile';

  /* traffic and traffic_tt match seriesPalette()'s trafficCarDay per module in the Admin
     Console — same pink family, different hue angle (rose vs orchid) so the two traffic pages
     are tellable apart by color, not just by name. */
  var PALETTE = { traffic: '#d6558a', traffic_tt: '#b8478f', golf: '#3fbf8f', visitors: '#a874e8', elevator: '#e0763f', monthly: '#c2739c' };

  /* A group is a *folder* of modules, not a module itself — it owns no fields and no records.
     Its only job is that both the Admin nav and the Entry Portal require one tap into the
     group before its member modules become reachable, so five monthly-inspection forms don't
     sit at the same level as the daily operational ones. Modules opt in with `group: <id>`;
     everything without a `group` stays top-level exactly as before. */
  var GROUPS = [
    { id: 'monthly', code: 'MI', name: 'ตรวจประจำเดือน', en: 'Monthly Inspection',
      desc: 'สรุปผลการตรวจประจำเดือน 5 หัวข้อ', color: PALETTE.monthly }
  ];

  var MODULES = [
    { id: 'traffic', code: 'TR', name: 'รถเข้า-ออก', en: 'Traffic', formId: 'form_traffic',
      desc: 'บันทึกจำนวนรถเข้า-ออก แยกกะกลางวัน/กลางคืน', color: PALETTE.traffic,
      kind: 'traffic', fieldPrefix: 'traffic', dateField: 'traffic_date', nameField: 'traffic_name', inspectorField: 'traffic_inspector' },
    { id: 'traffic_tt', code: 'TT', name: 'รถเข้า-ออก ทะเลทอง', en: 'Traffic – Talay Thong', formId: 'form_traffic_tt',
      desc: 'บันทึกจำนวนรถที่เข้ามาจอดในลานจอดทะเลทองรายวัน (รถเจ้าหน้าที่ / รถอื่น) และรถที่ตกค้าง', color: PALETTE.traffic_tt,
      kind: 'parking', fieldPrefix: 'tt', dateField: 'tt_date', nameField: 'tt_name', inspectorField: null },
    { id: 'golf', code: 'GF', name: 'รถกอล์ฟ', en: 'Golf Fleet', formId: 'form_golf',
      desc: 'บันทึกจำนวนรอบรถกอล์ฟรายคัน รองรับสถานะ OFF', color: PALETTE.golf,
      kind: 'golf', fieldPrefix: 'golf', dateField: 'golf_date', nameField: 'golf_name', inspectorField: 'golf_inspector' },
    { id: 'visitors', code: 'VS', name: 'Visitor', en: 'Visitors', formId: 'form_visitors',
      desc: 'บันทึก Visitor ทั่วไปและผู้รับเหมา', color: PALETTE.visitors,
      kind: 'visitors', fieldPrefix: 'visitor', dateField: 'visitor_date', nameField: 'visitor_name', inspectorField: 'visitor_inspector' },

    /* ---- ตรวจประจำเดือน (group: monthly) ----
       One record = one month's summary for that category, so these stay sparse (~12/year
       each). They all share kind:'monthly', which routes them to the *generic* dashboard
       builder that derives its KPIs and charts from the live field list — these five are the
       only modules whose questions the admin is expected to reshape freely, so nothing here
       may depend on a specific fieldId the way the daily modules do. */
    { id: 'monthly_inspection_golf_cart', code: 'M1', name: 'รถกอล์ฟ', en: 'Monthly – Golf Cart', formId: 'form_monthly_golf_cart',
      desc: 'สรุปผลตรวจสภาพรถกอล์ฟประจำเดือน', color: PALETTE.monthly, group: 'monthly',
      kind: 'monthly', fieldPrefix: 'mi_golf', dateField: 'mi_golf_date', nameField: 'mi_golf_name', inspectorField: 'mi_golf_name' },
    { id: 'monthly_inspection_acc_door', code: 'M2', name: 'ประตู ACC', en: 'Monthly – ACC Door', formId: 'form_monthly_acc_door',
      desc: 'เช็คความพร้อมใช้ประตู ACC', color: PALETTE.monthly, group: 'monthly',
      kind: 'monthly', fieldPrefix: 'mi_acc', dateField: 'mi_acc_date', nameField: 'mi_acc_checker_name', inspectorField: 'mi_acc_inspector_name' },
    { id: 'monthly_inspection_cctv', code: 'M3', name: 'กล้องวงจรปิด', en: 'Monthly – CCTV', formId: 'form_monthly_cctv',
      desc: 'เช็คความพร้อมใช้งานกล้อง CCTV', color: PALETTE.monthly, group: 'monthly',
      /* the real form has no name/inspector question at all — same as elevator, which already
         shows "—" for ผู้กรอก with no ill effect */
      kind: 'monthly', fieldPrefix: 'mi_cctv', dateField: 'mi_cctv_date', nameField: null, inspectorField: null },
    { id: 'monthly_inspection_fire_extinguisher', code: 'M4', name: 'ถังดับเพลิง', en: 'Monthly – Fire Extinguisher', formId: 'form_monthly_fire_extinguisher',
      desc: 'แบบฟอร์มสำรวจถังดับเพลิง', color: PALETTE.monthly, group: 'monthly',
      kind: 'monthly', fieldPrefix: 'mi_fire_ext', dateField: 'mi_fire_ext_date', nameField: 'mi_fire_ext_checker_name', inspectorField: 'mi_fire_ext_inspector_name' },
    { id: 'monthly_inspection_fire_exit', code: 'M5', name: 'ประตูหนีไฟ', en: 'Monthly – Fire Exit', formId: 'form_monthly_fire_exit',
      desc: 'ตรวจเช็คความพร้อมประตูหนีไฟ', color: PALETTE.monthly, group: 'monthly',
      kind: 'monthly', fieldPrefix: 'mi_fire_exit', dateField: 'mi_fire_exit_date', nameField: 'mi_fire_exit_checker_name', inspectorField: 'mi_fire_exit_inspector_name' },

    /* เบิกจ่ายน้ำกลั่น รถกอล์ฟ — one record per withdrawal, mirroring the other department's form of
       the same name (forward-msforms.js FORMS.golf_water). Form-driven (kind 'monthly' = the generic
       dashboard), but a tile of its own, not part of the monthly-inspection group. */
    { id: 'golf_water', code: 'GW', name: 'เบิกน้ำกลั่นรถกอล์ฟ', en: 'Golf Cart – Distilled Water', formId: 'form_golf_water',
      desc: 'บันทึกการเบิกจ่ายน้ำกลั่นสำหรับรถกอล์ฟ', color: PALETTE.golf,
      kind: 'monthly', fieldPrefix: 'gw', dateField: 'gw_date', nameField: 'gw_name', inspectorField: null }
  ];

  /* The code's own name for each module, kept aside so a custom label (see loadModuleLabels /
     setModuleName below) can be reset back to it — MODULES[i].name itself gets overwritten in
     place with whatever the admin saved, since every screen reads the name straight off the
     shared MODULES array or via module(id) rather than through a separate lookup. */
  var DEFAULT_MODULE_NAMES = {};
  MODULES.forEach(function (m) { DEFAULT_MODULE_NAMES[m.id] = m.name; });

  var TYPES = [
    { id: 'text', label: 'Short Text' },
    { id: 'textarea', label: 'Long Text' },
    { id: 'number', label: 'Number' },
    { id: 'select', label: 'Dropdown' },
    { id: 'radio', label: 'Multiple Choice' },
    { id: 'checkbox', label: 'Checkbox' },
    { id: 'date', label: 'Date' },
    { id: 'time', label: 'Time' }
  ];

  /* "หัวหน้าวันชัย" added as the reset-time default because it is the exact choice text on the
     other department's traffic_golf_daily Microsoft Form (forward-msforms.js
     FORMS.traffic_golf_daily) — typing "วันชัย" there instead sends the answer into that form's
     free-text "อื่นๆ" box rather than checking the intended radio. This constant only seeds a
     fresh install or a full reset, though: the live traffic_name/golf_name fields' actual
     options are whatever an admin has since edited into form_fields.options via Form Builder
     (already corrected there directly — see the ms_forms name-mismatch fix). */
  var OPERATORS = ['หัวหน้าวันชัย', 'สมชาย ปานทอง', 'วิชัย สุขใจ', 'ณัฐพล กิตติ', 'อนันต์ ทองดี'];

  function emptyForms() { var o = {}; MODULES.forEach(function (m) { o[m.id] = []; }); return o; }
  function emptyCounts() { var o = {}; MODULES.forEach(function (m) { o[m.id] = 0; }); return o; }

  function f(id, label, type, o) {
    o = o || {};
    return {
      fieldId: id, label: label, type: type,
      required: !!o.required, active: true, order: 0,
      options: o.options || [], placeholder: o.placeholder || '',
      helper: o.helper || '', group: o.group || 'ข้อมูลทั่วไป',
      unit: o.unit || '', allowOff: !!o.allowOff, allowCustom: !!o.allowCustom, system: !!o.system
    };
  }

  /* The code's own definition of every field, and which ones a dashboard formula reads by
     fieldId (`system: true`). Used to (a) seed the database once, and (b) re-lock the `system`
     flag on whatever the database returns — see applySystemFlags(). */
  function defaultForms() {
    var forms = {
      traffic: [
        f('traffic_date', 'วันที่', 'date', { required: true, system: true }),
        f('traffic_name', 'ชื่อผู้กรอก', 'select', { required: true, system: true, options: OPERATORS.slice(), placeholder: 'เลือกชื่อ หรือพิมพ์ชื่อเอง', allowCustom: true }),
        f('traffic_car_in_day', 'รถยนต์ขาเข้า 08.00–20.00', 'number', { required: true, group: 'กะกลางวัน 08.00–20.00', placeholder: '0', unit: 'คัน', system: true }),
        f('traffic_moto_in_day', 'มอเตอร์ไซค์ขาเข้า 08.00–20.00', 'number', { required: true, group: 'กะกลางวัน 08.00–20.00', placeholder: '0', unit: 'คัน', system: true }),
        f('traffic_car_out_day', 'รถยนต์ขาออก 08.00–20.00', 'number', { required: true, group: 'กะกลางวัน 08.00–20.00', placeholder: '0', unit: 'คัน', system: true }),
        f('traffic_moto_out_day', 'มอเตอร์ไซค์ขาออก 08.00–20.00', 'number', { required: true, group: 'กะกลางวัน 08.00–20.00', placeholder: '0', unit: 'คัน', system: true }),
        f('traffic_car_in_night', 'รถยนต์ขาเข้า 20.00–08.00', 'number', { required: true, group: 'กะกลางคืน 20.00–08.00', placeholder: '0', unit: 'คัน', system: true }),
        f('traffic_moto_in_night', 'มอเตอร์ไซค์ขาเข้า 20.00–08.00', 'number', { required: true, group: 'กะกลางคืน 20.00–08.00', placeholder: '0', unit: 'คัน', system: true }),
        f('traffic_car_out_night', 'รถยนต์ขาออก 20.00–08.00', 'number', { required: true, group: 'กะกลางคืน 20.00–08.00', placeholder: '0', unit: 'คัน', system: true }),
        f('traffic_moto_out_night', 'มอเตอร์ไซค์ขาออก 20.00–08.00', 'number', { required: true, group: 'กะกลางคืน 20.00–08.00', placeholder: '0', unit: 'คัน', system: true }),
        f('traffic_inspector', 'ลงชื่อผู้ตรวจสอบ', 'text', { group: 'ผู้ตรวจสอบ', placeholder: 'ชื่อ-นามสกุล', system: true }),
        f('traffic_note', 'หมายเหตุ', 'textarea', { group: 'ผู้ตรวจสอบ', placeholder: 'เหตุการณ์ผิดปกติ (ถ้ามี)' })
      ],
      traffic_tt: [
        f('tt_date', 'วันที่', 'date', { required: true, system: true }),
        f('tt_name', 'ชื่อผู้กรอก', 'select', { required: true, system: true, options: OPERATORS.slice(), placeholder: 'เลือกชื่อ หรือพิมพ์ชื่อเอง', allowCustom: true }),
        /* the same five questions, in the same order, as the other department's live "ลานจอดทะเลทอง"
           Microsoft Form (forward-msforms.js FORMS.traffic_tt) — the form here is the form there */
        f('tt_staff_cars', 'จำนวนรถเจ้าหน้าที่ ที่เข้ามาจอด', 'number', { required: true, group: 'จำนวนรถในลานจอด', placeholder: '0', unit: 'คัน', system: true }),
        f('tt_other_cars', 'จำนวนรถที่ไม่ใช่เจ้าหน้าที่ ที่เข้ามาจอด (ถ้ามี)', 'number', { group: 'จำนวนรถในลานจอด', placeholder: '0', unit: 'คัน', helper: 'ไม่มีให้เว้นว่าง (ระบบส่งเป็น 0)', system: true }),
        f('tt_left_cars', 'จำนวนรถที่ตกค้าง', 'number', { required: true, group: 'จำนวนรถในลานจอด', placeholder: '0', unit: 'คัน', system: true })
      ],
      golf: [
        f('golf_date', 'วันที่', 'date', { required: true, system: true }),
        f('golf_name', 'ชื่อผู้กรอก', 'select', { required: true, system: true, options: OPERATORS.slice(), placeholder: 'เลือกชื่อ หรือพิมพ์ชื่อเอง', allowCustom: true }),
        /* no shift picker: which cart runs which shift is fixed in practice (cart 1 = night,
           carts 2-4 = day, confirmed operationally, not something a guard chooses per
           submission), so golfMetrics() below classifies rounds by cart number instead of
           asking for it here. The old golf_shift field is deactivated in the database rather
           than deleted, so historical records keep whatever value they were saved with. */
        f('golf_cart_1', 'รถกอล์ฟ 1 — จำนวนรอบ', 'number', { required: true, group: 'จำนวนรอบรายคัน', placeholder: '0 หรือ OFF', allowOff: true, unit: 'รอบ', helper: 'กรอก OFF หากรถไม่ได้ให้บริการ · คันนี้นับเป็นกะกลางคืนเสมอ', system: true }),
        f('golf_cart_2', 'รถกอล์ฟ 2 — จำนวนรอบ', 'number', { required: true, group: 'จำนวนรอบรายคัน', placeholder: '0 หรือ OFF', allowOff: true, unit: 'รอบ', system: true }),
        f('golf_cart_3', 'รถกอล์ฟ 3 — จำนวนรอบ', 'number', { required: true, group: 'จำนวนรอบรายคัน', placeholder: '0 หรือ OFF', allowOff: true, unit: 'รอบ', system: true }),
        f('golf_cart_4', 'รถกอล์ฟ 4 — จำนวนรอบ', 'number', { required: true, group: 'จำนวนรอบรายคัน', placeholder: '0 หรือ OFF', allowOff: true, unit: 'รอบ', system: true }),
        f('golf_inspector', 'ลงชื่อผู้ตรวจสอบ', 'text', { group: 'ผู้ตรวจสอบ', placeholder: 'ชื่อ-นามสกุล', system: true }),
        f('golf_note', 'หมายเหตุ', 'textarea', { group: 'ผู้ตรวจสอบ', placeholder: 'เช่น รถคันที่ 3 เข้าซ่อม' })
      ],
      /* Extended to mirror the other department's real Microsoft Forms question set 1:1 (per
         type: count, org, contact/dept, card no., time in, time out, note) so the auto-forward
         feature has real data to send instead of leaving 6 of their 16 questions blank every
         time. visitor_org/visitor_department keep their original fieldIds (contractor-only,
         same as before this change) so no historical data gets orphaned; everything else here
         is new and additive. */
      visitors: [
        f('visitor_date', 'วันที่', 'date', { required: true, system: true }),
        f('visitor_name', 'ชื่อผู้กรอก', 'select', { required: true, system: true, options: OPERATORS.slice(), placeholder: 'เลือกชื่อ หรือพิมพ์ชื่อเอง', allowCustom: true }),
        f('visitor_general_count', 'จำนวน Visitor ทั่วไป', 'number', { required: true, group: 'Visitor ทั่วไป', placeholder: '0', unit: 'คน', system: true }),
        f('visitor_general_org', 'จากหน่วยงาน (ทั่วไป)', 'text', { group: 'Visitor ทั่วไป', placeholder: 'ชื่อบริษัท / หน่วยงาน' }),
        f('visitor_general_contact', 'ติดต่อ/แผนก (ทั่วไป)', 'text', { group: 'Visitor ทั่วไป', placeholder: 'แผนก/บุคคลที่ติดต่อ' }),
        f('visitor_general_card_no', 'เลขบัตร (ทั่วไป)', 'text', { group: 'Visitor ทั่วไป', placeholder: 'เลขบัตร visitor' }),
        f('visitor_general_time_in', 'เวลาเข้า (ทั่วไป)', 'time', { group: 'Visitor ทั่วไป' }),
        f('visitor_general_time_out', 'เวลาคืนบัตร (ทั่วไป)', 'time', { group: 'Visitor ทั่วไป' }),
        f('visitor_general_note', 'หมายเหตุ Visitor ทั่วไป', 'textarea', { group: 'Visitor ทั่วไป', placeholder: 'เช่น ส่งเอกสาร / ติดต่อสำนักงาน' }),
        f('visitor_contractor_count', 'จำนวน Visitor ผู้รับเหมา', 'number', { required: true, group: 'Visitor ผู้รับเหมา', placeholder: '0', unit: 'คน', system: true }),
        f('visitor_org', 'จากหน่วยงาน (ผู้รับเหมา)', 'text', { group: 'Visitor ผู้รับเหมา', placeholder: 'ชื่อบริษัท / หน่วยงาน' }),
        f('visitor_contractor_contact', 'ติดต่อ/แผนก (ผู้รับเหมา)', 'text', { group: 'Visitor ผู้รับเหมา', placeholder: 'แผนก/บุคคลที่ติดต่อ' }),
        f('visitor_contractor_card_no', 'เลขบัตร (ผู้รับเหมา)', 'text', { group: 'Visitor ผู้รับเหมา', placeholder: 'เลขบัตร visitor' }),
        f('visitor_contractor_time_in', 'เวลาเข้า (ผู้รับเหมา)', 'time', { group: 'Visitor ผู้รับเหมา' }),
        f('visitor_contractor_time_out', 'เวลาคืนบัตร (ผู้รับเหมา)', 'time', { group: 'Visitor ผู้รับเหมา' }),
        f('visitor_contractor_note', 'หมายเหตุ Visitor ผู้รับเหมา', 'textarea', { group: 'Visitor ผู้รับเหมา', placeholder: 'เช่น งานซ่อมบำรุงระบบไฟฟ้า' }),
        f('visitor_department', 'แผนกที่ติดต่อ (เลือกได้หลายแผนก)', 'checkbox', { group: 'Visitor ผู้รับเหมา', options: ['วิศวกรรม', 'ความปลอดภัย', 'ธุรการ', 'จัดซื้อ'], helper: 'เลือกได้มากกว่า 1 แผนก หรือพิมพ์แผนกอื่นเองด้านล่าง', allowCustom: true }),
        f('visitor_inspector', 'ลงชื่อผู้ตรวจสอบ', 'text', { group: 'ผู้ตรวจสอบ', placeholder: 'ชื่อ-นามสกุล', system: true })
      ],
      elevator: [
        f('elevator_date', 'วันที่', 'date', { required: true, system: true }),
        f('elevator_lift', 'ลิฟต์ตัวที่', 'radio', { required: true, system: true, options: ['PL01 — ลิฟต์ตัวที่ 1', 'PL02 — ลิฟต์ตัวที่ 2', 'PL03 — ลิฟต์ตัวที่ 3', 'PL04 — ลิฟต์ตัวที่ 4', 'CL01 — ลิฟต์ตัวที่ 5', 'CL02 — ลิฟต์ตัวที่ 6', 'SL03 — ลิฟต์ตัวที่ 7', 'SL04 — ลิฟต์ตัวที่ 8'] }),
        f('elevator_remark', 'หมายเหตุ', 'radio', { required: true, system: true, options: ['กดผิด', 'ยืนพิง', 'อื่นๆ'], allowCustom: true }),
        f('elevator_user_type', 'ประเภทผู้ใช้', 'radio', { required: true, system: true, options: ['พนักงาน', 'ลูกค้า', 'ผู้รับเหมา'] })
      ],

      /* ---- ตรวจประจำเดือน — the four categories with a real question set (as typed out by
         the site). Every non-date/name field is left unlocked (`system` omitted, defaults to
         false), same as every other module's optional/count-type questions — the admin can add,
         reword or delete any of these, and buildDynamic() picks the change up automatically. */
      monthly_inspection_cctv: [
        f('mi_cctv_date', 'วันที่', 'date', { required: true, system: true, group: 'ข้อมูลการตรวจ' }),
        f('mi_cctv_time', 'เวลา', 'time', { required: true, group: 'ข้อมูลการตรวจ' }),
        f('mi_cctv_nvr_name', 'NVR - ชื่อกล้อง', 'text', { required: true, group: 'ข้อมูลการตรวจ', placeholder: 'ชื่อกล้องตาม NVR' }),
        f('mi_cctv_location', 'ชั้น/ตำแหน่งกล้อง', 'text', { required: true, group: 'ข้อมูลการตรวจ', placeholder: 'เช่น ชั้น 3 โถงลิฟต์' }),
        f('mi_cctv_dust', 'มีฝุ่นเกาะหรือไม่', 'radio', { required: true, group: 'สภาพกล้อง', options: ['มี', 'ไม่มี'] }),
        f('mi_cctv_crack', 'มีรอยแตกหรือไม่', 'radio', { required: true, group: 'สภาพกล้อง', options: ['มี', 'ไม่มี'] }),
        f('mi_cctv_dirty', 'สิ่งสกปรกเลอะที่ตัวกล้องและเลนส์กล้อง', 'radio', { required: true, group: 'สภาพกล้อง', options: ['มี', 'ไม่มี'] }),
        f('mi_cctv_status', 'กล้องใช้งานได้ปกติหรือไม่', 'radio', { required: true, group: 'สภาพกล้อง', options: ['ปกติ', 'ไม่สามารถใช้งานได้'] }),
        f('mi_cctv_note', 'หากพบสิ่งผิดปกติ ระบุข้อและเขียนหมายเหตุ', 'textarea', { group: 'สภาพกล้อง', placeholder: 'ระบุข้อที่พบ และรายละเอียด' })
      ],
      monthly_inspection_fire_extinguisher: [
        f('mi_fire_ext_date', 'วัน/เดือน/ปี', 'date', { required: true, system: true, group: 'ข้อมูลการตรวจ' }),
        f('mi_fire_ext_floor', 'ชั้นที่', 'radio', { required: true, group: 'ข้อมูลการตรวจ',
          options: ['ชั้น G', 'ชั้นที่ 1', 'ชั้นที่ 2', 'ชั้นที่ 3', 'ชั้นที่ 4', 'ชั้นที่ 5', 'ชั้นที่ 6', 'ชั้นที่ 7', 'ชั้นที่ 8', 'ชั้นที่ 9', 'ชั้นที่ 10', 'ชั้นที่ 11', 'ชั้นที่ 12 ดาดฟ้า', 'ตึกบริการ ชั้น 1', 'ตึกบริการ ชั้น 2', 'ตึกบริการ ชั้น 3', 'ตึกบริการ ชั้น 4', 'ลานจอด'],
          allowCustom: true }),
        f('mi_fire_ext_tank_no', 'ชั้น/ถังที่', 'text', { required: true, group: 'ข้อมูลการตรวจ', placeholder: 'ตัวอย่าง 7-1' }),
        f('mi_fire_ext_type', 'ชนิดของถัง', 'radio', { required: true, group: 'สภาพถัง', options: ['ABFFC', 'CO2'], allowCustom: true }),
        f('mi_fire_ext_size', 'ขนาด (ปอนด์)', 'radio', { required: true, group: 'สภาพถัง', options: ['10'], allowCustom: true }),
        f('mi_fire_ext_condition', 'สภาพถัง', 'radio', { required: true, group: 'สภาพถัง', options: ['ถังบุบ', 'มีรอยขีดข่วน', 'ปกติ'], allowCustom: true }),
        f('mi_fire_ext_gauge', 'เกจวัด', 'radio', { required: true, group: 'สภาพถัง', options: ['อยู่ในเกจวัด (สีเขียว)', 'ไม่อยู่ในเกจวัด (สีแดง)'], allowCustom: true }),
        f('mi_fire_ext_pin', 'สลัก', 'radio', { required: true, group: 'สภาพถัง', options: ['มี', 'ไม่มี', 'หลุด'], allowCustom: true }),
        f('mi_fire_ext_weight', 'น้ำหนัก', 'radio', { required: true, group: 'สภาพถัง', options: ['ปกติ', 'เบา', 'หนัก'], allowCustom: true }),
        f('mi_fire_ext_hose', 'สายฉีด', 'radio', { required: true, group: 'สภาพถัง', options: ['แตก', 'แข็ง', 'อ่อน', 'ปกติ'], allowCustom: true }),
        f('mi_fire_ext_obstruction', 'สิ่งกีดขวาง', 'radio', { required: true, group: 'สภาพถัง', options: ['มี', 'ไม่มี'], allowCustom: true }),
        f('mi_fire_ext_label', 'ป้าย', 'radio', { required: true, group: 'สภาพถัง', options: ['ปกติ', 'ฉีก/ขาด', 'หลุด'], allowCustom: true }),
        f('mi_fire_ext_checker_name', 'ลงชื่อผู้เช็คถัง', 'text', { required: true, system: true, group: 'ผู้ตรวจสอบ' }),
        f('mi_fire_ext_inspector_name', 'ลงชื่อผู้ตรวจสอบ', 'text', { required: true, group: 'ผู้ตรวจสอบ' }),
        f('mi_fire_ext_note', 'หมายเหตุ', 'textarea', { group: 'ผู้ตรวจสอบ' })
      ],
      monthly_inspection_acc_door: [
        f('mi_acc_date', 'วันที่', 'date', { required: true, system: true, group: 'ข้อมูลการตรวจ' }),
        f('mi_acc_time', 'เวลา', 'time', { required: true, group: 'ข้อมูลการตรวจ' }),
        f('mi_acc_reader_status', 'เครื่องอ่านบัตรและป้อนรหัส (Card Reader & Keypad) ใช้งานได้ปกติหรือไม่', 'radio', { required: true, group: 'ข้อมูลการตรวจ', options: ['ปกติ', 'ผิดปกติ'], allowCustom: true }),
        f('mi_acc_floor', 'ชั้น', 'radio', { required: true, group: 'ข้อมูลการตรวจ',
          options: ['G', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12 ดาดฟ้า', 'ตึกบริการ 1', 'ตึกบริการ 2', 'ตึกบริการ 3', 'ตึกบริการ 4', 'ดาดฟ้า ตึกบริการ'],
          allowCustom: true }),
        f('mi_acc_electric_lock', 'กลอนไฟฟ้าอยู่ในสภาพสมบูรณ์ปกติหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['ปกติ', 'ไม่ปกติ'], allowCustom: true }),
        f('mi_acc_magnet', 'แผ่นแม่เหล็กทำงานปกติหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['ปกติ', 'ไม่ปกติ'], allowCustom: true }),
        f('mi_acc_alarm_light', 'มีไฟแจ้งเตือนล็อคหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['มีไฟแจ้งเตือน', 'ไม่มีไฟแจ้งเตือน'], allowCustom: true }),
        f('mi_acc_lock_status', 'ประตูล็อคปกติหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['ล็อคปกติ', 'ประตูไม่ล็อค'], allowCustom: true }),
        f('mi_acc_sensor_box', 'กล่องเซ็นเซอร์สามารถใช้ได้ปกติหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['ใช้ได้ปกติ', 'ใช้ไม่ได้'], allowCustom: true }),
        f('mi_acc_emergency_release', 'กล่อง EMERGENCY DOOR RELEASE อยู่ในสภาพปกติหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['ปกติ', 'ไม่ปกติ'], allowCustom: true }),
        f('mi_acc_note', 'หมายเหตุ', 'textarea', { group: 'สภาพประตู' }),
        f('mi_acc_checker_name', 'ชื่อผู้เช็คประตู ACC', 'text', { required: true, system: true, group: 'ผู้ตรวจสอบ' }),
        f('mi_acc_inspector_name', 'ผู้ตรวจสอบ หัวหน้าแผนกรักษาความปลอดภัย', 'text', { required: true, group: 'ผู้ตรวจสอบ' })
      ],
      monthly_inspection_fire_exit: [
        f('mi_fire_exit_date', 'ว/ด/ป', 'date', { required: true, system: true, group: 'ข้อมูลการตรวจ' }),
        f('mi_fire_exit_time', 'เวลา', 'time', { required: true, group: 'ข้อมูลการตรวจ' }),
        f('mi_fire_exit_door', 'ประตูที่', 'radio', { required: true, group: 'ข้อมูลการตรวจ',
          options: ['ST 1 (ประตูกลาง)', 'ST 2 (ประตูด้านหน้า)', 'ST 4 (ประตูตรงตู้เต่าบิน)', 'ST 5 (หลังห้อง CCTV)', 'ST 6 (ห้องคลังพัสดุ)'], allowCustom: true }),
        f('mi_fire_exit_floor', 'ชั้นที่', 'text', { required: true, group: 'ข้อมูลการตรวจ' }),
        f('mi_fire_exit_obstruction', 'แนวประตูฉุกเฉินมีสิ่งกีดขวางทางหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['มี', 'ไม่มี'] }),
        f('mi_fire_exit_push_open', 'เมื่อเปิดประตูออก ผลักออกจากด้านในได้หรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['ได้', 'ไม่ได้'] }),
        f('mi_fire_exit_alarm', 'เมื่อเปิดประตูฉุกเฉิน มีเสียงแจ้งเตือนหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['มี', 'ไม่มี'] }),
        f('mi_fire_exit_lock_outside', 'เมื่อเปิดประตูเข้าจากด้านนอกประตูล็อคหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['ล็อค', 'ไม่ล็อค'] }),
        f('mi_fire_exit_sign', 'ป้ายสัญลักษณ์มีหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['มี', 'ไม่มี'] }),
        f('mi_fire_exit_damaged', 'ประตูชำรุดหรือไม่', 'radio', { required: true, group: 'สภาพประตู', options: ['ชำรุด', 'ไม่ชำรุด'] }),
        f('mi_fire_exit_checker_name', 'ลงชื่อผู้ตรวจเช็ค', 'text', { required: true, system: true, group: 'ผู้ตรวจสอบ' }),
        f('mi_fire_exit_inspector_name', 'ผู้ตรวจสอบ หัวหน้าหน่วยรักษาความปลอดภัย', 'text', { required: true, group: 'ผู้ตรวจสอบ' }),
        f('mi_fire_exit_note', 'หมายเหตุ', 'textarea', { group: 'ผู้ตรวจสอบ' })
      ],
      /* Golf cart — one submission per cart, matching the other department's own checklist
         question-for-question (their questions 3–12 are multi-select with an "อื่นๆ" box, so
         these are `checkbox` + allowCustom rather than radio; option text is copied verbatim
         from their form so the auto-forward can match each choice exactly). mi_golf_date has
         no counterpart on their form — it stays because this module is filed by month on our
         side (see MODULES' dateField) and is simply not forwarded. */
      golf_water: [
        f('gw_date', 'วันที่เบิก', 'date', { required: true, system: true, group: 'ข้อมูลการเบิก' }),
        f('gw_name', 'ชื่อ-นามสกุล', 'select', { required: true, system: true, group: 'ข้อมูลการเบิก', options: [], placeholder: 'เลือกชื่อ หรือพิมพ์ชื่อเอง', allowCustom: true }),
        f('gw_shift', 'กะเช้า/กะดึก', 'radio', { required: true, group: 'ข้อมูลการเบิก', options: ['เช้า', 'ดึก'] }),
        f('gw_cart', 'ใช้กับรถ', 'radio', { required: true, group: 'ข้อมูลการเบิก', options: ['รถกอล์ฟ 1', 'รถกอล์ฟ 2'] }),
        f('gw_qty', 'จำนวนที่เบิก', 'number', { required: true, group: 'ข้อมูลการเบิก', placeholder: '0' }),
        f('gw_note', 'หมายเหตุ', 'textarea', { group: 'ข้อมูลการเบิก', placeholder: 'ถ้ามี' })
      ],
      monthly_inspection_golf_cart: [
        f('mi_golf_date', 'เดือนที่ตรวจ', 'date', { required: true, system: true, group: 'ข้อมูลการตรวจ', helper: 'เลือกวันใดก็ได้ในเดือนที่ตรวจ' }),
        f('mi_golf_name', 'ชื่อ - นามสกุล', 'select', { required: true, system: true, group: 'ข้อมูลการตรวจ', options: OPERATORS.slice(), placeholder: 'เลือกชื่อ หรือพิมพ์ชื่อเอง', allowCustom: true }),
        f('mi_golf_cart', 'รถกอล์ฟ', 'radio', { required: true, group: 'ข้อมูลการตรวจ', options: ['รถกอล์ฟ 1', 'รถกอล์ฟ 2', 'รถกอล์ฟ 3', 'รถกอล์ฟ 4'] }),
        f('mi_golf_body', 'รอบรถ', 'checkbox', { required: true, group: 'สภาพรถ', options: ['มีรอยแตก/หัก', 'รอยขีดข่วน', 'พร้อมใช้งาน'], allowCustom: true }),
        f('mi_golf_steering', 'พวงมาลัย', 'checkbox', { required: true, group: 'สภาพรถ', options: ['ปกติ', 'ผิดปกติ'], allowCustom: true }),
        f('mi_golf_horn', 'แตร', 'checkbox', { required: true, group: 'สภาพรถ', options: ['ดัง', 'ไม่ดัง', 'พร้อมใช้งาน'], allowCustom: true }),
        f('mi_golf_seat', 'เบาะ', 'checkbox', { required: true, group: 'สภาพรถ', options: ['มีรอยฉีก/ขาด', 'สกปรก', 'สะอาด', 'พร้อมใช้งาน'], allowCustom: true }),
        f('mi_golf_tire', 'ล้อ/ลมยาง', 'checkbox', { required: true, group: 'สภาพรถ', options: ['ยางแบน', 'ยางรั่ว', 'ลมยาง/ปกติ พร้อมใช้งาน'], allowCustom: true }),
        f('mi_golf_cleanliness', 'ความสะอาด', 'checkbox', { required: true, group: 'สภาพรถ', options: ['สะอาด', 'ไม่สะอาด'], allowCustom: true }),
        f('mi_golf_battery', 'แบตเตอร์รี่', 'checkbox', { required: true, group: 'สภาพรถ', options: ['พร้อมใช้งาน', 'ไม่พร้อมใช้งาน'], allowCustom: true }),
        f('mi_golf_suspension', 'ช่วงล่าง', 'checkbox', { required: true, group: 'สภาพรถ', options: ['พร้อมใช้งาน', 'ไม่พร้อมใช้งาน'], allowCustom: true }),
        f('mi_golf_canvas', 'ผ้าใบกันฝน', 'checkbox', { required: true, group: 'สภาพรถ', options: ['มีรอยฉีก/ขาด', 'พร้อมใช้งาน'], allowCustom: true }),
        f('mi_golf_status', 'สถานะรถ', 'checkbox', { required: true, group: 'สภาพรถ', options: ['พร้อมใช้งาน', 'ไม่พร้อมใช้งาน'], allowCustom: true }),
        f('mi_golf_note', 'หมายเหตุ', 'textarea', { group: 'สภาพรถ', placeholder: 'สิ่งที่พบ / รายการที่ต้องแก้ไข (ถ้ามี)' }),
        /* their question 14 (added 2026-11): a 0-10 scale, optional there too */
        f('mi_golf_water', 'ระดับน้ำกลั่น', 'radio', { group: 'สภาพรถ', options: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], helper: 'เลือก 0–10 ตามระดับที่วัดได้ (ไม่บังคับ)' })
      ]
    };
    Object.keys(forms).forEach(function (k) { forms[k].forEach(function (fl, i) { fl.order = i; }); });
    return forms;
  }

  function pad(n) { return String(n).padStart(2, '0'); }
  function isoDay(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  /* Deliberately NOT UTC — the whole formatting layer below (fmtDate/fmtTime) slices this
     string directly with no timezone math, so it must already be local wall-clock text.
     The database column is a naive `timestamp` for the same reason: see the
     timestamps_as_naive_local migration. */
  function nowIso() { var d = new Date(); return isoDay(d) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }

  function uuid() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    /* fallback for a non-secure context (plain http, not localhost) where randomUUID is absent */
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }

  /* Re-apply the `system` flag from defaultForms() onto whatever the database returns.
     The flag marks fields whose fieldId a dashboard formula reads directly, so it is owned by
     the code, not by stored data — a registry row saved before the flag existed must still come
     back locked, or the builder would happily let someone disable a field every KPI depends on.
     Labels, order, groups and active stay untouched. */
  function applySystemFlags(forms) {
    var defaults = defaultForms();
    Object.keys(defaults).forEach(function (m) {
      var locked = {};
      defaults[m].forEach(function (d) { if (d.system) locked[d.fieldId] = true; });
      (forms[m] || []).forEach(function (fl) {
        var want = !!locked[fl.fieldId];
        fl.system = want;
        if (want) fl.active = true;
      });
    });
    return forms;
  }

  /* ---------- row <-> JS object shape ---------- */
  function fieldFromRow(r) {
    return {
      fieldId: r.field_id, label: r.label, type: r.type,
      required: !!r.required, active: r.active !== false, order: r.order,
      options: r.options || [], placeholder: r.placeholder || '',
      helper: r.helper || '', group: r.group || 'ข้อมูลทั่วไป',
      unit: r.unit || '', allowOff: !!r.allow_off, allowCustom: !!r.allow_custom, system: !!r.system
    };
  }
  function fieldToRow(module, fl, i) {
    return {
      module: module, field_id: fl.fieldId, label: fl.label, type: fl.type,
      required: !!fl.required, active: fl.active !== false, order: i,
      options: fl.options || [], placeholder: fl.placeholder || '',
      helper: fl.helper || '', group: fl.group || 'ข้อมูลทั่วไป',
      unit: fl.unit || '', allow_off: !!fl.allowOff, allow_custom: !!fl.allowCustom, system: !!fl.system
    };
  }
  function recordFromRow(r) {
    return {
      id: r.id, module: r.module, formId: r.form_id, formVersion: r.form_version,
      reportDate: r.report_date, submittedAt: r.submitted_at, updatedAt: r.updated_at,
      submittedBy: r.submitted_by, inspector: r.inspector, isTest: !!r.is_test,
      data: r.data || {}
    };
  }
  function recordToRow(rec) {
    return {
      id: rec.id, module: rec.module, form_id: rec.formId, form_version: rec.formVersion,
      report_date: rec.reportDate, submitted_at: rec.submittedAt, updated_at: rec.updatedAt,
      submitted_by: rec.submittedBy, inspector: rec.inspector, is_test: !!rec.isTest,
      data: rec.data || {}
    };
  }
  function portalFromRow(r) {
    return { portalName: r.portal_name, welcomeText: r.welcome_text, slug: r.slug, enabled: !!r.enabled, qrVersion: r.qr_version, hiddenModules: r.hidden_modules || [], openingBalances: r.opening_balances || {}, msFormsForwarding: r.ms_forms_forwarding || {}, accDoors: r.acc_doors || {} };
  }
  function portalToRow(p) {
    return { id: true, portal_name: p.portalName, welcome_text: p.welcomeText, slug: p.slug, enabled: !!p.enabled, qr_version: p.qrVersion, hidden_modules: p.hiddenModules || [], opening_balances: p.openingBalances || {}, ms_forms_forwarding: p.msFormsForwarding || {}, acc_doors: p.accDoors || {} };
  }

  /* ---------- in-memory state — every read method below is synchronous over this ---------- */
  var state = {
    forms: emptyForms(),
    formVersion: 1,
    records: [], /* only the calendar months ensureRange()/ensureAll() have actually pulled in — see below */
    dateIndex: {}, /* dateIndex[module][reportDate] = count — cheap, always full-history, powers monthsIndex() */
    loadedMonths: {}, /* 'YYYY-MM' -> true, once that month's full rows are in state.records */
    allLoaded: false, /* true once ensureAll() has pulled every record at least once this session */
    counts: emptyCounts(), /* from record_count() RPC — see recordCount() */
    rev: 0
  };
  var portalState = null; /* null until the first successful fetch; getPortal() falls back to defaults until then */

  function bump() {
    state.rev++;
    try { window.dispatchEvent(new CustomEvent(EVT, { detail: { rev: state.rev } })); } catch (e) {}
  }
  function bumpPortal() {
    try { window.dispatchEvent(new CustomEvent(PORTAL_EVT, { detail: portalState })); } catch (e) {}
  }

  var errorHandlers = [];
  var insertHandlers = [];
  function notifyInsert(rec) { insertHandlers.forEach(function (fn) { try { fn(rec); } catch (e) {} }); }
  /* A background write (see addRecord/updateRecord/... below) already applied itself to the
     local cache and returned before the network call resolves, so a failure can't be reported
     through a normal return value or thrown exception — the caller has moved on. This is the
     only channel that failure reaches the UI through; both .dc.html files subscribe to it and
     show it as a toast. */
  function notifyError(msg) { errorHandlers.forEach(function (fn) { try { fn(msg); } catch (e) {} }); }

  /* numeric parse — OFF / blank / text are NOT zero, they are "no value" */
  function num(v) {
    if (v === 0) return 0;
    if (v == null || v === '') return null;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    var s = String(v).trim();
    if (/^off$/i.test(s)) return null;
    var n = parseFloat(s.replace(/,/g, ''));
    return isNaN(n) ? null : n;
  }
  function isOff(v) { return /^off$/i.test(String(v == null ? '' : v).trim()); }

  /* ---------- initial load + realtime ---------- */
  function loadFormFields() {
    return sb.from('form_fields').select('*').then(function (res) {
      if (res.error) { notifyError('โหลดแบบฟอร์มไม่สำเร็จ: ' + res.error.message); return; }
      var forms = emptyForms();
      (res.data || []).forEach(function (r) { (forms[r.module] = forms[r.module] || []).push(fieldFromRow(r)); });
      Object.keys(forms).forEach(function (m) { forms[m].sort(function (a, b) { return a.order - b.order; }); });
      applySystemFlags(forms);
      state.forms = forms;
      bump();
    });
  }
  /* Tier 0 — every module's {reportDate: count}, with no `data` jsonb column, across all of
     history. Cheap enough (a few hundred KB/year at this app's real volume) to always load in
     full, and is the only thing monthsIndex()/pickLatestDate() actually need — they never
     require the full row payload just to know which days have data. */
  /* PostgREST hands back at most 1000 rows per request (the project's max-rows setting), so any
     read that can grow past that must page with .range() or it silently stops at row 1000 —
     which hid every record after the 1000th (from 13 Nov 2026) from the calendar and full view. */
  var PAGE = 1000;
  function selectAllRows(cols) {
    var rows = [];
    function next(from) {
      return sb.from('records').select(cols).order('id').range(from, from + PAGE - 1).then(function (res) {
        if (res.error) return { error: res.error, data: null };
        rows = rows.concat(res.data || []);
        return (res.data || []).length < PAGE ? { error: null, data: rows } : next(from + PAGE);
      });
    }
    return next(0);
  }
  function loadDateIndex() {
    return selectAllRows('id, module, report_date').then(function (res) {
      if (res.error) { notifyError('โหลดปฏิทินข้อมูลไม่สำเร็จ: ' + res.error.message); return; }
      var idx = {};
      MODULES.forEach(function (m) { idx[m.id] = {}; });
      (res.data || []).forEach(function (r) {
        var byModule = idx[r.module] || (idx[r.module] = {});
        byModule[r.report_date] = (byModule[r.report_date] || 0) + 1;
      });
      state.dateIndex = idx;
      bump();
    });
  }
  function monthBounds(year, month) {
    return { start: year + '-' + pad(month + 1) + '-01', end: isoDay(new Date(year, month + 1, 0)) };
  }
  function monthKeysBetween(from, to) {
    var out = [];
    var d = new Date(from + 'T00:00:00'), end = new Date(to + 'T00:00:00');
    while (d <= end) {
      out.push(d.getFullYear() + '-' + pad(d.getMonth() + 1));
      d = new Date(d.getFullYear(), d.getMonth() + 1, 1);
    }
    return out;
  }
  /* Keyed by month, holding the promise of a fetch that hasn't come back yet. loadedMonths only
     becomes true once a response lands, so without this every render between the first call and
     that response re-issues the same query — measured at 123 identical /records requests in one
     admin session, several of them queued behind each other for 20s. */
  var monthsInFlight = {};
  function fetchMonth(key, force) {
    /* force is for the realtime refresh: reusing a request that was already in flight when the
       change arrived could return rows fetched just before it landed */
    if (!force && monthsInFlight[key]) return monthsInFlight[key];
    var parts = key.split('-');
    var b = monthBounds(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1);
    var p = sb.from('records').select('*').gte('report_date', b.start).lte('report_date', b.end).then(function (res) {
      if (res.error) { notifyError('โหลดข้อมูลไม่สำเร็จ: ' + res.error.message); return; }
      var byId = {};
      state.records.forEach(function (r) { byId[r.id] = r; });
      (res.data || []).map(recordFromRow).forEach(function (r) { byId[r.id] = r; });
      state.records = Object.keys(byId).map(function (id) { return byId[id]; });
      state.loadedMonths[key] = true;
    });
    monthsInFlight[key] = p;
    /* cleared either way: a failed fetch must be retryable, not permanently "in flight" */
    p.then(function () { delete monthsInFlight[key]; }, function () { delete monthsInFlight[key]; });
    return p;
  }
  /* Tier 1 — pulls in full row detail (the `data` jsonb) for only the calendar months a date
     or date range touches, and only the months not already cached this session. A no-op
     (resolves immediately, no network call) once everything asked for is already loaded, so
     it's safe for scopeRecords()/monthRecords()/pdfRecords() to call this on every render. */
  function ensureRange(from, to) {
    if (state.allLoaded) return Promise.resolve();
    var keys = monthKeysBetween(from, to || from).filter(function (k) { return !state.loadedMonths[k]; });
    if (!keys.length) return Promise.resolve();
    /* wrapped rather than passed straight to map: map hands the callback (element, index, array),
       so fetchMonth's second parameter (force) would receive the index — making every month
       after the first bypass the in-flight guard and re-issue a request it already had running */
    return Promise.all(keys.map(function (k) { return fetchMonth(k); })).then(bump);
  }
  /* Tier 2 — the Records page's "ทั้งหมด" browser and the PDF "ข้อมูลทั้งหมด" period both want
     genuine full history with no date bound. Real volume here is small (a few MB/year), so a
     single deliberate full fetch is fine — it just must not be the thing that runs on every
     page load and every realtime tick, which is what made this expensive before. */
  var allInFlight = null;
  function ensureAll() {
    if (state.allLoaded) return Promise.resolve();
    if (allInFlight) return allInFlight; /* same in-flight guard as fetchMonth, same reason */
    allInFlight = selectAllRows('*').then(function (res) {
      if (res.error) { notifyError('โหลดข้อมูลไม่สำเร็จ: ' + res.error.message); return; }
      state.records = (res.data || []).map(recordFromRow);
      state.allLoaded = true;
      bump();
    });
    allInFlight.then(function () { allInFlight = null; }, function () { allInFlight = null; });
    return allInFlight;
  }
  /* Re-pulls only what's actually cached right now — the Tier-0 index (cheap), every month
     Tier-1 already loaded, and the Tier-2 full set if that was ever loaded — instead of the
     whole table, so realtime sync cost scales with what's on screen, not with total history. */
  function refreshLoaded() {
    var work = [loadDateIndex()];
    Object.keys(state.loadedMonths).forEach(function (k) { work.push(fetchMonth(k, true)); });
    if (state.allLoaded) { state.allLoaded = false; work.push(ensureAll()); }
    return Promise.all(work).then(bump);
  }
  function loadCounts() {
    return Promise.all(MODULES.map(function (m) {
      return sb.rpc('record_count', { p_module: m.id }).then(function (res) {
        state.counts[m.id] = res.error ? 0 : Number(res.data || 0);
      });
    })).then(bump);
  }
  function loadPortal() {
    return sb.from('portal_settings').select('*').eq('id', true).maybeSingle().then(function (res) {
      if (res.error) { notifyError('โหลดการตั้งค่า Portal ไม่สำเร็จ: ' + res.error.message); return; }
      portalState = res.data ? portalFromRow(res.data) : null;
      bumpPortal();
    });
  }
  /* Admin-renamed module titles — overwrites MODULES[i].name in place (see
     DEFAULT_MODULE_NAMES above) so every screen that reads a module's name, whether via
     module(id) or by iterating MODULES directly, picks up the rename with no other change. */
  function loadModuleLabels() {
    return sb.from('module_labels').select('*').then(function (res) {
      if (res.error) { notifyError('โหลดชื่อฟอร์มไม่สำเร็จ: ' + res.error.message); return; }
      MODULES.forEach(function (m) { m.name = DEFAULT_MODULE_NAMES[m.id]; });
      (res.data || []).forEach(function (r) {
        var m = null;
        for (var i = 0; i < MODULES.length; i++) if (MODULES[i].id === r.module) { m = MODULES[i]; break; }
        if (m) m.name = r.label;
      });
      bump();
    });
  }

  /* Same in-flight guard as fetchMonth/ensureAll: the session arriving can be observed twice at
     startup (getSession() resolving and onAuthStateChange's initial event), and both mean the
     same single bootstrap, not two. */
  var bootstrapInFlight = null;
  function loadBootstrap() {
    if (bootstrapInFlight) return bootstrapInFlight;
    bootstrapInFlight = Promise.all([loadFormFields(), loadDateIndex(), loadCounts(), loadPortal(), loadModuleLabels()]);
    bootstrapInFlight.then(function () { bootstrapInFlight = null; }, function () { bootstrapInFlight = null; });
    return bootstrapInFlight;
  }
  /* These five must not run until Supabase has finished restoring the session from localStorage.
     records/form_fields are RLS-protected and an unauthenticated read of them returns an EMPTY
     SET WITH NO ERROR — indistinguishable from a brand-new install. Firing them at script-eval
     time (which is what this used to do) raced the session restore, and losing that race left
     the console booted against no data: pickLatestDate() found no dates so the dashboard opened
     with no day selected, the header then offering a day-vs-yesterday comparison over what was
     actually whole-month data, and nothing re-ran the loads once the session did arrive — the
     numbers only reappeared incidentally, whenever some later render happened to refetch.
     Waiting for the session (and reloading whenever the signed-in user actually changes) is what
     makes the first paint reflect the real data. A failed getSession() still falls through to
     loading, so a genuinely signed-out visitor is no worse off than before. */
  var lastUserId = null;
  function currentUserId(session) { return (session && session.user && session.user.id) || null; }
  var ready = sb.auth.getSession().then(
    function (res) { var s = res.data && res.data.session; setSession(s); lastUserId = currentUserId(s); },
    function () { setSession(null); }
  ).then(loadBootstrap);

  /* Supabase meters egress per org (Nov 2026: ptw-room-track's reloads got the whole org
     suspended). A record change is therefore applied from the realtime payload itself — no
     refetch — and a hidden tab applies nothing, only re-syncing once when it is shown again. */
  /* Failed submissions are logged to submit_failures (supabase/submit_failures.sql) so a "I sent it
     but it's missing" report can be checked. A failure from a dead connection can't be logged then,
     so it waits in localStorage and is written on the next load once the network is back. */
  var FAIL_KEY = 'soc_submit_failures';
  function pendingFailures() { try { return JSON.parse(localStorage.getItem(FAIL_KEY) || '[]'); } catch (e) { return []; } }
  function flushSubmitFailures() {
    var list = pendingFailures();
    if (!list.length) return;
    sb.from('submit_failures').insert(list).then(function (res) {
      if (!res.error) try { localStorage.removeItem(FAIL_KEY); } catch (e) {}
    });
  }
  function logSubmitFailure(rec, message) {
    var row = { failed_at: new Date().toISOString(), module: rec.module, report_date: rec.reportDate || null,
      submitted_by: rec.submittedBy || null, error: String(message || '').slice(0, 500), payload: rec.data || null,
      user_agent: (typeof navigator !== 'undefined' && navigator.userAgent || '').slice(0, 300) };
    var list = pendingFailures().concat([row]).slice(-50);
    try { localStorage.setItem(FAIL_KEY, JSON.stringify(list)); } catch (e) {}
    flushSubmitFailures();
  }
  try { flushSubmitFailures(); if (typeof window !== 'undefined') window.addEventListener('online', flushSubmitFailures); } catch (e) {}
  /* Submissions that failed to save wait in localStorage and are re-sent on load, when the browser
     comes back online, and every minute while any are waiting (visible tab only). The upsert
     ignores an id that already exists, so a send that actually landed but lost its reply is never
     duplicated. After 30 failed tries a row stays only in submit_failures for an admin to look at. */
  var QUEUE_KEY = 'soc_pending_records', queueTimer = null, flushing = false;
  function pendingRecords() { try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); } catch (e) { return []; } }
  function savePending(list) { try { list.length ? localStorage.setItem(QUEUE_KEY, JSON.stringify(list)) : localStorage.removeItem(QUEUE_KEY); } catch (e) {} }
  function queueRecord(rec) {
    var list = pendingRecords().filter(function (q) { return q.row.id !== rec.id; });
    list.push({ row: recordToRow(rec), tries: 0 });
    savePending(list);
    if (!queueTimer) queueTimer = setInterval(flushPendingRecords, 60000);
  }
  function flushPendingRecords() {
    var list = pendingRecords();
    if (!list.length) { if (queueTimer) { clearInterval(queueTimer); queueTimer = null; } return Promise.resolve(); }
    if (flushing || (typeof document !== 'undefined' && document.hidden)) return Promise.resolve();
    flushing = true;
    return Promise.all(list.map(function (q) {
      return sb.from('records').upsert(q.row, { onConflict: 'id', ignoreDuplicates: true }).then(function (res) {
        if (!res.error) {
          var rec = recordFromRow(q.row);
          try { window.dispatchEvent(new CustomEvent('soc-record-flushed', { detail: rec })); } catch (e) {}
          return null;
        }
        q.tries += 1;
        return q.tries >= 30 ? null : q;
      }, function () { q.tries += 1; return q; });
    })).then(function (left) {
      flushing = false;
      left = left.filter(Boolean);
      savePending(left);
      if (!left.length && queueTimer) { clearInterval(queueTimer); queueTimer = null; }
    });
  }
  try {
    flushPendingRecords();
    if (pendingRecords().length) queueTimer = setInterval(flushPendingRecords, 60000);
    if (typeof window !== 'undefined') window.addEventListener('online', flushPendingRecords);
  } catch (e) {}
  var staleWhileHidden = false, lastResync = 0, deletedHere = {};
  function monthOf(day) { return String(day || '').slice(0, 7); }
  function indexAdd(module, day, n) {
    if (!state.dateIndex || !module || !day) return;
    var m = state.dateIndex[module] || (state.dateIndex[module] = {});
    m[day] = (m[day] || 0) + n;
    if (m[day] <= 0) delete m[day];
    state.counts[module] = Math.max(0, (state.counts[module] || 0) + n);
  }
  function applyRecordChange(payload) {
    if (typeof document !== 'undefined' && document.hidden) { staleWhileHidden = true; return; }
    var type = payload && payload.eventType;
    var oldId = payload && payload.old && payload.old.id;
    var prev = null;
    state.records.forEach(function (r) { if (r.id === ((payload.new && payload.new.id) || oldId)) prev = r; });
    if (type === 'DELETE') {
      if (!prev) { if (deletedHere[oldId]) { delete deletedHere[oldId]; return; } /* this tab deleted it */
        loadDateIndex(); loadCounts(); return; } /* not cached here: rare, re-read the cheap index */
      state.records = state.records.filter(function (r) { return r !== prev; });
      indexAdd(prev.module, prev.reportDate, -1);
    } else if (payload.new) {
      var rec = recordFromRow(payload.new);
      if (prev) indexAdd(prev.module, prev.reportDate, -1);
      else if (type === 'UPDATE') { loadDateIndex(); loadCounts(); } /* old date unknown: re-read the index */
      indexAdd(rec.module, rec.reportDate, 1);
      var keep = state.allLoaded || state.loadedMonths[monthOf(rec.reportDate)];
      state.records = state.records.filter(function (r) { return r.id !== rec.id; });
      if (keep) state.records.push(rec);
    }
    bump();
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', function () {
    if (document.hidden || !staleWhileHidden || Date.now() - lastResync < 60000) return;
    staleWhileHidden = false; lastResync = Date.now();
    refreshLoaded(); loadCounts();
  });

  /* Refetches only what's actually cached (see refreshLoaded above), rather than the whole
     table — a change anywhere shouldn't cost every open Admin tab a full-table download,
     only a re-pull of whatever month(s) that tab is actually looking at. */
  try {
    sb.channel('soc-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'records' }, function (payload) {
        applyRecordChange(payload);
        if (payload && payload.eventType === 'INSERT' && payload.new) notifyInsert(recordFromRow(payload.new));
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'form_fields' }, function () { loadFormFields(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'portal_settings' }, function () { loadPortal(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'module_labels' }, function () { loadModuleLabels(); })
      .subscribe();
  } catch (e) { /* realtime is a live-sync nicety, not a hard requirement — degrade to no cross-tab push */ }

  /* ---------- auth (Admin Console only — the entry portal never calls this) ---------- */
  var authState = { session: null, initialized: false };
  /* role is deny-by-default: `loaded: false` until the profiles-table lookup below actually
     resolves, so a UI that only shows admin controls when role()==='admin' never flashes them
     for a viewer (or for an admin) before we actually know — see role() further down. */
  var profileState = { role: null, loaded: false };
  function bumpProfile() { try { window.dispatchEvent(new CustomEvent(PROFILE_EVT)); } catch (e) {} }
  /* Every login re-derives role from the profiles table — it is never trusted from anything
     the client itself set (unlike theme, which is a pure self-preference in user_metadata).
     A missing row (first login right after email-confirmation, since profiles only gets a row
     via self-signup's own insert or this fallback) is healed here as a `viewer` insert — RLS
     only allows a user to insert their own row as `viewer`, so this can't be used to self-grant
     admin. */
  function loadProfile() {
    var user = authState.session && authState.session.user;
    if (!user) { profileState = { role: null, loaded: true }; bumpProfile(); return Promise.resolve(); }
    return sb.from('profiles').select('role').eq('user_id', user.id).maybeSingle().then(function (res) {
      if (res.error) { profileState = { role: null, loaded: true }; bumpProfile(); return; }
      if (!res.data) {
        return sb.from('profiles').insert({ user_id: user.id, email: user.email, role: 'viewer' }).then(function () {
          profileState = { role: 'viewer', loaded: true };
          bumpProfile();
        });
      }
      profileState = { role: res.data.role, loaded: true };
      bumpProfile();
    });
  }
  function setSession(session) {
    authState.session = session || null;
    authState.initialized = true;
    try { window.dispatchEvent(new CustomEvent(AUTH_EVT)); } catch (e) {}
    profileState = { role: null, loaded: false };
    loadProfile();
  }
  /* getSession() is awaited by `ready` above, so it is not called a second time here. Signing in
     or out changes which rows RLS will hand back, so the bootstrap set is re-pulled whenever the
     identity actually changes — a plain token refresh keeps the same user and needs no refetch. */
  sb.auth.onAuthStateChange(function (_event, session) {
    var next = currentUserId(session);
    var changed = next !== lastUserId;
    lastUserId = next;
    setSession(session);
    if (changed) loadBootstrap();
  });

  var Core = {
    MODULES: MODULES, TYPES: TYPES, OPERATORS: OPERATORS, COLORS: PALETTE,

    module: function (id) { for (var i = 0; i < MODULES.length; i++) if (MODULES[i].id === id) return MODULES[i]; return null; },
    defaultModuleName: function (id) { return DEFAULT_MODULE_NAMES[id] || id; },

    /* ---------- module groups ----------
       A group is a folder, never a data owner: it has no fields and no records of its own.
       topLevelModules() is what every "list the modules" surface should iterate — the Admin
       nav, the Entry Portal tiles, the Form Builder tabs — so a grouped module only ever
       appears after the user has opened its group. Surfaces that are flat lists of *data*
       rather than navigation (the Records filter, the PDF module picker) keep iterating the
       full MODULES array, because there filtering by a specific form is the whole point. */
    GROUPS: GROUPS,
    group: function (id) { for (var i = 0; i < GROUPS.length; i++) if (GROUPS[i].id === id) return GROUPS[i]; return null; },
    groupModules: function (groupId) { return MODULES.filter(function (m) { return m.group === groupId; }); },
    topLevelModules: function () { return MODULES.filter(function (m) { return !m.group; }); },
    /* Renames a module's display title. Applies to the shared MODULES entry immediately (every
       nav label, page title and dashboard heading reads m.name straight off that array) and
       persists in the background — an empty/unchanged name just deletes the override row so the
       module falls back to its default name. */
    setModuleName: function (id, name) {
      var m = this.module(id);
      if (!m) return;
      var trimmed = String(name == null ? '' : name).trim();
      var next = trimmed || DEFAULT_MODULE_NAMES[id];
      var prev = m.name;
      if (next === prev) return;
      m.name = next;
      bump();
      var req = (trimmed && trimmed !== DEFAULT_MODULE_NAMES[id])
        ? sb.from('module_labels').upsert({ module: id, label: trimmed, updated_at: nowIso() })
        : sb.from('module_labels').delete().eq('module', id);
      req.then(function (res) {
        if (res.error) { m.name = prev; bump(); notifyError('บันทึกชื่อฟอร์มไม่สำเร็จ: ' + res.error.message); }
      });
    },

    /* ---------- form registry ---------- */
    fields: function (m) { return (state.forms[m] || []).slice().sort(function (a, b) { return a.order - b.order; }); },
    activeFields: function (m) { return this.fields(m).filter(function (x) { return x.active !== false; }); },
    field: function (m, id) { var l = this.fields(m); for (var i = 0; i < l.length; i++) if (l[i].fieldId === id) return l[i]; return null; },
    numericFields: function (m) { return this.fields(m).filter(function (x) { return x.type === 'number'; }); },
    groups: function (m) {
      var out = [], idx = {};
      this.activeFields(m).forEach(function (fl) {
        var g = fl.group || 'ข้อมูล';
        if (idx[g] == null) { idx[g] = out.length; out.push({ title: g, fields: [] }); }
        out[idx[g]].fields.push(fl);
      });
      return out;
    },
    /* Replaces the whole field list for one module. Applies to the local cache immediately (so
       Form Builder shows the saved state right away) and persists through set_form_fields(),
       which does the delete and the insert in one transaction. It used to issue them as two
       separate requests from here: an insert that never landed left the module with no fields at
       all in the database — every guard would then open that form and find zero questions. */
    setFields: function (m, list) {
      var next = list.map(function (x, i) { return Object.assign({}, x, { order: i }); });
      applySystemFlags((function () { var o = {}; o[m] = next; return o; })());
      var prev = state.forms[m];
      state.forms[m] = next;
      state.formVersion = (state.formVersion || 1) + 1;
      bump();
      var rows = next.map(function (fl, i) { return fieldToRow(m, fl, i); });
      sb.rpc('set_form_fields', { p_module: m, p_rows: rows })
        .then(function (res) {
          if (res.error) { state.forms[m] = prev; bump(); notifyError('บันทึกแบบฟอร์มไม่สำเร็จ: ' + res.error.message); }
        });
    },
    newFieldId: function (m) { return m + '_custom_' + Math.random().toString(36).slice(2, 7); },

    /* ---------- records ---------- */
    allRecords: function () {
      return state.records.slice().sort(function (a, b) {
        if (a.reportDate === b.reportDate) return a.submittedAt < b.submittedAt ? 1 : -1;
        return a.reportDate < b.reportDate ? 1 : -1;
      });
    },
    /* q: {module, date, year, month, from, to} — every dashboard filters through here */
    query: function (q) {
      q = q || {};
      return this.allRecords().filter(function (r) {
        if (q.module && r.module !== q.module) return false;
        if (q.date && r.reportDate !== q.date) return false;
        if (!q.date && q.year != null && q.month != null) {
          var pre = q.year + '-' + pad(q.month + 1);
          if (String(r.reportDate).slice(0, 7) !== pre) return false;
        }
        if (q.from && r.reportDate < q.from) return false;
        if (q.to && r.reportDate > q.to) return false;
        return true;
      });
    },
    /* Makes sure the given date (or date range)'s full rows are in state.records before a
       caller relies on query()/allRecords() for them — a no-op once already cached. Every
       dashboard/PDF read goes through this first; see scopeRecords()/monthRecords()/
       prevMonthRecs()/pdfRecords() in the Admin Console. */
    ensureRange: function (from, to) { return ensureRange(from, to); },
    /* Full, unbounded history — only for the Records page's "ทั้งหมด" browser and the PDF
       "ข้อมูลทั้งหมด" period, which genuinely need it; everything else stays date-scoped. */
    ensureAll: function () { return ensureAll(); },
    /* Synchronous count independent of allRecords()/query() — those read `state.records`, which
       Row Level Security leaves empty for an unauthenticated guest (only INSERT is public on
       `records`). The entry portal's module tiles ("บันทึกแล้ว N รายการ") read this instead,
       backed by the record_count() RPC, which returns only a number, never row contents. */
    recordCount: function (module) { return state.counts[module] || 0; },
    /* One day's traffic + golf answers already merged into the shape the other department's
       combined Microsoft Form expects, plus how many records of each module that day has.
       Same reason recordCount() exists: a guest can't SELECT `records`, so the entry portal
       can't assemble this itself — the RPC is SECURITY DEFINER and returns aggregates only. */
    msFormsTrafficGolf: function (date) {
      return sb.rpc('ms_forms_traffic_golf', { p_date: date }).then(function (res) {
        if (res.error) throw new Error(res.error.message);
        return res.data;
      });
    },
    /* ---------- Microsoft Forms outbox ----------
       Outgoing submissions are parked in ms_forms_outbox, one row per (target form, day), and
       every write goes through a SECURITY DEFINER function — a guest browser never gets to put a
       payload of its own into the queue, and "sent once" is a unique row plus a claim rather than
       a count that happens to be right. enqueue() re-assembles the traffic+golf pair each time it
       is called and answers with what to do next: 'waiting' (the day's other form hasn't been
       filled in yet), 'in_progress' (another device is mid-send), 'already_sent', or 'send' with
       the payload to post. */
    msFormsEnqueueTrafficGolf: function (date) {
      return sb.rpc('ms_forms_enqueue_traffic_golf', { p_date: date }).then(function (res) {
        if (res.error) throw new Error(res.error.message);
        return res.data;
      });
    },
    /* Recording what a forward did is deliberately NOT done from here any more. The browser that
       starts a send is gone long before it finishes often enough (a guard submits, sees the done
       screen and closes the tab, while the headless fill still has 20-60s to run) that anything
       written from this side goes missing exactly when it matters. api/forward-msforms.js stakes
       the outbox row before it starts and marks it when it ends, so the record survives the tab
       closing, the phone locking, and the function itself being killed. */
    /* admin-only (RLS allows select to authenticated): newest row per target form */
    msFormsOutbox: function () {
      return sb.from('ms_forms_outbox').select('*').order('report_date', { ascending: false }).limit(200)
        .then(function (res) { return res.error ? [] : (res.data || []); });
    },
    /* append-only audit trail behind ms_forms_outbox's single "latest status" row per
       (module, date) — a module submitted several times the same day (e.g. five fire
       extinguisher tanks) shares one outbox row, so a failed attempt can otherwise be silently
       overwritten by a later success. This is what lets the Settings page say so anyway. */
    msFormsSendLog: function () {
      return sb.from('ms_forms_send_log').select('*').order('created_at', { ascending: false }).limit(500)
        .then(function (res) { return res.error ? [] : (res.data || []); });
    },
    /* submissions still waiting to be delivered (ms_forms_jobs), oldest first. The website records every
       submission there before it tries to send it, and a scheduled worker keeps retrying until it is
       sent — so this is "what has not reached the other department yet". Admin-only via RLS. */
    /* KPI page (kpi-core.js): the hand-entered numerator/denominator per indicator and month. Read by any signed-in
       user, written by admins only (row level security in kpi_entries). */
    kpiEntries: function (year) {
      return sb.from('kpi_entries').select('year,kpi_no,month,numerator,denominator').eq('year', year)
        .then(function (res) { return res.error ? { error: res.error.message, rows: [] } : { error: '', rows: res.data || [] }; });
    },
    /* both values empty = clear that month; otherwise upsert */
    kpiSave: function (year, kpiNo, month, numerator, denominator) {
      var key = { year: year, kpi_no: kpiNo, month: month };
      if (numerator == null && denominator == null) {
        return sb.from('kpi_entries').delete().match(key).then(function (res) { return res.error ? res.error.message : ''; });
      }
      return sb.from('kpi_entries').upsert(Object.assign({ numerator: numerator, denominator: denominator, updated_at: new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 19) }, key), { onConflict: 'year,kpi_no,month' })
        .then(function (res) { return res.error ? res.error.message : ''; });
    },
    /* Guard Contractor KPI (soc-guard-kpi.js / guard_kpi_entries): lazy-loaded per year */
    guardKpiLoad: function (year) {
      return sb.from('guard_kpi_entries').select('year,item_no,month,input_val,note,updated_by,updated_at').eq('year', year)
        .then(function (res) {
          if (res.error) {
            var msg = (res.error.message || res.error.code || '') + '';
            var missing = /PGRST205|42P01|does not exist|Could not find the table/i.test(msg);
            return { error: missing ? '' : msg, missingTable: missing, rows: [] };
          }
          return { error: '', missingTable: false, rows: res.data || [] };
        });
    },
    guardKpiSaveBatch: function (rows) {
      if (!rows || !rows.length) return Promise.resolve('');
      var user = authState.session && authState.session.user;
      var actor = (user && user.email) || '';
      var stamp = nowIso();
      var payload = rows.map(function (r) {
        return {
          year: Number(r.year), item_no: Number(r.item_no), month: Number(r.month),
          input_val: Number(r.input_val) || 0, note: String(r.note || '').slice(0, 200),
          updated_by: actor, updated_at: stamp
        };
      });
      return sb.from('guard_kpi_entries').upsert(payload, { onConflict: 'year,item_no,month' })
        .then(function (res) { return res.error ? res.error.message : ''; });
    },
    guardKpiClearCell: function (year, itemNo, month) {
      return sb.from('guard_kpi_entries').delete().match({ year: Number(year), item_no: Number(itemNo), month: Number(month) })
        .then(function (res) { return res.error ? res.error.message : ''; });
    },
    /* Guard Contractor Daily Shortages & CN Deductions (guard_cn_daily + guard_cn_monthly) */
    guardCnLoad: function (year, month) {
      return Promise.all([
        sb.from('guard_cn_daily').select('year,month,day_date,day_golf,day_guard,night_golf,night_guard,note,updated_by,updated_at')
          .eq('year', Number(year)).eq('month', Number(month)).order('day_date'),
        sb.from('guard_cn_monthly').select('year,month,phone_cnt,uniform_cnt,sleep_cnt,complaint_cnt,notes,updated_by,updated_at')
          .eq('year', Number(year)).eq('month', Number(month)).maybeSingle()
      ]).then(function (r) {
        var errObj = r[0].error || r[1].error;
        if (errObj) {
          var msg = (errObj.message || errObj.code || '') + '';
          var missing = /PGRST205|42P01|does not exist|Could not find the table/i.test(msg);
          return { error: missing ? '' : msg, missingTable: missing, daily: [], monthly: null };
        }
        return { error: '', missingTable: false, daily: r[0].data || [], monthly: r[1].data || null };
      });
    },
    guardCnSave: function (year, month, dailyRows, monthlyRow, clearDates) {
      var y = Number(year), m = Number(month);
      var user = authState.session && authState.session.user;
      var actor = (user && user.email) || '';
      var stamp = nowIso();
      var ops = [];
      if (clearDates && clearDates.length) {
        ops.push(sb.from('guard_cn_daily').delete().eq('year', y).eq('month', m).in('day_date', clearDates));
      }
      if (dailyRows && dailyRows.length) {
        var dPayload = dailyRows.map(function (r) {
          return {
            year: y, month: m, day_date: r.day_date,
            day_golf: Math.max(0, Number(r.day_golf) || 0),
            day_guard: Math.max(0, Number(r.day_guard) || 0),
            night_golf: Math.max(0, Number(r.night_golf) || 0),
            night_guard: Math.max(0, Number(r.night_guard) || 0),
            note: String(r.note || '').slice(0, 300),
            updated_by: actor, updated_at: stamp
          };
        });
        ops.push(sb.from('guard_cn_daily').upsert(dPayload, { onConflict: 'year,month,day_date' }));
      }
      if (monthlyRow) {
        ops.push(sb.from('guard_cn_monthly').upsert({
          year: y, month: m,
          phone_cnt: Math.max(0, Number(monthlyRow.phone_cnt) || 0),
          uniform_cnt: Math.max(0, Number(monthlyRow.uniform_cnt) || 0),
          sleep_cnt: Math.max(0, Number(monthlyRow.sleep_cnt) || 0),
          complaint_cnt: Math.max(0, Number(monthlyRow.complaint_cnt) || 0),
          notes: String(monthlyRow.notes || '').slice(0, 4000),
          updated_by: actor, updated_at: stamp
        }, { onConflict: 'year,month' }));
      }
      return Promise.all(ops).then(function (rs) {
        for (var i = 0; i < rs.length; i++) if (rs[i].error) return rs[i].error.message;
        return '';
      });
    },
    /* form_links (supabase/form_links.sql): shareable external form links, admin-managed */
    formLinks: function () {
      return sb.from('form_links').select('*').order('sort').order('created_at')
        .then(function (res) { return res.error ? { error: res.error.message, rows: [] } : { error: '', rows: res.data || [] }; });
    },
    addFormLink: function (label, url, sort) {
      return sb.from('form_links').insert({ label: label, url: url, sort: sort || 0 })
        .then(function (res) { return res.error ? res.error.message : ''; });
    },
    deleteFormLink: function (id) {
      return sb.from('form_links').delete().eq('id', id)
        .then(function (res) { return res.error ? res.error.message : ''; });
    },
    /* repair_jobs (supabase/repair_tracking.sql): jobs opened by the records trigger from monthly
       inspections, or by hand. Admin-only via RLS. The technicians' site is reached only through
       repairApi below (api/repair-ticket.js), which acts with the admin's own session. */
    /* last-24h API call count vs the alert limit (supabase/usage_alert.sql); null when the
       function isn't installed yet or the caller isn't an admin */
    /* admin: newest failed submissions (see logSubmitFailure) */
    /* entry portal (guest): how many records a module already has for a day, and when the last
       came in — no figures. null when unreachable, so the caller just carries on. */
    entryExisting: function (module, day) {
      return sb.rpc('entry_existing', { p_module: module, p_day: day })
        .then(function (res) { return res.error ? null : res.data; }, function () { return null; });
    },
    /* entry portal (guest): door codes already checked this month for ACC so the picker hides duplicates */
    accCheckedDoors: function (ym) {
      return sb.rpc('acc_checked_doors', { p_month: ym })
        .then(function (res) { return res.error ? [] : (Array.isArray(res.data) ? res.data : []); }, function () { return []; });
    },
    /* dateIndex for one module: { 'YYYY-MM-DD': count } — what the missing-data alert reads */
    dayCounts: function (module) { return state.dateIndex[module] || {}; },
    pendingCount: function () { return pendingRecords().length; },
    submitFailures: function () {
      return sb.from('submit_failures').select('*').order('failed_at', { ascending: false }).limit(200)
        .then(function (res) { return res.error ? [] : (res.data || []); });
    },
    usageStatus: function () {
      return sb.rpc('usage_status').then(function (res) { return res.error ? null : res.data; }, function () { return null; });
    },
    repairJobs: function () {
      return sb.from('repair_jobs').select('*').order('created_at', { ascending: false }).limit(300)
        .then(function (res) { return res.error ? { error: res.error.message, rows: [] } : { error: '', rows: res.data || [] }; });
    },
    /* the "broken" answers per field, readable by the portal so it can offer the camera only then */
    repairRules: function (module) {
      return sb.from('repair_rules').select('field_id,bad_values').eq('module', module)
        .then(function (res) { return res.error ? [] : (res.data || []); });
    },
    /* uploads one already-compressed JPEG into the private repair-photos bucket; resolves to its path or '' */
    uploadRepairPhoto: function (blob) {
      var id = (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, function () { return (Math.random() * 16 | 0).toString(16); }));
      var path = 'inbox/' + new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10) + '/' + id + '.jpg';
      return sb.storage.from('repair-photos').upload(path, blob, { contentType: 'image/jpeg', upsert: false })
        .then(function (res) { return res.error ? '' : path; }, function () { return ''; });
    },
    /* admin view: storage paths to short-lived signed URLs, same order; unknown entries come back as-is */
    repairPhotoUrls: function (paths) {
      var own = paths.filter(function (p) { return /^inbox\//.test(p); });
      if (!own.length) return Promise.resolve(paths);
      return sb.storage.from('repair-photos').createSignedUrls(own, 3600).then(function (res) {
        var map = {}; (res.data || []).forEach(function (d) { if (d.signedUrl) map[d.path] = d.signedUrl; });
        return paths.map(function (p) { return map[p] || p; });
      }, function () { return paths; });
    },
    /* A job an admin opens by hand (photo already in hand, no inspection behind it). Codes use their
       own RM- series so they can never collide with the trigger's RP- sequence. Opening it is the
       approval, so it starts as approved-waiting-to-send. Resolves to { code } or { error }. */
    repairJobCreate: function (job) {
      var stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
      var year = new Date(Date.now() + 7 * 3600000).getUTCFullYear() + 543;
      var prefix = 'RM-' + year + '-';
      var attempt = function (tries) {
        return sb.from('repair_jobs').select('code').like('code', prefix + '%').order('code', { ascending: false }).limit(1)
          .then(function (res) {
            var last = res.data && res.data[0] ? parseInt(res.data[0].code.slice(prefix.length), 10) || 0 : 0;
            return sb.auth.getUser().then(function (u) {
              var code = prefix + String(last + 1).padStart(4, '0');
              return sb.from('repair_jobs').insert({
                code: code, module: 'manual', topic: job.topic, spot_key: 'manual:' + code, place: job.place,
                faults: [{ field_id: 'manual', label: job.title, value: '' }], photos: job.photos || [], record_ids: [],
                detail: job.detail || null, times: { found: stamp, approved: stamp }, loc: job.loc || null, reporter: job.reporter || null,
                approved_by: (u && u.data && u.data.user && u.data.user.email) || ''
              }).select('id').then(function (ins) {
                if (!ins.error) return { code: code, id: ins.data && ins.data[0] && ins.data[0].id };
                if (ins.error.code === '23505' && tries > 0) return attempt(tries - 1);
                return { error: ins.error.message };
              });
            });
          });
      };
      return attempt(2);
    },
    /* api/repair-ticket.js: 'locations' | 'send' (jobId) | 'sync'. Resolves to the JSON reply, { ok:false, error } on failure. */
    repairApi: function (action, extra) {
      return sb.auth.getSession().then(function (r) {
        var token = r && r.data && r.data.session && r.data.session.access_token;
        if (!token) return { ok: false, error: 'ต้องเข้าสู่ระบบใหม่' };
        return fetch('/api/repair-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify(Object.assign({ action: action }, extra || {})) })
          .then(function (res) { return res.json().catch(function () { return { ok: false, error: 'HTTP ' + res.status }; }); });
      }).catch(function (e) { return { ok: false, error: (e && e.message) || 'เชื่อมต่อไม่ได้' }; });
    },
    /* api/drop.js for TEAM room (lists/downloads files for the 3-topic Form <-> Email reconciler) */
    dropTeamApi: function (action, extra) {
      return sb.auth.getSession().then(function (r) {
        var token = r && r.data && r.data.session && r.data.session.access_token;
        if (!token) return { error: 'ต้องเข้าสู่ระบบใหม่' };
        return fetch('/api/drop', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify(Object.assign({ action: action, room: 'TEAM' }, extra || {})) })
          .then(function (res) { return res.json().catch(function () { return { error: 'HTTP ' + res.status }; }); });
      }).catch(function (e) { return { error: (e && e.message) || 'เชื่อมต่อไม่ได้' }; });
    },
    /* stamps one step into times and records who did it; returns '' or the error text */
    repairJobStep: function (job, status, step, extra) {
      return sb.auth.getUser().then(function (u) {
        var stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
        var times = Object.assign({}, job.times || {}); times[step] = stamp;
        var patch = { status: status, times: times, updated_at: new Date().toISOString().slice(0, 19) };
        if (extra) Object.assign(patch, extra);
        if (step === 'approved') patch.approved_by = (u && u.data && u.data.user && u.data.user.email) || '';
        return sb.from('repair_jobs').update(patch).eq('id', job.id).eq('status', job.status)
          .then(function (res) { return res.error ? res.error.message : ''; });
      });
    },
    /* Duty roster (supabase/roster.sql), admin-only. One month at a time: staff, their day codes, targets. */
    /* ตรวจกล้องประจำสัปดาห์ (supabase/cctv_weekly.sql). The camera list is public; the portal reads each
       camera's latest reading through cctv_latest() and files a check per NVR through cctv_check_submit(). */
    cctvCameras: function () {
      return sb.from('cctv_cameras').select('name,nvr,sort,capacity').eq('active', true).order('nvr').order('sort')
        .then(function (res) { return res.error ? { error: res.error.message, rows: [] } : { error: '', rows: res.data || [] }; });
    },
    cctvLatest: function () {
      return sb.rpc('cctv_latest').then(function (res) { return res.error ? { cams: {}, nvr: {} } : (res.data || { cams: {}, nvr: {} }); });
    },
    cctvSubmit: function (date, nvr, checker, items) {
      return sb.rpc('cctv_check_submit', { p_date: date, p_nvr: nvr, p_checker: checker, p_items: items })
        .then(function (res) { return res.error ? res.error.message : ''; });
    },
    /* admin view: every check, newest first — pages with .range() past PostgREST's 1000-row cap
       so older months never silently disappear when looking back or exporting history */
    cctvChecks: function (from, to) {
      var rows = [];
      function next(offset) {
        var q = sb.from('cctv_checks').select('id,check_date,nvr,checker,items,source,submitted_at');
        if (from) q = q.gte('check_date', from);
        if (to) q = q.lte('check_date', to);
        return q.order('check_date', { ascending: false }).order('submitted_at', { ascending: false }).order('id', { ascending: false })
          .range(offset, offset + PAGE - 1)
          .then(function (res) {
            if (res.error) return { error: res.error.message, rows: rows };
            var data = res.data || [];
            rows = rows.concat(data);
            return data.length < PAGE ? { error: '', rows: rows } : next(offset + PAGE);
          });
      }
      return next(0);
    },
    /* admin: file the NVR's own recording log (rows built by SOCCctv.parseLog) */
    cctvImport: function (rows) {
      return sb.from('cctv_checks').insert(rows).then(function (res) { return res.error ? res.error.message : ''; });
    },
    /* admin: move every check in a round (except the excel baseline) from old check_date(s) to a new date */
    cctvMoveDate: function (fromDates, toDate) {
      var list = Array.isArray(fromDates) ? fromDates.filter(Boolean) : (fromDates ? [fromDates] : []);
      if (!list.length || !/^\d{4}-\d{2}-\d{2}$/.test(String(toDate || ''))) return Promise.resolve('วันที่ไม่ถูกต้อง');
      return sb.from('cctv_checks').update({ check_date: toDate }).in('check_date', list).neq('source', 'excel')
        .then(function (res) { return res.error ? res.error.message : ''; });
    },
    cctvSetCapacity: function (name, n) {
      return sb.from('cctv_cameras').update({ capacity: n }).eq('name', name).then(function (res) { return res.error ? res.error.message : ''; });
    },
    rosterLoad: function (year, month) {
      var from = year + '-' + String(month).padStart(2, '0') + '-01';
      var to = year + '-' + String(month).padStart(2, '0') + '-' + String(new Date(year, month, 0).getDate()).padStart(2, '0');
      return Promise.all([
        sb.from('roster_staff').select('*').eq('active', true).order('sort').order('created_at'),
        sb.from('roster_days').select('*').gte('day', from).lte('day', to),
        sb.from('roster_months').select('*').eq('year', year).eq('month', month).maybeSingle()
      ]).then(function (r) {
        var err = (r[0].error || r[1].error || r[2].error || {}).message || '';
        return { error: err, staff: r[0].data || [], days: r[1].data || [], month: r[2].data || null };
      });
    },
    /* d: { code, ot, start_time, end_time, hours, ot_hours, ot_rate }. start/end 'HH:MM' and hours only when
       the day runs off the standard shift; ot_hours only when OT is not the usual 12; ot_rate 1 or 1.5. */
    rosterSetDay: function (staffId, day, d) {
      var num = function (v) { return v == null || v === '' ? null : Number(v); };
      var row = { staff_id: staffId, day: day, code: d.code, ot: !!d.ot, start_time: d.start_time || null, end_time: d.end_time || null,
        hours: num(d.hours), ot_hours: d.ot ? num(d.ot_hours) : null, ot_rate: d.ot && Number(d.ot_rate) === 1.5 ? 1.5 : 1,
        updated_at: new Date().toISOString().slice(0, 19) };
      return sb.from('roster_days').upsert(row, { onConflict: 'staff_id,day' })
        .then(function (res) { return res.error ? res.error.message : ''; });
    },
    rosterClearDay: function (staffId, day) {
      return sb.from('roster_days').delete().match({ staff_id: staffId, day: day })
        .then(function (res) { return res.error ? res.error.message : ''; });
    },
    /* copies one staff member's codes from the previous month onto the same day numbers (OT not carried) */
    rosterCopyPrev: function (staffId, year, month) {
      var py = month === 1 ? year - 1 : year, pm = month === 1 ? 12 : month - 1;
      var days = new Date(year, month, 0).getDate();
      return this.rosterLoad(py, pm).then(function (prev) {
        var rows = prev.days.filter(function (d) { return d.staff_id === staffId && +d.day.slice(8) <= days; }).map(function (d) {
          return { staff_id: staffId, day: year + '-' + String(month).padStart(2, '0') + d.day.slice(7), code: d.code, ot: false };
        });
        if (!rows.length) return 'เดือนก่อนไม่มีข้อมูลเวร';
        return sb.from('roster_days').upsert(rows, { onConflict: 'staff_id,day' }).then(function (res) { return res.error ? res.error.message : ''; });
      });
    },
    /* many staff-days at once (pasted from Excel); rows are full roster_days rows */
    rosterBulk: function (rows) {
      if (!rows.length) return Promise.resolve('');
      return sb.from('roster_days').upsert(rows, { onConflict: 'staff_id,day' }).then(function (res) { return res.error ? res.error.message : ''; });
    },
    rosterSaveStaff: function (staff) {
      var q = staff.id ? sb.from('roster_staff').update(staff).eq('id', staff.id) : sb.from('roster_staff').insert(staff);
      return q.then(function (res) { return res.error ? res.error.message : ''; });
    },
    rosterSaveMonth: function (m) {
      return sb.from('roster_months').upsert(m, { onConflict: 'year,month' }).then(function (res) { return res.error ? res.error.message : ''; });
    },
    /* 3-topic MS Forms <-> Email reconciliation shared across admins (lazy-loaded on page open) */
    requestLoad: function () {
      var isMissing = function (err) {
        var msg = (err && (err.message || err.code || '')) + '';
        return /PGRST205|42P01|does not exist|Could not find the table/i.test(msg);
      };
      var loadCases = function (offset, acc) {
        return sb.from('request_cases')
          .select('case_key,topic,form_id,completed_date,completed_month,completed_iso,completed_ms,status,has_bounce,email_count,form_data,steps,emails,updated_by,updated_at')
          .order('completed_ms', { ascending: false })
          .range(offset, offset + PAGE - 1)
          .then(function (res) {
            if (res.error) return { error: res.error, rows: acc };
            var data = res.data || [];
            var merged = acc.concat(data);
            return data.length < PAGE ? { error: null, rows: merged } : loadCases(offset + PAGE, merged);
          });
      };
      return Promise.all([
        sb.from('request_rounds').select('id,round_month,round_date,note,saved_by,stats,case_keys,created_at').order('round_date', { ascending: true }).order('created_at', { ascending: true }),
        loadCases(0, [])
      ]).then(function (r) {
        var err = r[0].error || r[1].error;
        if (err && isMissing(err)) return { error: '', missingTable: true, rounds: [], cases: [] };
        if (err) return { error: err.message || String(err), missingTable: false, rounds: [], cases: [] };
        return { error: '', missingTable: false, rounds: r[0].data || [], cases: r[1].rows || [] };
      });
    },
    requestSaveRound: function (opts) {
      opts = opts || {};
      var roundDate = String(opts.roundDate || isoDay(new Date())).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(roundDate)) return Promise.resolve({ error: 'วันที่รอบไม่ถูกต้อง' });
      var roundMonth = roundDate.slice(0, 7);
      var user = authState.session && authState.session.user;
      var actor = (user && user.email) || '';
      var stamp = nowIso();
      var caseRows = (opts.cases || []).map(function (c) {
        return {
          case_key: c.case_key,
          topic: c.topic,
          form_id: String(c.form_id),
          completed_date: c.completed_date || null,
          completed_month: c.completed_month || '',
          completed_iso: c.completed_iso || '',
          completed_ms: Number.isFinite(c.completed_ms) ? c.completed_ms : null,
          status: c.status || 'no_email',
          has_bounce: !!c.has_bounce,
          email_count: Number(c.email_count) || 0,
          form_data: c.form_data || {},
          steps: c.steps || [],
          emails: c.emails || [],
          updated_by: actor,
          updated_at: stamp
        };
      });
      var upsertBatch = function (i) {
        if (i >= caseRows.length) return Promise.resolve('');
        return sb.from('request_cases').upsert(caseRows.slice(i, i + 50), { onConflict: 'case_key' })
          .then(function (res) { return res.error ? res.error.message : upsertBatch(i + 50); });
      };
      return upsertBatch(0).then(function (err) {
        if (err) return { error: err };
        return sb.from('request_rounds').insert({
          round_month: roundMonth,
          round_date: roundDate,
          note: String(opts.note || '').slice(0, 200),
          saved_by: actor,
          stats: opts.stats || {},
          case_keys: opts.caseKeys || []
        }).select('*').single().then(function (res) {
          return res.error ? { error: res.error.message } : { error: '', round: res.data };
        });
      });
    },
    requestDeleteRound: function (id) {
      return sb.from('request_rounds').delete().eq('id', id).then(function (res) { return res.error ? res.error.message : ''; });
    },
    msFormsHealth: function () {
      return sb.from('ms_forms_health').select('target_form,checked_at,ok,detail')
        .then(function (res) { return res.error ? [] : (res.data || []); });
    },
    msFormsJobs: function () {
      return sb.from('ms_forms_jobs')
        .select('id,target_form,report_date,status,attempts,next_attempt_at,last_error,created_at')
        .neq('status', 'sent')
        .order('report_date', { ascending: true }).order('created_at', { ascending: true }).limit(500)
        .then(function (res) { return res.error ? [] : (res.data || []); });
    },
    addRecord: function (module, data, meta) {
      meta = meta || {};
      var mod = this.module(module) || {};
      var nameField = mod.nameField;
      var dateField = mod.dateField;
      var insField = mod.inspectorField;
      var rec = {
        id: uuid(), module: module, formId: mod.formId, formVersion: state.formVersion || 1,
        reportDate: data[dateField] || isoDay(new Date()),
        submittedAt: nowIso(), updatedAt: nowIso(),
        submittedBy: data[nameField] || meta.submittedBy || '—',
        inspector: data[insField] || '',
        isTest: false,
        data: Object.assign({}, data)
      };
      state.records.push(rec);
      indexAdd(module, rec.reportDate, 1);
      bump();
      /* stashed on the returned object (not just fired-and-forgotten) so a caller that needs the
         row to actually exist in Postgres before doing anything else — the traffic/golf forward
         path re-queries this table server-side via RPC — has something to wait on. Everyone else
         can keep ignoring it exactly like before. */
      rec._saved = sb.from('records').insert(recordToRow(rec)).then(function (res) {
        if (res.error) {
          /* not dropped: parked on this device and re-sent until it lands (see queueRecord) */
          queueRecord(rec);
          logSubmitFailure(rec, res.error.message);
          notifyError('ส่งข้อมูลไม่สำเร็จ ระบบเก็บไว้ในเครื่องนี้แล้ว และจะส่งให้อัตโนมัติเมื่อเชื่อมต่อได้ (อย่าล้างข้อมูลเบราว์เซอร์)');
        }
        return res;
      });
      return rec;
    },
    /* Editing a record must keep the denormalised header fields (reportDate / submittedBy /
       inspector) in sync with the answers, otherwise a corrected date would still be filed
       under the old day and every date-scoped dashboard, history list and PDF would disagree
       with the record's own answers. id, module and submittedAt are never rewritten. */
    updateRecord: function (id, data) {
      var self = this;
      var prev = null, next = null;
      state.records = state.records.map(function (r) {
        if (r.id !== id) return r;
        prev = r;
        var merged = Object.assign({}, r.data, data);
        var mod = self.module(r.module) || {};
        var dateField = mod.dateField;
        var nameField = mod.nameField;
        var insField = mod.inspectorField;
        next = Object.assign({}, r, {
          data: merged,
          reportDate: merged[dateField] || r.reportDate,
          submittedBy: merged[nameField] || r.submittedBy,
          inspector: merged[insField] != null ? merged[insField] : r.inspector,
          updatedAt: nowIso()
        });
        return next;
      });
      if (!next) return;
      indexAdd(prev.module, prev.reportDate, -1); indexAdd(next.module, next.reportDate, 1);
      bump();
      sb.from('records').update(recordToRow(next)).eq('id', id).then(function (res) {
        if (res.error) {
          indexAdd(next.module, next.reportDate, -1); indexAdd(prev.module, prev.reportDate, 1);
          state.records = state.records.map(function (r) { return r.id === id ? prev : r; });
          bump();
          notifyError('บันทึกการแก้ไขไม่สำเร็จ: ' + res.error.message);
        }
      });
    },
    deleteRecord: function (id) {
      var removed = state.records.filter(function (r) { return r.id === id; })[0];
      if (!removed) return;
      state.records = state.records.filter(function (r) { return r.id !== id; });
      indexAdd(removed.module, removed.reportDate, -1);
      deletedHere[id] = true;
      bump();
      sb.from('records').delete().eq('id', id).then(function (res) {
        if (res.error) {
          state.records.push(removed);
          indexAdd(removed.module, removed.reportDate, 1);
          delete deletedHere[id];
          bump();
          notifyError('ลบรายการไม่สำเร็จ: ' + res.error.message);
        }
      });
    },
    /* Kept for API compatibility with the Settings page. Every record created through this
       backend has isTest = false — the localStorage version's auto-generated demo rows have no
       equivalent here, so in practice this filters nothing. */
    clearTestData: function () {
      var removed = state.records.filter(function (r) { return r.isTest; });
      if (!removed.length) return;
      state.records = state.records.filter(function (r) { return !r.isTest; });
      bump();
      sb.from('records').delete().eq('is_test', true).then(function (res) {
        if (res.error) { notifyError('ลบข้อมูลตัวอย่างไม่สำเร็จ: ' + res.error.message); refreshLoaded(); }
      });
    },
    /* Factory reset: deletes every record and puts the form registry back to the code's own
       defaults. Unlike the old localStorage version this does NOT reseed fake demo rows —
       there is no meaningful "demo data" concept once other people's real submissions live in
       a shared database. */
    resetAll: function () {
      state.records = [];
      state.counts = emptyCounts();
      state.forms = defaultForms();
      state.formVersion = 1;
      bump();
      Promise.all([
        sb.from('records').delete().neq('id', '00000000-0000-0000-0000-000000000000'),
        sb.from('form_fields').delete().neq('module', '')
      ]).then(function (results) {
        var failed = results.filter(function (r) { return r.error; });
        if (failed.length) { notifyError('รีเซ็ตระบบไม่สำเร็จบางส่วน: ' + failed[0].error.message); loadFormFields(); refreshLoaded(); return; }
        var rows = [];
        Object.keys(state.forms).forEach(function (m) {
          state.forms[m].forEach(function (fl, i) { rows.push(fieldToRow(m, fl, i)); });
        });
        return sb.from('form_fields').insert(rows);
      }).then(function (res) {
        if (res && res.error) notifyError('รีเซ็ตระบบไม่สำเร็จบางส่วน: ' + res.error.message);
      });
    },

    /* ---------- aggregation ---------- */
    num: num, isOff: isOff,
    values: function (records, fieldId) {
      var out = [];
      records.forEach(function (r) { var v = num((r.data || {})[fieldId]); if (v != null) out.push(v); });
      return out;
    },
    agg: function (records, fieldId, op) {
      var vals = this.values(records, fieldId);
      switch (op) {
        case 'COUNT': return records.length;
        case 'COUNT_VALUES': return vals.length;
        case 'AVERAGE': return vals.length ? vals.reduce(function (a, b) { return a + b; }, 0) / vals.length : 0;
        case 'MIN': return vals.length ? Math.min.apply(null, vals) : 0;
        case 'MAX': return vals.length ? Math.max.apply(null, vals) : 0;
        case 'LATEST': return vals.length ? vals[0] : 0;
        default: return vals.reduce(function (a, b) { return a + b; }, 0);
      }
    },
    sumFields: function (records, ids) {
      var self = this;
      return ids.reduce(function (a, id) { return a + self.agg(records, id, 'SUM'); }, 0);
    },
    offCount: function (records, ids) {
      var n = 0;
      records.forEach(function (r) { ids.forEach(function (id) { if (isOff((r.data || {})[id])) n++; }); });
      return n;
    },

    /* ---------- date index ---------- */
    /* Reads state.dateIndex (Tier 0 — module/reportDate/count only, no jsonb, always fully
       loaded) rather than full rows, so asking "which of the last 12 months have data" never
       needs the heavy per-month row cache to already be populated. */
    /* `module` may be one id or an array of ids — an array merges their date indexes, which is
       what a group landing page needs so its month sidebar reflects all its members at once. */
    monthsIndex: function (module, count) {
      count = count || 12;
      var ids = Array.isArray(module) ? module : [module];
      var byDate = {};
      ids.forEach(function (id) {
        var src = state.dateIndex[id] || {};
        Object.keys(src).forEach(function (rd) { byDate[rd] = (byDate[rd] || 0) + src[rd]; });
      });
      var now = new Date();
      var out = [];
      for (var i = 0; i < count; i++) {
        var d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        var pre = d.getFullYear() + '-' + pad(d.getMonth() + 1);
        var set = {};
        Object.keys(byDate).forEach(function (rd) { if (rd.slice(0, 7) === pre) set[rd] = byDate[rd]; });
        var dates = Object.keys(set).sort();
        out.push({ year: d.getFullYear(), month: d.getMonth(), prefix: pre, dates: dates, count: dates.length,
          records: dates.reduce(function (a, k) { return a + set[k]; }, 0) });
      }
      return out;
    },
    /* Distinct calendar months that actually have at least one record for the given module(s),
       newest first — unlike monthsIndex() this isn't a fixed-size window counted backward from
       "today" (which can never reach a month older than `count`), it's read straight off
       dateIndex (already full history), so a year-old or multi-year-old month is just as
       reachable as last month. Used by the dashboard's own year/month picker. */
    availableMonths: function (module) {
      var ids = Array.isArray(module) ? module : [module];
      var seen = {};
      ids.forEach(function (id) {
        var src = state.dateIndex[id] || {};
        Object.keys(src).forEach(function (rd) { seen[rd.slice(0, 7)] = true; });
      });
      return Object.keys(seen).sort().reverse().map(function (pre) {
        var parts = pre.split('-');
        return { year: parseInt(parts[0], 10), month: parseInt(parts[1], 10) - 1, prefix: pre };
      });
    },

    /* ---------- formatting ---------- */
    pad: pad, isoDay: isoDay,
    thaiMonths: ['มกราคม','กุมภาพันธ์','มีนาคม','เมษายน','พฤษภาคม','มิถุนายน','กรกฎาคม','สิงหาคม','กันยายน','ตุลาคม','พฤศจิกายน','ธันวาคม'],
    thaiMonthsShort: ['ม.ค.','ก.พ.','มี.ค.','เม.ย.','พ.ค.','มิ.ย.','ก.ค.','ส.ค.','ก.ย.','ต.ค.','พ.ย.','ธ.ค.'],
    fmtDate: function (isoStr) {
      if (!isoStr) return '—';
      var p = String(isoStr).slice(0, 10).split('-');
      return parseInt(p[2], 10) + ' ' + this.thaiMonthsShort[parseInt(p[1], 10) - 1] + ' ' + (parseInt(p[0], 10) + 543);
    },
    fmtDateShort: function (isoStr) {
      var p = String(isoStr).slice(0, 10).split('-');
      return p[2] + '/' + p[1] + '/' + (parseInt(p[0], 10) + 543);
    },
    fmtTime: function (isoStr) { return String(isoStr).slice(11, 16) || '—'; },
    fmtNum: function (n) { return (Math.round(n * 100) / 100).toLocaleString('en-US'); },
    fmtValue: function (v) {
      if (v == null || v === '') return '—';
      if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
      return String(v);
    },

    /* fires once at load-completion time (all four initial fetches settled) and again on every
       realtime change from any other tab, device or admin */
    subscribe: function (fn) {
      window.addEventListener(EVT, fn);
      return function () { window.removeEventListener(EVT, fn); };
    },
    /* surfaces failures from the background half of addRecord/updateRecord/deleteRecord/
       setFields/resetAll/clearTestData — both .dc.html files show this as a toast */
    onError: function (fn) {
      errorHandlers.push(fn);
      return function () { errorHandlers = errorHandlers.filter(function (h) { return h !== fn; }); };
    },
    /* fires once per new row INSERTed into records — cross-tab and cross-device, same realtime
       channel onError rides on. Never fires for the initial fetch (Supabase realtime only
       delivers changes that happen after .subscribe() runs), so no "first load" guard needed. */
    onInsert: function (fn) {
      insertHandlers.push(fn);
      return function () { insertHandlers = insertHandlers.filter(function (h) { return h !== fn; }); };
    },
    ready: ready,

    /* ---------- QR User Entry Portal settings (separate table — never mixed with records) ---------- */
    portalDefaults: function () {
      return { portalName: 'ระบบบันทึกข้อมูลประจำวัน', welcomeText: 'กรุณาเลือกแบบฟอร์มที่ต้องการบันทึกข้อมูล', slug: 'security-daily', enabled: true, qrVersion: 'v1', hiddenModules: [], openingBalances: {}, msFormsForwarding: {} };
    },
    newQrVersion: function () { return 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); },
    getPortal: function () { return portalState ? Object.assign(this.portalDefaults(), portalState) : this.portalDefaults(); },
    setPortal: function (obj) {
      var prev = portalState;
      var next = Object.assign(this.getPortal(), obj);
      portalState = next;
      bumpPortal();
      var isFirstWrite = !prev;
      var write = isFirstWrite
        ? sb.from('portal_settings').insert(portalToRow(next))
        : sb.from('portal_settings').update(portalToRow(next)).eq('id', true);
      write.then(function (res) {
        if (res.error) { portalState = prev; bumpPortal(); notifyError('บันทึกการตั้งค่า Portal ไม่สำเร็จ: ' + res.error.message); }
      });
      return next;
    },
    validSlug: function (slug) { return /^[a-zA-Z0-9_-]+$/.test(String(slug || '')); },
    portalUrl: function (slug, qrVersion) {
      var base = window.location.origin + window.location.pathname.replace(/[^/]+$/, 'User%20Entry%20Portal%20v2.dc.html');
      var v = qrVersion || this.getPortal().qrVersion;
      return base + '#/entry/' + (slug || '') + '?qr=' + v;
    },
    subscribePortal: function (fn) {
      window.addEventListener(PORTAL_EVT, fn);
      return function () { window.removeEventListener(PORTAL_EVT, fn); };
    },

    /* ---------- auth (Admin Console gate) ---------- */
    auth: {
      ready: function () { return authState.initialized; },
      session: function () { return authState.session; },
      user: function () { return authState.session ? authState.session.user : null; },
      signIn: function (email, password) { return sb.auth.signInWithPassword({ email: email, password: password }); },
      signUp: function (email, password) { return sb.auth.signUp({ email: email, password: password }); },
      signOut: function () { return sb.auth.signOut(); },
      changePassword: function (newPassword) { return sb.auth.updateUser({ password: newPassword }); },
      /* role is the real access-control boundary (enforced by RLS via is_admin() on every
         write), not just a UI flag — role() returns null until the profiles-table lookup has
         actually resolved so admin-only controls default to hidden, never default to shown. */
      roleReady: function () { return profileState.loaded; },
      role: function () { return profileState.role; },
      isAdmin: function () { return profileState.role === 'admin'; },
      subscribeProfile: function (fn) {
        window.addEventListener(PROFILE_EVT, fn);
        return function () { window.removeEventListener(PROFILE_EVT, fn); };
      },
      /* admin-only in practice (RLS: profiles_select lets a non-admin see only their own row,
         so this naturally returns just one row for a viewer and everyone for an admin) */
      listProfiles: function () {
        return sb.from('profiles').select('*').order('created_at', { ascending: true }).then(function (res) {
          return res.error ? [] : (res.data || []);
        });
      },
      setUserRole: function (userId, role) {
        return sb.from('profiles').update({ role: role }).eq('user_id', userId);
      },
      /* theme is a per-account UI preference, stored in Supabase Auth's own user_metadata rather
         than a new table — ownership is enforced by the auth API itself (a client can only ever
         update its own current session's user), so no new schema or RLS policy is needed. */
      themePreference: function () {
        var u = authState.session && authState.session.user;
        return (u && u.user_metadata && u.user_metadata.theme_preference) || null;
      },
      setThemePreference: function (value) { return sb.auth.updateUser({ data: { theme_preference: value } }); },
      subscribe: function (fn) {
        window.addEventListener(AUTH_EVT, fn);
        return function () { window.removeEventListener(AUTH_EVT, fn); };
      }
    }
  };

  window.SOCCore = Core;
})();
