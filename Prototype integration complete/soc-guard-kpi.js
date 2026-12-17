/* แบบประเมิน KPI ควบคุมคุณภาพการให้บริการงานรักษาความปลอดภัย (รพ.พญาไท บ่อวิน)
   7 indicators, each 100 full points with rule-based deductions from entered counts/days.
   Overall monthly score = SUM(item 1..7) / 700 * 100 (%). */
(function (root) {
  var MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

  var DEFS = [
    {
      no: 1,
      name: 'รปภ.ประจำครบตามสัญญาให้บริการ',
      maxScore: 100,
      inputLabel: 'จำนวนนายที่ขาด (ลาออกยังไม่ทดแทน)',
      unit: 'นาย',
      placeholder: '0',
      ruleText: '*รปภ.ประจำลาออกและยังไม่มีการส่งรายชื่อทดแทน\nขาด 1 นาย ตัด 20 คะแนน\nขาด 2 นายขึ้นไป ตัด 50 คะแนน',
      rules: [
        { min: 0, max: 0, deduct: 0, label: 'ครบตามสัญญา' },
        { min: 1, max: 1, deduct: 20, label: 'ขาด 1 นาย (−20)' },
        { min: 2, max: Infinity, deduct: 50, label: 'ขาด ≥2 นาย (−50)' }
      ]
    },
    {
      no: 2,
      name: 'เอกสารเจ้าหน้าที่ที่ให้บริการครบ',
      maxScore: 100,
      inputLabel: 'จำนวนนายที่เอกสารไม่ครบ',
      unit: 'นาย',
      placeholder: '0',
      ruleText: 'เอกสารไม่ครบ 1 นาย ตัด 20 คะแนน\nเอกสารไม่ครบ 2 นาย ตัด 50 คะแนน',
      rules: [
        { min: 0, max: 0, deduct: 0, label: 'เอกสารครบทุกนาย' },
        { min: 1, max: 1, deduct: 20, label: 'ไม่ครบ 1 นาย (−20)' },
        { min: 2, max: Infinity, deduct: 50, label: 'ไม่ครบ ≥2 นาย (−50)' }
      ]
    },
    {
      no: 3,
      name: 'ได้รับข้อร้องเรียนจากผู้ว่าจ้าง',
      maxScore: 100,
      inputLabel: 'จำนวนข้อร้องเรียน',
      unit: 'ข้อ',
      placeholder: '0',
      ruleText: 'พบ 1 ข้อร้องเรียน ตัด 30 คะแนน\nพบ 2 ข้อร้องเรียน ตัด 50 คะแนน',
      rules: [
        { min: 0, max: 0, deduct: 0, label: 'ไม่มีข้อร้องเรียน' },
        { min: 1, max: 1, deduct: 30, label: 'พบ 1 ข้อ (−30)' },
        { min: 2, max: Infinity, deduct: 50, label: 'พบ ≥2 ข้อ (−50)' }
      ]
    },
    {
      no: 4,
      name: 'การปฏิบัติงานต่อเนื่องไม่มากกว่า 1 ผลัด',
      maxScore: 100,
      inputLabel: 'จำนวนครั้งที่ควงเกิน 1 ผลัด (**ยกเว้นวันเปลี่ยนผลัด)',
      unit: 'ครั้ง',
      placeholder: '0',
      ruleText: 'พบ 1-2 ครั้ง ตัด 20 คะแนน\nพบ 3 ครั้งขึ้นไป ตัด 30 คะแนน\n**ยกเว้นวันเปลี่ยนผลัด',
      rules: [
        { min: 0, max: 0, deduct: 0, label: 'ไม่พบการควงเกิน 1 ผลัด' },
        { min: 1, max: 2, deduct: 20, label: 'พบ 1–2 ครั้ง (−20)' },
        { min: 3, max: Infinity, deduct: 30, label: 'พบ ≥3 ครั้ง (−30)' }
      ]
    },
    {
      no: 5,
      name: 'เข้าตรวจหน่วยงานของ AE 2 สัปดาห์ 1 ครั้ง',
      maxScore: 100,
      inputLabel: 'จำนวนครั้งที่ AE เข้าตรวจในเดือน (เป้า 2 ครั้ง)',
      unit: 'ครั้ง',
      placeholder: '2',
      ruleText: 'เข้าตรวจครบ ≥2 ครั้ง/เดือน ได้ 100 คะแนน\nเข้าตรวจ 1 ครั้ง ตัด 50 คะแนน · ไม่เข้าตรวจ (0) ตัด 100 คะแนน',
      rules: [
        { min: 2, max: Infinity, deduct: 0, label: 'เข้าตรวจครบ (≥2 ครั้ง)' },
        { min: 1, max: 1, deduct: 50, label: 'เข้าตรวจ 1 ครั้ง (−50)' },
        { min: 0, max: 0, deduct: 100, label: 'ไม่เข้าตรวจ (−100)' }
      ]
    },
    {
      no: 6,
      name: 'อบรมประจำเดือน Training',
      maxScore: 100,
      inputLabel: 'จำนวนครั้งที่อบรม (0 = ไม่อบรม, ≥1 = อบรมครบ)',
      unit: 'ครั้ง',
      placeholder: '1',
      ruleText: 'อบรมประจำเดือน (≥1 ครั้ง) ได้ 100 คะแนน\nไม่อบรม (0 ครั้ง) ตัด 100 คะแนน (ได้ 0)',
      rules: [
        { min: 1, max: Infinity, deduct: 0, label: 'อบรมครบ' },
        { min: 0, max: 0, deduct: 100, label: 'ไม่มีการอบรม (−100)' }
      ]
    },
    {
      no: 7,
      name: 'อุปกรณ์ประจำหน่วยครบตามสัญญา',
      maxScore: 100,
      inputLabel: 'จำนวนวันที่ส่งช้า (0 = ตรงเวลา, 1–7 = ช้า, ≥8 = เกิน 1 สัปดาห์)',
      unit: 'วัน',
      placeholder: '0',
      ruleText: 'ส่งล่าช้าไม่ตรงวันที่กำหนด ตัด 30 คะแนน\nส่งช้าเกินวันที่กำหนด 1 สัปดาห์ ตัด 50 คะแนน',
      rules: [
        { min: 0, max: 0, deduct: 0, label: 'ครบตรงกำหนด' },
        { min: 1, max: 7, deduct: 30, label: 'ล่าช้าไม่เกิน 1 สัปดาห์ (−30)' },
        { min: 8, max: Infinity, deduct: 50, label: 'ช้าเกิน 1 สัปดาห์ (−50)' }
      ]
    }
  ];

  /* Seed baseline from the 2569 (2026) Jan–Sep assessment sheet */
  var SEED_2026 = {
    1: { 1: 1, 2: 1, 3: 1, 4: 1, 5: 0, 6: 0, 7: 0, 8: 2, 9: 1 },
    2: { 1: 0, 2: 1, 3: 1, 4: 1, 5: 1, 6: 0, 7: 0, 8: 1, 9: 1 },
    3: { 1: 1, 2: 1, 3: 0, 4: 0, 5: 1, 6: 2, 7: 1, 8: 0, 9: 0 },
    4: { 1: 0, 2: 0, 3: 1, 4: 1, 5: 0, 6: 0, 7: 0, 8: 1, 9: 1 },
    5: { 1: 2, 2: 2, 3: 2, 4: 2, 5: 2, 6: 2, 7: 2, 8: 2, 9: 2 },
    6: { 1: 0, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1 },
    7: { 1: 0, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 0, 9: 1 }
  };

  function seedRows(year) {
    if (Number(year) !== 2026) return [];
    var out = [];
    Object.keys(SEED_2026).forEach(function (itemNo) {
      var byM = SEED_2026[itemNo];
      Object.keys(byM).forEach(function (m) {
        out.push({ year: 2026, item_no: Number(itemNo), month: Number(m), input_val: byM[m], note: '' });
      });
    });
    return out;
  }

  function evalItem(def, rawVal) {
    if (rawVal === '' || rawVal == null) {
      return { hasValue: false, input: null, deduct: 0, score: null, reason: 'ยังไม่กรอกข้อมูล', tone: 'none' };
    }
    var n = typeof rawVal === 'number' ? rawVal : parseFloat(String(rawVal).replace(/,/g, ''));
    if (!isFinite(n) || n < 0) n = 0;
    n = Math.floor(n);
    var matched = def.rules[0];
    for (var i = 0; i < def.rules.length; i++) {
      if (n >= def.rules[i].min && n <= def.rules[i].max) { matched = def.rules[i]; break; }
    }
    var score = Math.max(0, def.maxScore - matched.deduct);
    var tone = score === def.maxScore ? 'ok' : score >= 70 ? 'warn' : 'bad';
    return {
      hasValue: true,
      input: n,
      deduct: matched.deduct,
      score: score,
      reason: matched.label,
      tone: tone
    };
  }

  function evalMonthAll(monthMap) {
    var totalScore = 0, totalMax = 0, filled = 0;
    var items = DEFS.map(function (def) {
      var rec = monthMap && monthMap[def.no];
      var ev = evalItem(def, rec ? rec.input_val : null);
      if (ev.hasValue) {
        totalScore += ev.score;
        totalMax += def.maxScore;
        filled++;
      }
      return { def: def, eval: ev, note: (rec && rec.note) || '' };
    });
    var pct = filled === DEFS.length ? Math.round((totalScore / 700) * 10000) / 100
      : filled > 0 ? Math.round((totalScore / totalMax) * 10000) / 100
      : null;
    return {
      items: items,
      filled: filled,
      totalScore: totalScore,
      totalMax: filled === DEFS.length ? 700 : totalMax,
      pct: pct,
      pctText: pct != null ? (pct.toFixed(2) + '%') : '—'
    };
  }

  function evalYearAll(rows) {
    var byMonth = {};
    for (var m = 1; m <= 12; m++) byMonth[m] = {};
    (rows || []).forEach(function (r) {
      var mo = Number(r.month), it = Number(r.item_no);
      if (mo >= 1 && mo <= 12 && it >= 1 && it <= 7) {
        byMonth[mo][it] = r;
      }
    });
    var months = [];
    var sumPct = 0, cntPct = 0;
    for (var k = 1; k <= 12; k++) {
      var mr = evalMonthAll(byMonth[k]);
      mr.month = k;
      mr.label = MONTHS[k - 1];
      months.push(mr);
      if (mr.pct != null) { sumPct += mr.pct; cntPct++; }
    }
    var avgPct = cntPct ? Math.round((sumPct / cntPct) * 100) / 100 : null;
    return { months: months, avgPct: avgPct, avgPctText: avgPct != null ? (avgPct.toFixed(2) + '%') : '—', activeMonths: cntPct };
  }

  function buildWorkbook(opts) {
    var sheet = opts.sheet, year = Number(opts.year) || 2026, rows = opts.rows || [];
    var ev = evalYearAll(rows);
    var FONT = 'Tahoma', GRID = { style: 'thin', color: { argb: 'FFBFC5CC' } };
    var head = ['No.', 'หัวข้อการประเมินเพื่อควบคุมคุณภาพให้บริการ', 'คะแนนประเมิน'].concat(MONTHS).concat(['เงื่อนไขการน้ำหนักการตัดคะแนน']);
    var widths = [6, 38, 12].concat(MONTHS.map(function () { return 9.5; })).concat([44]);
    var bodyRows = DEFS.map(function (def, idx) {
      var mVals = ev.months.map(function (mr) {
        var it = mr.items[idx].eval;
        return it.hasValue ? it.score : '';
      });
      return [def.no, def.name, def.maxScore].concat(mVals).concat([def.ruleText]);
    });
    var totalRow = [8, 'ภาพรวมการประเมินคุณภาพให้บริการ', '100%'].concat(ev.months.map(function (mr) {
      return mr.pct != null ? mr.pctText : '';
    })).concat(['เฉลี่ยทั้งปี: ' + ev.avgPctText]);
    bodyRows.push(totalRow);

    var ws = sheet('KPI รปภ. ' + (year + 543), head, bodyRows, widths);
    ws.spliceRows(1, 0, ['แบบประเมิน KPI ควบคุมคุณภาพการให้บริการงานรักษาความปลอดภัย · รพ.พญาไท บ่อวิน ประจำปี ' + (year + 543)]);
    ws.mergeCells(1, 1, 1, head.length);
    ws.getRow(1).font = { name: FONT, bold: true, size: 13 };
    ws.getRow(1).height = 24;
    ws.getRow(1).alignment = { vertical: 'middle' };
    var hdr = ws.getRow(2);
    hdr.font = { name: FONT, bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
    hdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F6F5E' } };
    hdr.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    hdr.height = 28;
    ws.views = [{ state: 'frozen', ySplit: 2, xSplit: 3 }];
    ws.eachRow(function (row, r) {
      if (r <= 2) return;
      var isSum = r === 2 + DEFS.length + 1;
      row.height = isSum ? 24 : 38;
      for (var c = 1; c <= head.length; c++) {
        var cell = row.getCell(c);
        cell.border = { top: GRID, left: GRID, bottom: GRID, right: GRID };
        cell.font = { name: FONT, size: 10, bold: isSum || c === 1 };
        if (isSum) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F4EA' } };
        else if (c >= 4 && c <= 15 && typeof cell.value === 'number' && cell.value < 100) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: cell.value <= 50 ? 'FFFDE8E8' : 'FFFFF4D6' } };
          cell.font = { name: FONT, size: 10, bold: true, color: { argb: cell.value <= 50 ? 'FFC53030' : 'FF9C6500' } };
        }
        cell.alignment = { vertical: 'middle', horizontal: (c === 2 || c === 16) ? 'left' : 'center', wrapText: true };
      }
    });
    ws.pageSetup = { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
    return bodyRows.length;
  }

  var api = {
    MONTHS: MONTHS,
    DEFS: DEFS,
    SEED_2026: SEED_2026,
    seedRows: seedRows,
    evalItem: evalItem,
    evalMonthAll: evalMonthAll,
    evalYearAll: evalYearAll,
    buildWorkbook: buildWorkbook
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCGuardKpi = api;
})(typeof window !== 'undefined' ? window : globalThis);
