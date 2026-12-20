// Unit tests for soc-requests.js (MS Forms + Email reconciliation and Excel comparison export).
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const zlib = require('node:zlib');
const ExcelJS = require(path.join(__dirname, '..', 'Prototype integration complete', 'vendor', 'exceljs.min.js'));
const R = require(path.join(__dirname, '..', 'Prototype integration complete', 'soc-requests.js'));

function makeTestZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const raw = Buffer.from(f.content);
    const comp = f.deflate ? zlib.deflateRawSync(raw) : raw;
    const method = f.deflate ? 8 : 0;

    const lhdr = Buffer.alloc(30);
    lhdr.writeUInt32LE(0x04034b50, 0);
    lhdr.writeUInt16LE(20, 4);
    lhdr.writeUInt16LE(0x0800, 6);
    lhdr.writeUInt16LE(method, 8);
    lhdr.writeUInt32LE(comp.length, 18);
    lhdr.writeUInt32LE(raw.length, 22);
    lhdr.writeUInt16LE(nameBuf.length, 26);
    locals.push(lhdr, nameBuf, comp);

    const chdr = Buffer.alloc(46);
    chdr.writeUInt32LE(0x02014b50, 0);
    chdr.writeUInt16LE(20, 4);
    chdr.writeUInt16LE(20, 6);
    chdr.writeUInt16LE(0x0800, 8);
    chdr.writeUInt16LE(method, 10);
    chdr.writeUInt32LE(comp.length, 20);
    chdr.writeUInt32LE(raw.length, 24);
    chdr.writeUInt16LE(nameBuf.length, 28);
    chdr.writeUInt32LE(offset, 42);
    centrals.push(chdr, nameBuf);

    offset += 30 + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

test('unzipEmlEntries + parseEmlBytes decodes RFC2047 UTF-8 subjects, base64 bodies, and Bangkok time', async () => {
  const subjB64 = Buffer.from('แจ้งผลอนุมัติขอข้อมูลกล้อง CCTV', 'utf8').toString('base64');
  const bodyText = [
    'ชื่อ : วิสาขา อาชาฤทธิ์',
    'วันที่ : 2026-10-28',
    'บริเวณ : หน้าเปลER',
    '✅ Approve',
    'อัศม์เดช มัฆวาฬ',
    'หัวหน้าหน่วยรักษาความปลอดภัย',
    '⏳ รออนุมัติ',
    'ผู้จัดการส่วนบริการ'
  ].join('\r\n');
  const eml = [
    `Subject: =?utf-8?B?${subjB64}?=`,
    'From: Asdet <asdet_mak@phyathai.com>',
    'To: Visakha <visakha_arc@phyathai.com>',
    'Date: Fri, 30 Oct 2026 03:12:56 +0000',
    'Message-ID: <m1@test>',
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(bodyText, 'utf8').toString('base64')
  ].join('\r\n');

  const zipBuf = makeTestZip([
    { name: 'mail1.eml', content: eml, deflate: true },
    { name: 'notes.txt', content: 'ignored', deflate: false }
  ]);
  const entries = await R.unzipEmlEntries(zipBuf);
  assert.strictEqual(entries.length, 1);
  const parsed = R.parseEmlBytes(entries[0].bytes, entries[0].name);
  assert.strictEqual(parsed.subject, 'แจ้งผลอนุมัติขอข้อมูลกล้อง CCTV');
  assert.strictEqual(parsed.dtIso, '2026-10-30 10:12:56');
  assert.match(parsed.body, /หน้าเปลER/);
});

test('reconcileRequests pairs all 3 workflows, handles plate province normalization, and filters unrelated mail', () => {
  const parkRows = R.parseFormRows([
    ['ID', 'Start time', 'Completion time', 'Email', 'Name', 'ชื่อ-สกุล', 'ตำแหน่ง', 'แผนก', 'อีเมล', 'ชื่อ - สกุล  ผู้เข้ามาใช้บริการ ', 'วันที่จองที่จอดรถ', 'จำนวนช่องที่จอง', 'ป้ายทะเบียน', 'ยี่ห้อ', 'ลักษณะรถ', 'สีของรถ', 'เวลาที่มาถึง', 'เวลาออกจาก', 'สาเหตุที่เข้ามาใช้บริการ'],
    [186, '2026-10-14 11:08:00', '2026-10-14 11:10:17', 'anonymous', '', 'นัชชา หงษาชาติ', 'เลขา', 'บริหาร', 'natcha@phyathai.com', 'คุณนิภาภรณ์ (ผู้บริหารเครือ)', '2026-10-15', 1, 'ฮน 5980 กรุงเทพมหานคร', 'Toyota', 'เก๋ง', 'ดำ', '09.00', '12.00', 'ประชุม']
  ]);
  assert.strictEqual(parkRows.topic, 'parking');

  const accRows = R.parseFormRows([
    ['ID', 'Start time', 'Completion time', 'Email', 'Name', 'อีเมล', 'วันที่ขอ', 'ชื่อ - สกุล', 'รหัสพนักงาน', 'เบอร์โทรศัพท์ / มือถือ / แผนก', 'ประตูที่ต้องการใช้รหัส', 'วัตถุประสงค์ เพิ่ม หรือ ลบ', 'เหตุผล / วัตถุประสงค์', 'จำนวนคนที่ขอเข้า', 'ผู้จัดการแผนก'],
    [150, '2026-11-26 08:20:00', '2026-11-26 08:30:00', 'anonymous', '', 'napatsawa_sod@phyathai.com', '2026-11-26', 'นภัสวรรณ โสดากุล', '630427', '3008', 'ห้องพักแพทย์ชั้น 5', 'เพิ่มสิทธิ์', 'ซ้ำ', 1, 'วีณา']
  ]);
  assert.strictEqual(accRows.topic, 'acc');

  const cctvRows = R.parseFormRows([
    ['ID', 'Start time', 'Completion time', 'Email', 'Name', 'อีเมลผู้ขอ', 'ชื่อนามสกุล', 'ตำแหน่ง', 'แผนก / หน่วยงาน', 'ขออนุญาตใช้ข้อมูลกล้องโทรทัศน์วงจรปิดในช่วงระหว่าง', 'เวลา (Time)', 'เพื่อวัตถุประสงค์', 'บริเวรที่เกิดเหตุ', 'รายละเอียด', 'เบอร์โทรติดต่อ', 'ระบุ ที่ต้องการขอบริการ', 'ผู้ติดตาม'],
    [28, '2026-11-16 10:05:00', '2026-11-16 10:11:19', 'anonymous', '', 'jirapinya_kha@phyathai.com', 'จิรภิญญา คำยันต์', 'จนท', 'OPD', '2026-11-16', '09.00', 'ตรวจสอบ', 'หน้าคลินิก', 'เคสตรวจสอบ', '3100', 'ดูภาพ', '']
  ]);
  assert.strictEqual(cctvRows.topic, 'cctv');

  const emails = [
    {
      filename: 'p1.eml', messageId: '<p1>', subject: '🅿️จองที่จอดรถโรงพยาบาลพญาไท บ่อวิน',
      from: 'asdet_mak@phyathai.com', to: 'asdet_mak@phyathai.com', dtIso: '2026-10-14 13:24:29',
      dtMs: Date.parse('2026-10-14T13:24:29+07:00'),
      body: 'ผู้จอง 👤 นัชชา หงษาชาติ\n👤 ชื่อ : คุณนิภาภรณ์ (ผู้บริหารเครือ)\n📅 วันที่จอง : 2026-10-15\n🚘 ทะเบียนรถ : ฮน 5980 กรุงเทพฯ'
    },
    {
      filename: 'p1_dup.eml', messageId: '<p1>', subject: '🅿️จองที่จอดรถโรงพยาบาลพญาไท บ่อวิน',
      from: 'asdet_mak@phyathai.com', to: 'asdet_mak@phyathai.com', dtIso: '2026-10-14 13:24:29',
      dtMs: Date.parse('2026-10-14T13:24:29+07:00'),
      body: 'duplicate message-id should be ignored'
    },
    {
      filename: 'p1_res.eml', messageId: '<p1r>', subject: 'แจ้งผลอนุมัติจองช่องจอดรถ',
      from: 'asdet_mak@phyathai.com', to: 'natcha@phyathai.com', dtIso: '2026-10-14 14:00:00',
      dtMs: Date.parse('2026-10-14T14:00:00+07:00'),
      body: 'เรียน คุณ นัชชา หงษาชาติ\nคำขอของคุณได้รับการอนุมัติเรียบร้อยแล้ว ✅\nโซนพื้นที่จอดรถ 🚗 :\nผู้อนุมัติ : อัศม์เดช มัฆวาฬ'
    },
    {
      filename: 'a1_rej.eml', messageId: '<a1r>', subject: 'แจ้งขอรหัสเข้าประตู Access Control',
      from: 'asdet_mak@phyathai.com', to: 'napatsawa_sod@phyathai.com', dtIso: '2026-11-26 08:42:00',
      dtMs: Date.parse('2026-11-26T08:42:00+07:00'),
      body: 'เรียน คุณ นภัสวรรณ โสดากุล\nคำขอของคุณไม่ผ่านการอนุมัติ ❌\n❌ Rejected\nอัศม์เดช มัฆวาฬ\nหัวหน้าหน่วยรักษาความปลอดภัย\nหมายเหตุ : ขอรหัสซ้ำ ครับ'
    },
    {
      filename: 'c1_ok.eml', messageId: '<c1>', subject: 'แจ้งผลอนุมัติขอข้อมูลกล้อง CCTV',
      from: 'asdet_mak@phyathai.com', to: 'jirapinya_kha@phyathai.com', dtIso: '2026-11-16 14:01:11',
      dtMs: Date.parse('2026-11-16T14:01:11+07:00'),
      body: 'ชื่อ : จิรภิญญา คำยันต์\nวันที่ : 2026-11-16\nบริเวณ : หน้าคลินิก\nคำขอผ่านการอนุมัติครบเรียบร้อยครับ✅\n✅ Approve\nคุณอัศม์เดช มัฆวาฬ\nหัวหน้าหน่วยรักษาความปลอดภัย\nหมายเหตุ :\n✅ Approve\nพว.สุจิตรา เทอดธีระกุล\nผู้อำนวยการฝ่ายปฏิบัติการและบริหารธุรกิจ'
    },
    {
      filename: 'c1_bnc.eml', messageId: '<c1b>', subject: 'Undeliverable: แจ้งผลอนุมัติขอข้อมูลกล้อง CCTV',
      from: 'MicrosoftOutlook@phyathai.com', to: 'asdet_mak@phyathai.com', dtIso: '2026-11-16 14:02:00',
      dtMs: Date.parse('2026-11-16T14:02:00+07:00'),
      body: 'Delivery has failed to jirapinya_kha@phyathai.con'
    },
    {
      filename: 'noise.eml', messageId: '<noise>', subject: 'รายงานการประชุม SEC 12-2569',
      from: 'someone@phyathai.com', to: 'all@phyathai.com', dtIso: '2026-11-16 15:00:00',
      dtMs: Date.parse('2026-11-16T15:00:00+07:00'),
      body: 'meeting agenda'
    }
  ];

  const res = R.reconcileRequests([...parkRows.rows, ...accRows.rows, ...cctvRows.rows], emails);
  assert.strictEqual(res.totalUniqueEmails, 6);
  assert.strictEqual(res.otherEmails.length, 1);
  assert.strictEqual(res.unmatchedTopicEmails.length, 0);

  const pCase = res.cases.find(c => c.topic === 'parking');
  assert.strictEqual(pCase.emailCount, 2);
  assert.strictEqual(pCase.status, 'approved');

  const aCase = res.cases.find(c => c.topic === 'acc');
  assert.strictEqual(aCase.status, 'rejected');
  assert.strictEqual(aCase.rejectNote, 'ขอรหัสซ้ำ ครับ');

  const cCase = res.cases.find(c => c.topic === 'cctv');
  assert.strictEqual(cCase.status, 'approved');
  assert.strictEqual(cCase.hasBounce, true);
  assert.strictEqual(cCase.steps.length, 2);

  /* Comparison Excel workbook builds all sheets cleanly */
  const wb = new ExcelJS.Workbook();
  const sheet = (name, head, rows, widths) => {
    const ws = wb.addWorksheet(name);
    ws.columns = head.map((h, i) => ({ header: h, width: widths[i] || 16 }));
    rows.forEach(r => ws.addRow(r));
    return ws;
  };
  const written = R.buildComparisonWorkbook({ sheet, data: res, inWindowOnly: false });
  assert.strictEqual(written, 3);
  assert.deepStrictEqual(wb.worksheets.map(w => w.name), ['สรุปภาพรวม', '1. จองที่จอดรถ', '2. Access Control', '3. ขอข้อมูล CCTV']);
});

test('parseTeamsCsv converts Microsoft Teams Approvals CSV rows and reconciles with MS Forms', () => {
  const csv = [
    '\uFEFFTitle,Details,File,Status,Stage,Source,Create at,Sent by,Sent to,Custom reponses',
    '"🅿️ขออนุมัติจองที่จอดรถโรงพยาบาลพญาไท บ่อวิน","ผู้จอง 👤 เบญจมาท มิตรเดช\n👤 ชื่อ : สุกัญญา แจ่มสว่าง\n📅 วันที่จอง : 2026-03-30\n🚘 ทะเบียนรถ : 6ขบ8514 กทม.",,Approved,"Asdet Makkvan | 3/29/2026 1:30:12 PM | Approve | Comment: ด้านหน้าครับ",,3/29/2026 5:43:59 PM,Asdet Makkvan,Asdet Makkvan,'
  ].join('\r\n');
  const emails = R.parseTeamsCsv(csv, 'approvals.csv');
  assert.strictEqual(emails.length, 1);
  assert.strictEqual(emails[0].dtIso, '2026-03-29 17:43:59');
  const forms = R.parseFormRows([
    ['ID', 'Start time', 'Completion time', 'Email', 'Name', 'ชื่อ-สกุล', 'ตำแหน่ง', 'แผนก', 'อีเมล', 'ชื่อ - สกุล  ผู้เข้ามาใช้บริการ ', 'วันที่จองที่จอดรถ', 'จำนวนช่องที่จอง', 'ป้ายทะเบียน', 'ยี่ห้อ', 'ลักษณะรถ', 'สีของรถ', 'เวลาที่มาถึง', 'เวลาออกจาก', 'สาเหตุที่เข้ามาใช้บริการ'],
    [25, '2026-03-29 17:40:00', '2026-03-29 17:43:00', 'anonymous', '', 'เบญจมาท มิตรเดช', 'หน.', 'VIP', '', 'สุกัญญา แจ่มสว่าง', '2026-03-30', 1, '6ขบ8514 กทม.', 'Yaris', 'เก๋ง', 'ขาว', '11.00', '12.00', 'กายภาพ']
  ]).rows;
  const res = R.reconcileRequests(forms, emails);
  assert.strictEqual(res.cases.length, 1);
  assert.strictEqual(res.cases[0].emailCount, 1);
  assert.strictEqual(res.cases[0].status, 'approved');
});
