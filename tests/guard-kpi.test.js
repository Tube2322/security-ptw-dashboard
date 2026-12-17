const test = require('node:test');
const assert = require('node:assert');
const ExcelJS = require('../Prototype integration complete/vendor/exceljs.min.js');
const G = require('../Prototype integration complete/soc-guard-kpi.js');

test('evalItem enforces exact deduction weights across all 7 guard KPI rules', () => {
  assert.strictEqual(G.evalItem(G.DEFS[0], 0).score, 100);
  assert.strictEqual(G.evalItem(G.DEFS[0], 1).score, 80);
  assert.strictEqual(G.evalItem(G.DEFS[0], 2).score, 50);
  assert.strictEqual(G.evalItem(G.DEFS[0], 4).score, 50);

  assert.strictEqual(G.evalItem(G.DEFS[1], 1).score, 80);
  assert.strictEqual(G.evalItem(G.DEFS[1], 2).score, 50);

  assert.strictEqual(G.evalItem(G.DEFS[2], 0).score, 100);
  assert.strictEqual(G.evalItem(G.DEFS[2], 1).score, 70);
  assert.strictEqual(G.evalItem(G.DEFS[2], 2).score, 50);

  assert.strictEqual(G.evalItem(G.DEFS[3], 1).score, 80);
  assert.strictEqual(G.evalItem(G.DEFS[3], 2).score, 80);
  assert.strictEqual(G.evalItem(G.DEFS[3], 3).score, 70);

  assert.strictEqual(G.evalItem(G.DEFS[4], 2).score, 100);
  assert.strictEqual(G.evalItem(G.DEFS[4], 1).score, 50);
  assert.strictEqual(G.evalItem(G.DEFS[4], 0).score, 0);

  assert.strictEqual(G.evalItem(G.DEFS[5], 0).score, 0);
  assert.strictEqual(G.evalItem(G.DEFS[5], 1).score, 100);

  assert.strictEqual(G.evalItem(G.DEFS[6], 0).score, 100);
  assert.strictEqual(G.evalItem(G.DEFS[6], 3).score, 70);
  assert.strictEqual(G.evalItem(G.DEFS[6], 8).score, 50);
});

test('2026 Jan-Sep seed rows reproduce the exact monthly percentages from the sheet', () => {
  const ev = G.evalYearAll(G.seedRows(2026));
  const expected = ['78.57%', '85.71%', '87.14%', '87.14%', '88.57%', '88.57%', '91.43%', '87.14%', '87.14%', '—', '—', '—'];
  assert.deepStrictEqual(ev.months.map(m => m.pctText), expected);
});

test('buildWorkbook writes 8-row Guard KPI sheet with overall percentage row', () => {
  const wb = new ExcelJS.Workbook();
  const sheet = (name, head, rows, widths) => {
    const ws = wb.addWorksheet(name);
    ws.columns = head.map((h, i) => ({ header: h, width: widths[i] || 14 }));
    rows.forEach(r => ws.addRow(r));
    return ws;
  };
  const written = G.buildWorkbook({ sheet, year: 2026, rows: G.seedRows(2026) });
  assert.strictEqual(written, 8);
  assert.strictEqual(wb.worksheets[0].name, 'KPI รปภ. 2569');
  assert.strictEqual(wb.worksheets[0].getRow(10).getCell(4).value, '78.57%');
  assert.strictEqual(wb.worksheets[0].getRow(2).getCell(16).value, 'เฉลี่ย');
});

test('buildReportHtml renders minimalist 8-row Guard KPI report with averages and rules', () => {
  const html = G.buildReportHtml({ year: 2026, rows: G.seedRows(2026), printedAt: '17/12/2569' });
  assert.ok(html.includes('แบบประเมิน KPI ควบคุมคุณภาพการให้บริการงานรักษาความปลอดภัย'));
  assert.ok(html.includes('78.57%'));
  assert.ok(html.includes('86.79%') || html.includes('เฉลี่ยทั้งปี'));
  assert.ok(html.includes('ขาด 1 นาย'));
});

test('evalCnMonth and buildCnWorkbook match Oct 2026 CN deduction totals (43,104.56 THB)', () => {
  const dailyRows = [
    { day_date: '2026-10-01', day_guard: 1 },
    { day_date: '2026-10-04', day_guard: 1 },
    { day_date: '2026-10-05', day_guard: 1 },
    { day_date: '2026-10-14', day_guard: 1 },
    { day_date: '2026-10-28', night_guard: 1 },
    { day_date: '2026-10-29', night_guard: 1 }
  ];
  const monthlyRow = { phone_cnt: 1, uniform_cnt: 0, sleep_cnt: 6, complaint_cnt: 1, notes: '7/10/69 ร้องเรียน รปภ.' };
  const ev = G.evalCnMonth({ year: 2026, month: 10, dailyRows, monthlyRow });
  assert.strictEqual(ev.activeDays.length, 6);
  assert.strictEqual(ev.guardTotal, 6);
  assert.strictEqual(ev.golfTotal, 0);
  assert.strictEqual(ev.shortageTotal, 6);
  assert.strictEqual(ev.totalCn, 43104.56);

  const wb = new ExcelJS.Workbook();
  const sheet = (name, head, rows, widths) => {
    const ws = wb.addWorksheet(name);
    ws.columns = head.map((h, i) => ({ header: h, width: widths[i] || 14 }));
    rows.forEach(r => ws.addRow(r));
    return ws;
  };
  G.buildCnWorkbook({ sheet, year: 2026, month: 10, dailyRows, monthlyRow });
  assert.strictEqual(wb.worksheets.length, 2);
  assert.strictEqual(wb.worksheets[0].getRow(9).getCell(4).value, 43104.56);
});
