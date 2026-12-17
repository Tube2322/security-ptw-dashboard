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

  function itemAvg(ev, idx) {
    var sum = 0, cnt = 0;
    ev.months.forEach(function (mr) {
      var it = mr.items[idx].eval;
      if (it.hasValue) { sum += it.score; cnt++; }
    });
    return cnt ? (Math.round((sum / cnt) * 10) / 10) : null;
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function buildWorkbook(opts) {
    var sheet = opts.sheet, year = Number(opts.year) || 2026, rows = opts.rows || [];
    var ev = evalYearAll(rows);
    var FONT = 'Tahoma', GRID = { style: 'thin', color: { argb: 'FFE2E8F0' } };
    var head = ['No.', 'หัวข้อการประเมินเพื่อควบคุมคุณภาพให้บริการ', 'เต็ม'].concat(MONTHS).concat(['เฉลี่ย', 'เงื่อนไขการน้ำหนักการตัดคะแนน']);
    var widths = [5.5, 36, 8].concat(MONTHS.map(function () { return 8.2; })).concat([9.5, 42]);
    var bodyRows = DEFS.map(function (def, idx) {
      var mVals = ev.months.map(function (mr) {
        var it = mr.items[idx].eval;
        return it.hasValue ? it.score : '';
      });
      var avg = itemAvg(ev, idx);
      return [def.no, def.name, def.maxScore].concat(mVals).concat([avg != null ? avg : '', def.ruleText]);
    });
    var totalRow = [8, 'ภาพรวมการประเมินคุณภาพให้บริการ', '100%'].concat(ev.months.map(function (mr) {
      return mr.pct != null ? mr.pctText : '';
    })).concat([ev.avgPctText, 'เฉลี่ยทั้งปี ' + ev.avgPctText + ' (' + ev.activeMonths + '/12 เดือน)']);
    bodyRows.push(totalRow);

    var ws = sheet('KPI รปภ. ' + (year + 543), head, bodyRows, widths);
    ws.spliceRows(1, 0, ['แบบประเมิน KPI ควบคุมคุณภาพการให้บริการงานรักษาความปลอดภัย · รพ.พญาไท บ่อวิน ประจำปี ' + (year + 543)]);
    ws.mergeCells(1, 1, 1, head.length);
    ws.getRow(1).font = { name: FONT, bold: true, size: 13, color: { argb: 'FF0F172A' } };
    ws.getRow(1).height = 28;
    ws.getRow(1).alignment = { vertical: 'middle', horizontal: 'left' };
    var hdr = ws.getRow(2);
    hdr.font = { name: FONT, bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
    hdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A34' } };
    hdr.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    hdr.height = 28;
    ws.views = [{ state: 'frozen', ySplit: 2, xSplit: 3 }];
    ws.eachRow(function (row, r) {
      if (r <= 2) return;
      var isSum = r === 2 + DEFS.length + 1;
      var isZebra = !isSum && (r % 2 === 0);
      row.height = isSum ? 26 : 36;
      for (var c = 1; c <= head.length; c++) {
        var cell = row.getCell(c);
        cell.border = { top: isSum ? { style: 'medium', color: { argb: 'FF10B981' } } : GRID, left: GRID, bottom: GRID, right: GRID };
        cell.font = { name: FONT, size: 10, bold: isSum || c === 1 || c === 16, color: { argb: isSum ? 'FF065F46' : (c === 17 ? 'FF475569' : 'FF0F172A') } };
        if (isSum) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFECFDF5' } };
        else if (isZebra) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
        if (!isSum && c >= 4 && c <= 15 && typeof cell.value === 'number' && cell.value < 100) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: cell.value <= 50 ? 'FFFEE2E2' : 'FFFEF3C7' } };
          cell.font = { name: FONT, size: 10, bold: true, color: { argb: cell.value <= 50 ? 'FF991B1B' : 'FF92400E' } };
        }
        cell.alignment = { vertical: 'middle', horizontal: (c === 2 || c === 17) ? 'left' : 'center', wrapText: true };
      }
    });
    var noteRow = ws.addRow(['หมายเหตุ: ภาพรวม (%) = ผลรวมคะแนน 7 ข้อ ÷ 700 × 100 · เกณฑ์สี: เหลือง 70–80 คะแนน · แดง ≤ 50 คะแนน']);
    ws.mergeCells(noteRow.number, 1, noteRow.number, head.length);
    noteRow.font = { name: FONT, size: 9, color: { argb: 'FF64748B' } };
    noteRow.height = 20;
    noteRow.alignment = { vertical: 'middle', horizontal: 'left' };
    ws.pageSetup = { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 1 };
    return bodyRows.length;
  }

  function buildReportHtml(opts) {
    var year = Number(opts && opts.year) || 2026;
    var rows = (opts && opts.rows) || [];
    var ev = evalYearAll(rows);
    var nowStr = (opts && opts.printedAt) || new Date().toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
    var thCols = MONTHS.map(function (m) {
      return '<th style="padding:8px 4px;text-align:center;font-weight:600;width:44px;">' + escHtml(m) + '</th>';
    }).join('');
    var trs = DEFS.map(function (def, idx) {
      var bg = idx % 2 === 1 ? '#F8FAFC' : '#FFFFFF';
      var avg = itemAvg(ev, idx);
      var mCells = ev.months.map(function (mr) {
        var it = mr.items[idx].eval;
        if (!it.hasValue) return '<td style="padding:7px 4px;text-align:center;color:#CBD5E1;border-bottom:1px solid #E2E8F0;">—</td>';
        var cellBg = 'transparent', cellFg = '#0F172A', fw = '500';
        if (it.score <= 50) { cellBg = '#FEE2E2'; cellFg = '#991B1B'; fw = '700'; }
        else if (it.score < 100) { cellBg = '#FEF3C7'; cellFg = '#92400E'; fw = '700'; }
        return '<td style="padding:7px 4px;text-align:center;background:' + cellBg + ';color:' + cellFg + ';font-weight:' + fw + ';border-bottom:1px solid #E2E8F0;font-variant-numeric:tabular-nums;">' + it.score + '</td>';
      }).join('');
      return '<tr style="background:' + bg + ';">'
        + '<td style="padding:7px 6px;text-align:center;color:#64748B;font-weight:600;border-bottom:1px solid #E2E8F0;">' + def.no + '</td>'
        + '<td style="padding:7px 8px;color:#0F172A;font-weight:500;border-bottom:1px solid #E2E8F0;line-height:1.35;">' + escHtml(def.name) + '</td>'
        + '<td style="padding:7px 4px;text-align:center;color:#64748B;border-bottom:1px solid #E2E8F0;">' + def.maxScore + '</td>'
        + mCells
        + '<td style="padding:7px 4px;text-align:center;font-weight:600;color:#0F172A;background:#F1F5F9;border-bottom:1px solid #E2E8F0;font-variant-numeric:tabular-nums;">' + (avg != null ? avg : '—') + '</td>'
        + '<td style="padding:7px 8px;font-size:10px;color:#475569;border-bottom:1px solid #E2E8F0;line-height:1.35;white-space:pre-line;">' + escHtml(def.ruleText) + '</td>'
        + '</tr>';
    }).join('');
    var sumCells = ev.months.map(function (mr) {
      var fg = mr.pct == null ? '#94A3B8' : (mr.pct >= 85 ? '#065F46' : '#B45309');
      return '<td style="padding:9px 4px;text-align:center;font-weight:700;color:' + fg + ';font-variant-numeric:tabular-nums;">' + escHtml(mr.pctText) + '</td>';
    }).join('');
    var avgColor = ev.avgPct == null ? '#64748B' : (ev.avgPct >= 85 ? '#047857' : '#B45309');
    return '<div style="width:1120px;box-sizing:border-box;background:#FFFFFF;color:#0F172A;padding:26px 30px;font-family:\'IBM Plex Sans Thai\',Tahoma,sans-serif;">'
      + '<div style="display:flex;justify-content:space-between;align-items:flex-end;gap:16px;padding-bottom:14px;border-bottom:2px solid #1E3A34;margin-bottom:14px;">'
      + '<div>'
      + '<div style="font-size:11px;font-weight:600;letter-spacing:0.06em;color:#047857;text-transform:uppercase;">PHYATHAI BOWIN HOSPITAL · SECURITY QUALITY KPI</div>'
      + '<div style="font-size:19px;font-weight:700;color:#0F172A;margin-top:3px;">แบบประเมิน KPI ควบคุมคุณภาพการให้บริการงานรักษาความปลอดภัย</div>'
      + '<div style="font-size:12.5px;color:#475569;margin-top:2px;">หน่วยงาน โรงพยาบาลพญาไท บ่อวิน · ประจำปี ' + (year + 543) + ' (มกราคม – ธันวาคม)</div>'
      + '</div>'
      + '<div style="display:flex;gap:10px;align-items:stretch;">'
      + '<div style="padding:8px 14px;border:1px solid #E2E8F0;border-radius:10px;background:#F8FAFC;text-align:right;"><div style="font-size:10.5px;color:#64748B;">เฉลี่ยทั้งปี</div><div style="font-size:18px;font-weight:700;color:' + avgColor + ';">' + escHtml(ev.avgPctText) + '</div></div>'
      + '<div style="padding:8px 14px;border:1px solid #E2E8F0;border-radius:10px;background:#F8FAFC;text-align:right;"><div style="font-size:10.5px;color:#64748B;">บันทึกแล้ว</div><div style="font-size:18px;font-weight:700;color:#0F172A;">' + ev.activeMonths + ' / 12 เดือน</div></div>'
      + '<div style="padding:8px 14px;border:1px solid #E2E8F0;border-radius:10px;background:#F8FAFC;text-align:right;"><div style="font-size:10.5px;color:#64748B;">คะแนนเต็ม</div><div style="font-size:18px;font-weight:700;color:#0F172A;">700 (7 ข้อ)</div></div>'
      + '</div></div>'
      + '<table style="width:100%;border-collapse:collapse;font-size:11.5px;border:1px solid #E2E8F0;">'
      + '<thead><tr style="background:#1E3A34;color:#FFFFFF;font-size:11px;">'
      + '<th style="padding:8px 6px;text-align:center;width:36px;">No.</th>'
      + '<th style="padding:8px 8px;text-align:left;width:210px;">หัวข้อการประเมินเพื่อควบคุมคุณภาพให้บริการ</th>'
      + '<th style="padding:8px 4px;text-align:center;width:44px;">เต็ม</th>'
      + thCols
      + '<th style="padding:8px 4px;text-align:center;width:52px;background:#162D28;">เฉลี่ย</th>'
      + '<th style="padding:8px 8px;text-align:left;width:225px;">เงื่อนไขการน้ำหนักการตัดคะแนน</th>'
      + '</tr></thead>'
      + '<tbody>' + trs
      + '<tr style="background:#ECFDF5;border-top:2px solid #10B981;">'
      + '<td style="padding:9px 6px;text-align:center;font-weight:700;color:#065F46;">8</td>'
      + '<td style="padding:9px 8px;font-weight:700;color:#065F46;">ภาพรวมการประเมินคุณภาพให้บริการ</td>'
      + '<td style="padding:9px 4px;text-align:center;font-weight:700;color:#065F46;">100%</td>'
      + sumCells
      + '<td style="padding:9px 4px;text-align:center;font-weight:700;color:#065F46;background:#D1FAE5;">' + escHtml(ev.avgPctText) + '</td>'
      + '<td style="padding:9px 8px;font-size:10.5px;color:#065F46;font-weight:600;">ภาพรวม = ผลรวม 7 ข้อ ÷ 700 × 100</td>'
      + '</tr></tbody></table>'
      + '<div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px;font-size:10.5px;color:#64748B;">'
      + '<div>เกณฑ์สี: <span style="color:#92400E;background:#FEF3C7;padding:1px 6px;border-radius:4px;font-weight:600;">70–80</span> ถูกตัดคะแนนบางส่วน · <span style="color:#991B1B;background:#FEE2E2;padding:1px 6px;border-radius:4px;font-weight:600;">≤ 50</span> ถูกตัดคะแนนมาก</div>'
      + '<div>พิมพ์จาก SOC Command Center · ' + escHtml(nowStr) + '</div>'
      + '</div></div>';
  }

  var CN_RATES = { golf: 1906.64, guard: 1850.76, phone: 1000, uniform: 1000, sleep: 5000, complaint: 1000 };

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function evalCnMonth(opts) {
    var year = Number(opts && opts.year) || 2026;
    var month = Number(opts && opts.month) || 1;
    var dailyMap = {};
    ((opts && opts.dailyRows) || []).forEach(function (r) {
      if (r && r.day_date) dailyMap[String(r.day_date).slice(0, 10)] = r;
    });
    var mRow = (opts && opts.monthlyRow) || {};
    var daysInMonth = new Date(year, month, 0).getDate();
    var days = [], activeDays = [];
    var dayGolf = 0, dayGuard = 0, nightGolf = 0, nightGuard = 0;

    for (var d = 1; d <= daysInMonth; d++) {
      var iso = year + '-' + pad2(month) + '-' + pad2(d);
      var rec = dailyMap[iso] || {};
      var dg = Math.max(0, Math.floor(Number(rec.day_golf) || 0));
      var dr = Math.max(0, Math.floor(Number(rec.day_guard) || 0));
      var ng = Math.max(0, Math.floor(Number(rec.night_golf) || 0));
      var nr = Math.max(0, Math.floor(Number(rec.night_guard) || 0));
      var tot = dg + dr + ng + nr;
      var note = String(rec.note || '');
      dayGolf += dg; dayGuard += dr; nightGolf += ng; nightGuard += nr;
      var item = {
        day: d, day_date: iso,
        label: month + '/' + d + '/' + year,
        thaiLabel: d + '/' + month + '/' + String(year + 543).slice(-2),
        day_golf: dg, day_guard: dr, night_golf: ng, night_guard: nr,
        total: tot, note: note
      };
      days.push(item);
      if (tot > 0 || note.trim()) activeDays.push(item);
    }

    var golfTotal = dayGolf + nightGolf;
    var guardTotal = dayGuard + nightGuard;
    var shortageTotal = golfTotal + guardTotal;
    var phoneCnt = Math.max(0, Math.floor(Number(mRow.phone_cnt) || 0));
    var uniformCnt = Math.max(0, Math.floor(Number(mRow.uniform_cnt) || 0));
    var sleepCnt = Math.max(0, Math.floor(Number(mRow.sleep_cnt) || 0));
    var complaintCnt = Math.max(0, Math.floor(Number(mRow.complaint_cnt) || 0));

    var round2 = function (x) { return Math.round(x * 100) / 100; };
    var cnItems = [
      { key: 'golf', label: 'รปภ.ขับรถกอล์ฟ', count: golfTotal, rate: CN_RATES.golf, amount: round2(golfTotal * CN_RATES.golf), auto: true },
      { key: 'guard', label: 'รปภ.ทั่วไป', count: guardTotal, rate: CN_RATES.guard, amount: round2(guardTotal * CN_RATES.guard), auto: true },
      { key: 'shortage_sum', label: 'จำนวนขาดจุดรวม', count: shortageTotal, rate: null, amount: 0, isSubtotal: true },
      { key: 'phone_cnt', label: 'รปภ.เล่นโทรศัพท์ (จำนวนครั้ง)', count: phoneCnt, rate: CN_RATES.phone, amount: round2(phoneCnt * CN_RATES.phone), auto: false },
      { key: 'uniform_cnt', label: 'แต่งกายไม่เรียบร้อย', count: uniformCnt, rate: CN_RATES.uniform, amount: round2(uniformCnt * CN_RATES.uniform), auto: false },
      { key: 'sleep_cnt', label: 'หลับขณะทำงาน', count: sleepCnt, rate: CN_RATES.sleep, amount: round2(sleepCnt * CN_RATES.sleep), auto: false },
      { key: 'complaint_cnt', label: 'รปภ. โดนร้องเรียนทุกช่องทาง', count: complaintCnt, rate: CN_RATES.complaint, amount: round2(complaintCnt * CN_RATES.complaint), auto: false }
    ];
    var totalCn = round2(cnItems.reduce(function (s, it) { return s + (it.isSubtotal ? 0 : it.amount); }, 0));

    return {
      year: year, month: month,
      days: days, activeDays: activeDays,
      dayGolf: dayGolf, dayGuard: dayGuard, nightGolf: nightGolf, nightGuard: nightGuard,
      golfTotal: golfTotal, guardTotal: guardTotal, shortageTotal: shortageTotal,
      phoneCnt: phoneCnt, uniformCnt: uniformCnt, sleepCnt: sleepCnt, complaintCnt: complaintCnt,
      cnItems: cnItems, totalCn: totalCn,
      notes: String(mRow.notes || '')
    };
  }

  function buildCnWorkbook(opts) {
    var sheet = opts.sheet, year = Number(opts.year) || 2026, month = Number(opts.month) || 1;
    var ev = evalCnMonth(opts);
    var mLabel = MONTHS[month - 1] + ' ' + (year + 543);
    var FONT = 'Tahoma', GRID = { style: 'thin', color: { argb: 'FFE2E8F0' } };

    var cnHead = ['หัวข้อ CN เดือน ' + mLabel, 'จำนวน/จุด/ครั้ง', 'อัตราในการปรับต่อครั้ง', 'รวมจำนวนเงินปรับ CN'];
    var cnRows = ev.cnItems.map(function (it) {
      return [it.label, it.count, it.rate != null ? it.rate : '', it.amount];
    });
    cnRows.push(['จำนวน CN รวมทั้งสิ้น', '', '', ev.totalCn]);
    var wsCn = sheet('สรุป CN ' + MONTHS[month - 1], cnHead, cnRows, [34, 16, 22, 22]);
    wsCn.getRow(1).font = { name: FONT, bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
    wsCn.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A34' } };
    wsCn.getRow(1).height = 24;
    wsCn.eachRow(function (row, r) {
      if (r === 1) return;
      var isSum = r === cnRows.length + 1;
      var isSub = r === 4;
      row.height = 22;
      for (var c = 1; c <= 4; c++) {
        var cell = row.getCell(c);
        cell.border = { top: GRID, left: GRID, bottom: GRID, right: GRID };
        cell.font = { name: FONT, size: 10, bold: isSum || isSub };
        if (isSum) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
        else if (isSub) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
        if ((c === 3 || c === 4) && typeof cell.value === 'number') cell.numFmt = '#,##0.00';
        cell.alignment = { vertical: 'middle', horizontal: c === 1 ? 'left' : (c === 2 ? 'center' : 'right') };
      }
    });
    if (ev.notes.trim()) {
      wsCn.addRow([]);
      ev.notes.split(/\r?\n/).forEach(function (line) {
        if (line.trim()) wsCn.addRow([line.trim()]);
      });
    }

    var dHead = ['วัน/เดือน/ปี', 'กะเช้า รถกอล์ฟ', 'กะเช้า รปภ.', 'กะกลางคืน รถกอล์ฟ', 'กะกลางคืน รปภ.', 'รวม', 'หมายเหตุ'];
    var dRows = ev.days.map(function (d) {
      return [d.thaiLabel, d.day_golf || '', d.day_guard || '', d.night_golf || '', d.night_guard || '', d.total, d.note];
    });
    dRows.push(['รวมทั้งเดือน', ev.dayGolf, ev.dayGuard, ev.nightGolf, ev.nightGuard, ev.shortageTotal, ev.activeDays.length + ' วันที่มีขาดจุด']);
    var wsD = sheet('ขาดจุดรายวัน ' + MONTHS[month - 1], dHead, dRows, [14, 15, 13, 17, 15, 10, 34]);
    wsD.getRow(1).font = { name: FONT, bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
    wsD.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A34' } };
    wsD.getRow(1).height = 24;
    wsD.eachRow(function (row, r) {
      if (r === 1) return;
      var isSum = r === dRows.length + 1;
      row.height = 20;
      for (var c = 1; c <= 7; c++) {
        var cell = row.getCell(c);
        cell.border = { top: GRID, left: GRID, bottom: GRID, right: GRID };
        cell.font = { name: FONT, size: 10, bold: isSum || (c === 6 && Number(cell.value) > 0) };
        if (isSum) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFECFDF5' } };
        else if (c === 6 && Number(cell.value) > 0) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
        cell.alignment = { vertical: 'middle', horizontal: c === 7 ? 'left' : 'center' };
      }
    });
    return ev;
  }

  var api = {
    MONTHS: MONTHS,
    DEFS: DEFS,
    SEED_2026: SEED_2026,
    CN_RATES: CN_RATES,
    seedRows: seedRows,
    evalItem: evalItem,
    evalMonthAll: evalMonthAll,
    evalYearAll: evalYearAll,
    evalCnMonth: evalCnMonth,
    buildWorkbook: buildWorkbook,
    buildReportHtml: buildReportHtml,
    buildCnWorkbook: buildCnWorkbook
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCGuardKpi = api;
})(typeof window !== 'undefined' ? window : globalThis);
