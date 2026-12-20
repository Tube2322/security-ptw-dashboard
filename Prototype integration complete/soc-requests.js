/* MS Forms + Email Reconciliation ("เปรียบเทียบฟอร์ม-อีเมล") for 3 security request workflows:
   1. parking — จองที่จอดรถ โรงพยาบาลพญาไท บ่อวิน
   2. acc     — ขออนุมัติ เพิ่ม/ลบ รหัสเข้าประตู Access Control
   3. cctv    — ขอข้อมูลจากกล้องวงจรปิด CCTV Request form

   Pure browser + Node module: unpacks .zip (.eml), decodes MIME headers/bodies (RFC 2047, Base64,
   Quoted-Printable, UTF-8 / TIS-620 / Windows-874), parses MS Forms Excel rows, matches email
   lifecycles 1-to-N to form submissions, and exports an ExcelJS comparison workbook. */
(function (root) {
  const TOPICS = [
    { id: 'parking', code: 'PK', label: 'จองที่จอดรถ', fullLabel: 'จองที่จอดรถ โรงพยาบาลพญาไท บ่อวิน', color: '#2b6cb0' },
    { id: 'acc', code: 'AC', label: 'Access Control', fullLabel: 'ขออนุมัติ เพิ่ม/ลบ รหัสเข้าประตู Access Control', color: '#805ad5' },
    { id: 'cctv', code: 'CT', label: 'ขอข้อมูล CCTV', fullLabel: 'ขอข้อมูลจากกล้องวงจรปิด CCTV Request form', color: '#2c7a7b' }
  ];
  const TOPIC_MAP = {};
  TOPICS.forEach(t => { TOPIC_MAP[t.id] = t; });

  const TH_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
  const BKK_OFFSET_MS = 7 * 3600000;

  /* Convert a UTC epoch ms timestamp into Bangkok wall-clock string 'YYYY-MM-DD HH:mm:ss' */
  function fmtBkkIso(ms) {
    if (!Number.isFinite(ms)) return '';
    return new Date(ms + BKK_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
  }

  function fmtThaiMonth(ym) {
    const m = /^(\d{4})-(\d{2})/.exec(String(ym || ''));
    if (!m) return String(ym || '-');
    return TH_MONTHS[Number(m[2]) - 1] + ' ' + (Number(m[1]) + 543);
  }

  function fmtThaiDateTime(isoStr) {
    if (!isoStr) return '';
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(String(isoStr));
    if (!m) return String(isoStr);
    const d = Number(m[3]), mo = Number(m[2]), y = Number(m[1]) + 543;
    const base = d + ' ' + TH_MONTHS[mo - 1] + ' ' + y;
    return m[4] ? base + ' ' + m[4] + ':' + m[5] : base;
  }

  /* Parse Excel cell value (Date / Excel serial number / ISO string) into Bangkok wall-clock ISO & UTC epoch ms */
  function parseFormTimestamp(val) {
    if (val == null || val === '') return { iso: '', date: '', ms: NaN };
    if (val instanceof Date && !isNaN(val.getTime())) {
      /* ExcelJS returns naive spreadsheet timestamps as UTC Dates with the wall-clock digits */
      const iso = val.toISOString().slice(0, 19).replace('T', ' ');
      const ms = Date.parse(iso.replace(' ', 'T') + '+07:00');
      return { iso, date: iso.slice(0, 10), ms };
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      const utcMs = Math.round((val - 25569) * 86400000);
      const iso = new Date(utcMs).toISOString().slice(0, 19).replace('T', ' ');
      const ms = Date.parse(iso.replace(' ', 'T') + '+07:00');
      return { iso, date: iso.slice(0, 10), ms };
    }
    const s = String(val).trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
    if (m) {
      const iso = m[1] + '-' + m[2] + '-' + m[3] + (m[4] ? ' ' + m[4] + ':' + m[5] + ':' + (m[6] || '00') : '');
      const ms = Date.parse(iso.slice(0, 10) + 'T' + (m[4] ? iso.slice(11) : '00:00:00') + '+07:00');
      return { iso, date: iso.slice(0, 10), ms };
    }
    const parsed = Date.parse(s);
    if (!isNaN(parsed)) return { iso: fmtBkkIso(parsed), date: fmtBkkIso(parsed).slice(0, 10), ms: parsed };
    return { iso: s, date: '', ms: NaN };
  }

  function cleanStr(v) { return String(v == null ? '' : v).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(); }

  /* Normalize Thai names, car plates, and labels for resilient comparison */
  function normKey(s) {
    let x = cleanStr(s).toLowerCase();
    x = x.replace(/^(คุณ|นายแพทย์|แพทย์หญิง|นพ\.|พญ\.|พว\.|ทพ\.|ทพญ\.|ภก\.|ภญ\.|นางสาว|นาย|นาง|น\.ส\.)\s*/g, '');
    return x.replace(/[\s\-_./():;,]+/g, '');
  }

  function normPlate(s) {
    return normKey(s).replace(/(กรุงเทพมหานคร|กรุงเทพฯ|กรุงเทพ|กทม|ชลบุรี|ระยอง|ฉะเชิงเทรา|สมุทรปราการ|ปทุมธานี|นนทบุรี|นครราชสีมา|ศรีษะเกษ|ศรีสะเกษ|จังหวัด.*)/g, '');
  }

  /* ---------- Charset & MIME Decoders ---------- */
  function decodeBytes(u8, charset) {
    const cs = String(charset || 'utf-8').trim().toLowerCase().replace(/^["']|["']$/g, '');
    const map = { 'tis-620': 'windows-874', 'iso-8859-11': 'windows-874', 'cp874': 'windows-874', 'ascii': 'utf-8', 'us-ascii': 'utf-8' };
    const target = map[cs] || cs || 'utf-8';
    try { return new TextDecoder(target, { fatal: false }).decode(u8); }
    catch (_) {
      try { return new TextDecoder('utf-8', { fatal: false }).decode(u8); }
      catch (__) {
        let out = '';
        for (let i = 0; i < u8.length; i++) out += String.fromCharCode(u8[i]);
        return out;
      }
    }
  }

  function decodeBase64Bytes(str) {
    const clean = String(str || '').replace(/[^A-Za-z0-9+/=]/g, '');
    if (!clean) return new Uint8Array(0);
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(clean, 'base64'));
    const bin = atob(clean);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  function decodeQPBytes(str) {
    const s = String(str || '').replace(/=\r?\n/g, '');
    const out = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '=' && i + 2 < s.length && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
        out.push(parseInt(s.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        out.push(s.charCodeAt(i) & 0xff);
      }
    }
    return new Uint8Array(out);
  }

  function decodeRfc2047(raw) {
    const unfolded = String(raw || '').replace(/\r?\n[ \t]+/g, ' ').replace(/\?=\s+=\?/g, '?==?');
    return unfolded.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_, cs, enc, data) => {
      const u8 = enc.toUpperCase() === 'B' ? decodeBase64Bytes(data) : decodeQPBytes(data.replace(/_/g, ' '));
      return decodeBytes(u8, cs);
    }).trim();
  }

  function htmlToText(html) {
    let s = String(html || '');
    s = s.replace(/<(style|script|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    s = s.replace(/<!--[\s\S]*?-->/g, ' ');
    s = s.replace(/<(br|p|div|tr|li|h[1-6]|blockquote|hr)\b[^>]*>/gi, '\n');
    s = s.replace(/<[^>]+>/g, ' ');
    const ent = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };
    s = s.replace(/&(nbsp|amp|lt|gt|quot|apos|#39|#\d+|#x[0-9a-f]+);/gi, (m, k) => {
      const kl = m.toLowerCase();
      if (ent[kl]) return ent[kl];
      if (k[0] === '#') {
        const code = k[1].toLowerCase() === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return m;
    });
    return s;
  }

  function latin1Slice(u8, start, end) {
    const out = [];
    for (let i = start; i < end; i += 32768) {
      out.push(String.fromCharCode.apply(null, u8.subarray(i, Math.min(end, i + 32768))));
    }
    return out.join('');
  }

  function findHeaderBodySplit(u8) {
    for (let i = 0; i < u8.length - 1; i++) {
      if (u8[i] === 10 && u8[i + 1] === 10) return [i, i + 2];
      if (i + 3 < u8.length && u8[i] === 13 && u8[i + 1] === 10 && u8[i + 2] === 13 && u8[i + 3] === 10) return [i, i + 4];
    }
    return [u8.length, u8.length];
  }

  function parseHeaders(headerStr) {
    const lines = headerStr.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);
    const map = {};
    lines.forEach(l => {
      const idx = l.indexOf(':');
      if (idx <= 0) return;
      const k = l.slice(0, idx).trim().toLowerCase();
      const v = l.slice(idx + 1).trim();
      if (!map[k]) map[k] = v;
    });
    return map;
  }

  function parseAttr(hdr, key) {
    const m = new RegExp(key + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^;\\s]+))', 'i').exec(hdr || '');
    return m ? (m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
  }

  function extractTextFromMime(u8, depth) {
    if (depth > 5 || !u8 || !u8.length) return { plain: '', html: '' };
    const [hEnd, bStart] = findHeaderBodySplit(u8);
    const hdrs = parseHeaders(latin1Slice(u8, 0, hEnd));
    const ctRaw = hdrs['content-type'] || 'text/plain; charset=utf-8';
    const ct = ctRaw.split(';')[0].trim().toLowerCase();
    const disp = (hdrs['content-disposition'] || '').split(';')[0].trim().toLowerCase();
    if (disp === 'attachment') return { plain: '', html: '' };

    if (ct.startsWith('multipart/')) {
      const boundary = parseAttr(ctRaw, 'boundary');
      if (!boundary) return { plain: '', html: '' };
      const bodyStr = latin1Slice(u8, bStart, u8.length);
      const sep = '--' + boundary;
      const chunks = bodyStr.split(sep);
      let plain = '', html = '';
      for (let i = 1; i < chunks.length; i++) {
        let ch = chunks[i];
        if (ch.startsWith('--')) break;
        if (ch.startsWith('\r\n')) ch = ch.slice(2);
        else if (ch.startsWith('\n')) ch = ch.slice(1);
        if (ch.endsWith('\r\n')) ch = ch.slice(0, -2);
        else if (ch.endsWith('\n')) ch = ch.slice(0, -1);
        /* Quick header peek to skip binary attachments before copying bytes */
        const sub = new Uint8Array(ch.length);
        for (let j = 0; j < ch.length; j++) sub[j] = ch.charCodeAt(j) & 0xff;
        const [sh] = findHeaderBodySplit(sub);
        const shMap = parseHeaders(latin1Slice(sub, 0, sh));
        const sct = (shMap['content-type'] || 'text/plain').split(';')[0].trim().toLowerCase();
        const sdisp = (shMap['content-disposition'] || '').split(';')[0].trim().toLowerCase();
        if (sdisp === 'attachment' || (!sct.startsWith('text/') && !sct.startsWith('multipart/'))) continue;
        const res = extractTextFromMime(sub, depth + 1);
        if (res.plain && !plain) plain = res.plain;
        if (res.html && !html) html = res.html;
        if (plain && html) break;
      }
      return { plain, html };
    }

    if (!ct.startsWith('text/')) return { plain: '', html: '' };
    const charset = parseAttr(ctRaw, 'charset') || 'utf-8';
    const te = (hdrs['content-transfer-encoding'] || '').trim().toLowerCase();
    const rawStr = latin1Slice(u8, bStart, u8.length);
    let bytes;
    if (te === 'base64') bytes = decodeBase64Bytes(rawStr);
    else if (te === 'quoted-printable') bytes = decodeQPBytes(rawStr);
    else bytes = u8.subarray(bStart);

    const decoded = decodeBytes(bytes, charset);
    if (ct === 'text/html') return { plain: '', html: htmlToText(decoded) };
    return { plain: decoded, html: '' };
  }

  function parseEmlBytes(u8, filename) {
    const [hEnd] = findHeaderBodySplit(u8);
    const hdrs = parseHeaders(latin1Slice(u8, 0, hEnd));
    const subject = decodeRfc2047(hdrs['subject'] || '').replace(/\s+/g, ' ').trim();
    const from = decodeRfc2047(hdrs['from'] || '');
    const to = decodeRfc2047(hdrs['to'] || '');
    const messageId = cleanStr(hdrs['message-id'] || '');
    const dateHdr = hdrs['date'] || '';
    let dtMs = dateHdr ? Date.parse(dateHdr) : NaN;
    if (isNaN(dtMs) && filename) {
      const fm = /(\d{4}-\d{2}-\d{2})T(\d{2})[_:](\d{2})[_:](\d{2})/.exec(filename);
      if (fm) dtMs = Date.parse(fm[1] + 'T' + fm[2] + ':' + fm[3] + ':' + fm[4] + 'Z');
    }
    const { plain, html } = extractTextFromMime(u8, 0);
    const useHtml = html && (!plain || plain.indexOf('callbacks/actionableEmail') >= 0 || plain.trim().length < 30);
    const body = String(useHtml ? html : (plain || html || ''))
      .replace(/[ \t\r]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
    const dtIso = Number.isFinite(dtMs) ? fmtBkkIso(dtMs) : '';
    return {
      filename: filename || '',
      messageId,
      subject,
      from,
      to,
      dtMs: Number.isFinite(dtMs) ? dtMs : NaN,
      dtIso,
      date: dtIso.slice(0, 10),
      body
    };
  }

  /* ---------- ZIP Reader (supports method 0 STORED and method 8 DEFLATE in Browser & Node) ---------- */
  async function inflateRaw(slice) {
    if (typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('deflate-raw');
      const stream = new Blob([slice]).stream().pipeThrough(ds);
      const ab = await new Response(stream).arrayBuffer();
      return new Uint8Array(ab);
    }
    if (typeof require === 'function') {
      return new Uint8Array(require('node:zlib').inflateRawSync(slice));
    }
    throw new Error('เบราว์เซอร์ไม่รองรับการแตกไฟล์ ZIP (DecompressionStream)');
  }

  async function unzipEntries(inputBytes, matchFn, onProgress) {
    const u8 = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    const minOff = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= minOff; i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('ไฟล์ ZIP ไม่ถูกต้อง (ไม่พบ End of Central Directory)');
    const cdCount = view.getUint16(eocd + 10, true);
    let pos = view.getUint32(eocd + 16, true);
    const entries = [];
    const utf8 = new TextDecoder('utf-8', { fatal: false });
    for (let i = 0; i < cdCount && pos + 46 <= u8.length; i++) {
      if (view.getUint32(pos, true) !== 0x02014b50) break;
      const flags = view.getUint16(pos + 8, true);
      const method = view.getUint16(pos + 10, true);
      const compSize = view.getUint32(pos + 20, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const cmtLen = view.getUint16(pos + 32, true);
      const localOff = view.getUint32(pos + 42, true);
      const nameBytes = u8.subarray(pos + 46, pos + 46 + nameLen);
      const name = (flags & 0x0800) ? utf8.decode(nameBytes) : decodeBytes(nameBytes, 'utf-8');
      pos += 46 + nameLen + extraLen + cmtLen;
      if (!name.endsWith('/') && (!matchFn || matchFn(name))) {
        entries.push({ fullName: name, name: name.split('/').pop(), method, compSize, localOff });
      }
    }
    const out = [];
    for (let i = 0; i < entries.length; i++) {
      const en = entries[i];
      if (en.localOff + 30 > u8.length || view.getUint32(en.localOff, true) !== 0x04034b50) continue;
      const lnLen = view.getUint16(en.localOff + 26, true);
      const lxLen = view.getUint16(en.localOff + 28, true);
      const dataStart = en.localOff + 30 + lnLen + lxLen;
      const slice = u8.subarray(dataStart, dataStart + en.compSize);
      const raw = en.method === 0 ? slice : en.method === 8 ? await inflateRaw(slice) : null;
      if (raw) out.push({ fullName: en.fullName, name: en.name, bytes: raw });
      if (onProgress && i % 40 === 0) onProgress(i + 1, entries.length);
    }
    return out;
  }

  async function unzipEmlEntries(inputBytes, onProgress) {
    return unzipEntries(inputBytes, name => /\.eml$/i.test(name), onProgress);
  }

  /* Direct OpenXML reader for .xlsx files (handles MS Forms <x:...> tags & <lastModifiedBy> quirks) */
  function decodeXmlEntities(s) {
    const ent = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };
    return String(s || '').replace(/&(nbsp|amp|lt|gt|quot|apos|#39|#\d+|#x[0-9a-f]+);/gi, (m, k) => {
      const kl = m.toLowerCase();
      if (ent[kl]) return ent[kl];
      if (k[0] === '#') {
        const code = k[1].toLowerCase() === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return m;
    });
  }

  function colLettersToIndex(ref) {
    const m = /^([A-Z]+)/i.exec(String(ref || ''));
    if (!m) return -1;
    let n = 0;
    const s = m[1].toUpperCase();
    for (let i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
    return n - 1;
  }

  async function readXlsxRows(inputBytes) {
    const parts = await unzipEntries(inputBytes, name => /^xl\/(sharedStrings\.xml|worksheets\/sheet1\.xml)$/i.test(name));
    const byPath = {};
    parts.forEach(p => { byPath[p.fullName.toLowerCase()] = new TextDecoder('utf-8', { fatal: false }).decode(p.bytes); });
    const sstXml = byPath['xl/sharedstrings.xml'] || '';
    const shXml = byPath['xl/worksheets/sheet1.xml'] || '';
    if (!shXml) throw new Error('ไม่พบชีตข้อมูลในไฟล์ Excel');

    const sst = [];
    if (sstXml) {
      const siRe = /<(?:[a-z0-9]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?si>/gi;
      const tRe = /<(?:[a-z0-9]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?t>/gi;
      let sm;
      while ((sm = siRe.exec(sstXml))) {
        let txt = '', tm;
        tRe.lastIndex = 0;
        while ((tm = tRe.exec(sm[1]))) txt += decodeXmlEntities(tm[1]);
        sst.push(txt);
      }
    }

    const rows = [];
    const rowRe = /<(?:[a-z0-9]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?row>/gi;
    const cellRe = /<(?:[a-z0-9]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[a-z0-9]+:)?c>)/gi;
    const vRe = /<(?:[a-z0-9]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?v>/i;
    const isRe = /<(?:[a-z0-9]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?t>/gi;
    let rm;
    while ((rm = rowRe.exec(shXml))) {
      const row = [];
      let cm;
      cellRe.lastIndex = 0;
      while ((cm = cellRe.exec(rm[1]))) {
        const attrs = cm[1] || '', inner = cm[2] || '';
        const ref = parseAttr(attrs, 'r');
        const colIdx = ref ? colLettersToIndex(ref) : row.length;
        if (colIdx < 0) continue;
        const t = parseAttr(attrs, 't');
        let val = '';
        if (t === 'inlineStr') {
          isRe.lastIndex = 0;
          let im;
          while ((im = isRe.exec(inner))) val += decodeXmlEntities(im[1]);
        } else {
          const vm = vRe.exec(inner);
          if (vm) {
            const raw = decodeXmlEntities(vm[1]);
            if (t === 's') val = sst[Number(raw)] ?? '';
            else if (t === 'b') val = raw === '1';
            else if (t === 'str' || t === 'e') val = raw;
            else {
              const num = Number(raw);
              val = (raw !== '' && !isNaN(num)) ? num : raw;
            }
          }
        }
        while (row.length <= colIdx) row.push('');
        row[colIdx] = val;
      }
      if (row.some(x => x !== '')) rows.push(row);
    }
    return rows;
  }

  /* ---------- MS Forms Workbook Parser ---------- */
  function detectFormTopic(headers) {
    const joined = (headers || []).map(h => cleanStr(h)).join(' | ');
    if (joined.includes('วันที่จองที่จอดรถ') || joined.includes('ป้ายทะเบียน')) return 'parking';
    if (joined.includes('ประตูที่ต้องการใช้รหัส') || joined.includes('วัตถุประสงค์ เพิ่ม หรือ ลบ')) return 'acc';
    if (joined.includes('กล้องโทรทัศน์วงจรปิด') || joined.includes('บริเวรที่เกิดเหตุ') || joined.includes('บริเวณที่เกิดเหตุ')) return 'cctv';
    return '';
  }

  function findCol(headers, pred) {
    for (let i = 0; i < headers.length; i++) {
      if (pred(cleanStr(headers[i]), i)) return i;
    }
    return -1;
  }

  function parseFormRows(rows) {
    if (!rows || rows.length < 2) return { topic: '', rows: [] };
    const hdr = rows[0].map(h => cleanStr(h));
    const topic = detectFormTopic(hdr);
    if (!topic) return { topic: '', rows: [] };

    const cId = findCol(hdr, h => h === 'ID');
    const cStart = findCol(hdr, h => h === 'Start time');
    const cComp = findCol(hdr, h => h === 'Completion time');
    const cAccEmail = findCol(hdr, h => h === 'Email');
    const cAccName = findCol(hdr, h => h === 'Name');
    const out = [];

    const val = (r, idx) => (idx >= 0 && idx < r.length ? cleanStr(r[idx]) : '');

    if (topic === 'parking') {
      const cName = findCol(hdr, h => h.includes('ชื่อ-สกุล') && !h.includes('ผู้เข้ามา'));
      const cPos = findCol(hdr, h => h.includes('ตำแหน่ง'));
      const cDept = findCol(hdr, h => h.includes('แผนก'));
      const cEmail = findCol(hdr, h => h === 'อีเมล');
      const cVis = findCol(hdr, h => h.includes('ผู้เข้ามาใช้บริการ'));
      const cDate = findCol(hdr, h => h.includes('วันที่จองที่จอดรถ'));
      const cSlots = findCol(hdr, h => h.includes('จำนวนช่อง'));
      const cPlate = findCol(hdr, h => h.includes('ป้ายทะเบียน'));
      const cBrand = findCol(hdr, h => h.includes('ยี่ห้อ'));
      const cType = findCol(hdr, h => h.includes('ลักษณะรถ'));
      const cColor = findCol(hdr, h => h.includes('สีของรถ'));
      const cIn = findCol(hdr, h => h.includes('เวลาที่มาถึง'));
      const cOut = findCol(hdr, h => h.includes('เวลาออกจาก'));
      const cReason = findCol(hdr, h => h.includes('สาเหตุ'));
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i]; if (!r || r[cId] == null || r[cId] === '') continue;
        const comp = parseFormTimestamp(r[cComp]);
        const bk = parseFormTimestamp(r[cDate]);
        out.push({
          topic: 'parking',
          id: Number(r[cId]) || String(r[cId]),
          startIso: parseFormTimestamp(r[cStart]).iso,
          completedIso: comp.iso,
          completedMs: comp.ms,
          completedDate: comp.date,
          reqName: val(r, cName) || val(r, cAccName),
          reqEmail: (val(r, cEmail) || (val(r, cAccEmail) !== 'anonymous' ? val(r, cAccEmail) : '')).toLowerCase(),
          dept: val(r, cDept),
          position: val(r, cPos),
          targetDate: bk.date,
          visitor: val(r, cVis),
          slots: val(r, cSlots),
          plate: val(r, cPlate),
          brand: val(r, cBrand),
          carType: val(r, cType),
          color: val(r, cColor),
          timeRange: [val(r, cIn), val(r, cOut)].filter(Boolean).join(' – '),
          reason: val(r, cReason)
        });
      }
    } else if (topic === 'acc') {
      const cEmail = findCol(hdr, h => h === 'อีเมล');
      const cDate = findCol(hdr, h => h === 'วันที่ขอ');
      const cName = findCol(hdr, h => h.startsWith('ชื่อ - สกุล') && !h.includes('เกิน') && !h.includes('ผู้จัดการ'));
      const cEmp = findCol(hdr, h => h.includes('รหัสพนักงาน'));
      const cPhoneDept = findCol(hdr, h => h.includes('เบอร์โทรศัพท์ / มือถือ'));
      const cDoors = findCol(hdr, h => h.includes('ประตูที่ต้องการใช้รหัส'));
      const cAct = findCol(hdr, h => h.includes('วัตถุประสงค์ เพิ่ม'));
      const cReason = findCol(hdr, h => h.startsWith('เหตุผล'));
      const cCount = findCol(hdr, h => h.includes('จำนวนคน'));
      const cPeople = findCol(hdr, h => h.includes('เกิน 2 คน'));
      const cMgr = findCol(hdr, h => h.includes('ผู้จัดการแผนก'));
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i]; if (!r || r[cId] == null || r[cId] === '') continue;
        const comp = parseFormTimestamp(r[cComp]);
        const rq = parseFormTimestamp(r[cDate]);
        out.push({
          topic: 'acc',
          id: Number(r[cId]) || String(r[cId]),
          startIso: parseFormTimestamp(r[cStart]).iso,
          completedIso: comp.iso,
          completedMs: comp.ms,
          completedDate: comp.date,
          reqName: val(r, cName) || val(r, cAccName),
          reqEmail: (val(r, cEmail) || (val(r, cAccEmail) !== 'anonymous' ? val(r, cAccEmail) : '')).toLowerCase(),
          targetDate: rq.date || comp.date,
          empId: val(r, cEmp),
          phoneDept: val(r, cPhoneDept),
          doors: val(r, cDoors),
          actionType: val(r, cAct),
          reason: val(r, cReason),
          peopleCount: val(r, cCount),
          peopleList: val(r, cPeople),
          managerName: val(r, cMgr)
        });
      }
    } else if (topic === 'cctv') {
      const cEmail = findCol(hdr, h => h === 'อีเมลผู้ขอ');
      const cName = findCol(hdr, h => h.includes('ชื่อนามสกุล'));
      const cPos = findCol(hdr, h => h.includes('ตำแหน่ง'));
      const cDept = findCol(hdr, h => h.includes('แผนก / หน่วยงาน'));
      const cDate = findCol(hdr, h => h.includes('กล้องโทรทัศน์วงจรปิดในช่วงระหว่าง'));
      const cTime = findCol(hdr, h => h.includes('เวลา (Time)'));
      const cPurpose = findCol(hdr, h => h.includes('เพื่อวัตถุประสงค์'));
      const cLoc = findCol(hdr, h => h.includes('ที่เกิดเหตุ'));
      const cDet = findCol(hdr, h => h.includes('รายละเอียด'));
      const cPhone = findCol(hdr, h => h.includes('เบอร์โทรติดต่อ'));
      const cSrv = findCol(hdr, h => h.includes('ที่ต้องการขอบริการ'));
      const cCompan = findCol(hdr, h => h.includes('ผู้ติดตาม'));
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i]; if (!r || r[cId] == null || r[cId] === '') continue;
        const comp = parseFormTimestamp(r[cComp]);
        const ev = parseFormTimestamp(r[cDate]);
        out.push({
          topic: 'cctv',
          id: Number(r[cId]) || String(r[cId]),
          startIso: parseFormTimestamp(r[cStart]).iso,
          completedIso: comp.iso,
          completedMs: comp.ms,
          completedDate: comp.date,
          reqName: val(r, cName) || val(r, cAccName),
          reqEmail: (val(r, cEmail) || (val(r, cAccEmail) !== 'anonymous' ? val(r, cAccEmail) : '')).toLowerCase(),
          position: val(r, cPos),
          dept: val(r, cDept),
          targetDate: ev.date,
          timeRange: val(r, cTime),
          purpose: val(r, cPurpose),
          location: val(r, cLoc),
          details: val(r, cDet),
          phone: val(r, cPhone),
          serviceType: val(r, cSrv),
          companion: val(r, cCompan)
        });
      }
    }
    return { topic, rows: out };
  }

  /* ---------- Email Classification & Field Extraction ---------- */
  function extractEmailField(body, regex) {
    const m = regex.exec(body || '');
    return m ? cleanStr(m[1]) : '';
  }

  function extractApprovalSteps(body) {
    const lines = String(body || '').split(/\n/).map(l => cleanStr(l)).filter(Boolean);
    const steps = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      let st = '';
      if (/^✅/.test(l) || /^Approve$/i.test(l)) st = 'approved';
      else if (/^❌/.test(l) || /^Reject(ed)?$/i.test(l)) st = 'rejected';
      else if (/^⏳/.test(l) || /^รออนุมัติ/.test(l)) st = 'pending';
      if (!st) continue;

      let approver = '', role = '', note = '';
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
        const nx = lines[j];
        if (/^[✅❌⏳]/.test(nx) || /^(Approve|Reject|รออนุมัติ)/i.test(nx) || nx.startsWith('หน่วยรักษาความปลอดภัย') || nx.startsWith('ขอบคุณ')) break;
        if (/^หมายเหตุ\s*[:：]/.test(nx)) {
          note = cleanStr(nx.replace(/^หมายเหตุ\s*[:：]\s*/, ''));
          break;
        }
        if (/^(หัวหน้า|ผู้จัดการ|ผู้อำนวยการ)/.test(nx)) role = nx;
        else if (!approver && nx.length < 70 && !nx.includes(':')) approver = nx;
      }
      if (approver || role) {
        steps.push({ status: st, approver, role, note });
      }
    }
    /* Parking single-step result format */
    if (!steps.length && /คำขอของคุณได้รับการอนุมัติเรียบร้อยแล้ว/.test(body || '')) {
      const ap = extractEmailField(body, /ผู้อนุมัติ\s*[:：]\s*([^\n]+)/);
      steps.push({ status: 'approved', approver: ap, role: 'หัวหน้าหน่วยรักษาความปลอดภัย', note: '' });
    }
    return steps;
  }

  function classifyEmail(eml) {
    const s = eml.subject || '';
    const b = eml.body || '';
    let topic = 'other', kind = 'other';

    if (/^Undeliverable:/i.test(s)) {
      kind = 'undeliverable';
      if (/Access Control/i.test(s)) topic = 'acc';
      else if (/CCTV/i.test(s)) topic = 'cctv';
      else if (/จอง/.test(s)) topic = 'parking';
    } else if (/flow\(s\) have failed|flow is not running/i.test(s)) {
      topic = 'flow_error';
      kind = 'flow_error';
    } else if (/ขั้นตอน|ยังมีปัญหา|\bJD\b|JOB DESCRIPTION|Document Code/i.test(s)) {
      topic = 'other';
    } else if (/จองที่จอดรถ|จองช่องจอดรถ/.test(s)) {
      topic = 'parking';
      if (/^ตอบกลับ\s*[:：]/.test(s)) kind = 'reply';
      else if (/ขออนุมัติจอง/.test(s)) kind = 'approval_req';
      else if (/แจ้งผลอนุมัติจองช่องจอดรถ/.test(s)) kind = 'result';
      else kind = 'notify';
    } else if (/Access Control/i.test(s)) {
      topic = 'acc';
      if (/แจ้งขออนุมัติ/.test(s)) kind = 'approval_req';
      else if (/แจ้งผลอนุมัติ|เพิ่ม\/ลบ|แจ้งขอรหัสเข้าประตู/.test(s)) kind = 'result';
      else kind = 'notify';
    } else if (/CCTV/i.test(s)) {
      topic = 'cctv';
      if (/Approve|Rejected|⏳|รออนุมัติ|อนุมัติครบ|ไม่ผ่าน/i.test(b)) kind = 'result';
      else kind = 'notify';
    }

    const steps = (topic === 'parking' || topic === 'acc' || topic === 'cctv') ? extractApprovalSteps(b) : [];
    let outcome = 'info';
    if (kind === 'undeliverable') outcome = 'undeliverable';
    else if (/ไม่ผ่านการอนุมัติ|❌|Rejected/i.test(b)) outcome = 'rejected';
    else if (/คำขอของคุณได้รับการอนุมัติเรียบร้อยแล้ว|คำขอของคุณผ่านการอนุมัติ|คำขอผ่านการอนุมัติครบ/.test(b)) outcome = 'approved';
    else if (steps.length && steps.every(x => x.status === 'approved')) outcome = 'approved';
    else if (steps.some(x => x.status === 'rejected')) outcome = 'rejected';
    else if (steps.some(x => x.status === 'pending')) outcome = 'pending';

    const recipientGreeting = extractEmailField(b, /เรียน\s*คุณ\s*([^\n]+)/);
    const failedTo = kind === 'undeliverable' ? extractEmailField(b, /([A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,})/) : '';

    let extracted = { recipientGreeting, failedTo };
    if (topic === 'parking') {
      const mReq = /ผู้จอง\s*👤\s*([^👔\n]+)/.exec(b);
      const rawZone = extractEmailField(b, /โซนพื้นที่จอดรถ\s*🚗?\s*[:：]\s*([^\n]*)/);
      extracted = Object.assign(extracted, {
        reqName: mReq ? cleanStr(mReq[1]) : '',
        visitor: extractEmailField(b, /👤\s*ชื่อ\s*[:：]\s*([^\n]+)/),
        targetDate: extractEmailField(b, /📅\s*วันที่จอง\s*[:：]\s*(\d{4}-\d{2}-\d{2})/),
        plate: extractEmailField(b, /🚘\s*ทะเบียนรถ\s*[:：]\s*([^\n]+)/),
        zone: /^ผู้อนุมัติ/.test(rawZone) ? '' : rawZone
      });
    } else if (topic === 'acc') {
      let rawName = extractEmailField(b, /ชื่อ\s*[:：]\s*([^\n]+)/);
      if (rawName.includes('รหัสพนักงาน')) rawName = cleanStr(rawName.split('รหัสพนักงาน')[0]);
      extracted = Object.assign(extracted, {
        targetDate: extractEmailField(b, /วันที่ขอ\s*[:：]\s*(\d{4}-\d{2}-\d{2})/),
        reqName: rawName,
        empId: extractEmailField(b, /รหัสพนักงาน\s*[:：]\s*(\S+)/),
        doors: extractEmailField(b, /ประตูที่ต้องการใช้รหัส\s*[:：]\s*([^\n]+)/),
        reason: extractEmailField(b, /เหตุผล\s*[:：]\s*([^\n]+)/)
      });
    } else if (topic === 'cctv') {
      extracted = Object.assign(extracted, {
        reqName: extractEmailField(b, /ชื่อ\s*[:：]\s*([^\n]+)/),
        targetDate: extractEmailField(b, /วันที่\s*[:：]\s*(\d{4}-\d{2}-\d{2})/),
        timeRange: extractEmailField(b, /เวลา\s*[:：]\s*([^\n]+)/),
        location: extractEmailField(b, /บริเวณ\s*[:：]\s*([^\n]+)/),
        details: extractEmailField(b, /รายละเอียด\s*[:：]\s*([^\n]+)/)
      });
    }
    return Object.assign({}, eml, { topic, kind, steps, outcome, extracted });
  }

  /* ---------- Form <-> Email Reconciliation ---------- */
  function namesMatch(a, b) {
    const na = normKey(a), nb = normKey(b);
    return !!(na && nb && (na === nb || (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na)))));
  }

  function extractAddrs(s) {
    return (String(s || '').toLowerCase().match(/[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/g) || []);
  }

  function scoreRichEmail(form, em) {
    if (!Number.isFinite(form.completedMs) || !Number.isFinite(em.dtMs)) return -1;
    const diffMs = em.dtMs - form.completedMs;
    const maxDays = form.topic === 'cctv' ? 30 : form.topic === 'acc' ? 14 : 7;
    if (diffMs < -15 * 60000 || diffMs > maxDays * 86400000) return -1;

    const ex = em.extracted || {};
    let score = 0;

    if (form.targetDate && ex.targetDate) {
      if (form.targetDate === ex.targetDate) score += 40;
      else return -1; /* Explicit different date never matches */
    }

    if (form.topic === 'parking') {
      if (!ex.targetDate && !ex.plate && !ex.visitor) return -1;
      const fp = normPlate(form.plate), ep = normPlate(ex.plate);
      if (fp && ep) {
        if (fp === ep || fp.includes(ep) || ep.includes(fp)) score += 50;
        else score -= 35;
      }
      if (namesMatch(form.visitor, ex.visitor)) score += 40;
      if (namesMatch(form.reqName, ex.reqName)) score += 20;
    } else if (form.topic === 'acc') {
      if (!ex.targetDate && !ex.reqName && !ex.empId) return -1;
      if (namesMatch(form.reqName, ex.reqName)) score += 45;
      if (form.empId && ex.empId && cleanStr(form.empId).replace(/\D/g, '') === cleanStr(ex.empId).replace(/\D/g, '')) score += 35;
      if (form.doors && ex.doors && (normKey(form.doors).includes(normKey(ex.doors)) || normKey(ex.doors).includes(normKey(form.doors)))) score += 25;
      if (form.reason && ex.reason && normKey(form.reason) === normKey(ex.reason)) score += 15;
    } else if (form.topic === 'cctv') {
      if (!ex.targetDate && !ex.reqName && !ex.location) return -1;
      if (namesMatch(form.reqName, ex.reqName)) score += 45;
      if (form.location && ex.location && (normKey(form.location).includes(normKey(ex.location)) || normKey(ex.location).includes(normKey(form.location)))) score += 30;
      if (form.timeRange && ex.timeRange && normKey(form.timeRange) === normKey(ex.timeRange)) score += 20;
      if (form.details && ex.details && normKey(form.details).slice(0, 20) === normKey(ex.details).slice(0, 20)) score += 20;
    }

    const addrs = extractAddrs(em.to + ' ' + em.from);
    if (form.reqEmail && addrs.includes(form.reqEmail)) score += 20;
    if (score < 50) return -1;
    /* Slightly favor closer timestamps to break same-person multiple-submission ties */
    const dayBonus = Math.max(0, 10 - Math.abs(diffMs) / 86400000);
    return score + dayBonus;
  }

  function reconcileRequests(formsList, rawEmails) {
    /* 1. Deduplicate emails by Message-ID (or fallback signature) */
    const seen = new Set();
    const emails = [];
    (rawEmails || []).forEach(raw => {
      const key = raw.messageId || (raw.subject + '|' + raw.dtIso + '|' + raw.from + '|' + (raw.body || '').slice(0, 60));
      if (seen.has(key)) return;
      seen.add(key);
      emails.push(classifyEmail(raw));
    });
    emails.sort((a, b) => (a.dtMs || 0) - (b.dtMs || 0));

    /* Deduplicate forms by topic+id and sort newest first */
    const fSeen = new Set();
    const forms = [];
    (formsList || []).forEach(f => {
      const k = f.topic + ':' + f.id;
      if (fSeen.has(k)) return;
      fSeen.add(k);
      forms.push(Object.assign({}, f, { emails: [] }));
    });
    forms.sort((a, b) => (b.completedMs || 0) - (a.completedMs || 0));

    const byTopic = { parking: [], acc: [], cctv: [] };
    forms.forEach(f => { if (byTopic[f.topic]) byTopic[f.topic].push(f); });

    const topicRanges = {};
    ['parking', 'acc', 'cctv'].forEach(tp => {
      const ts = emails.filter(e => e.topic === tp && Number.isFinite(e.dtMs)).map(e => e.dtMs);
      topicRanges[tp] = ts.length ? { minMs: Math.min(...ts) - 2 * 3600000, maxMs: Math.max(...ts) + 2 * 3600000, count: ts.length } : null;
    });
    const allTopicTs = emails.filter(e => (e.topic === 'parking' || e.topic === 'acc' || e.topic === 'cctv') && Number.isFinite(e.dtMs)).map(e => e.dtMs);
    const globalRange = allTopicTs.length ? { minMs: Math.min(...allTopicTs) - 2 * 3600000, maxMs: Math.max(...allTopicTs) + 2 * 3600000 } : null;

    const matchedEmailIdx = new Set();
    /* Pass 1: Match rich emails (notify, approval_req, structured result) */
    emails.forEach((em, idx) => {
      if (!byTopic[em.topic] || em.kind === 'undeliverable' || em.kind === 'reply') return;
      if (em.topic === 'parking' && em.kind === 'result') return; /* handled in Pass 2 */
      let bestF = null, bestScore = 0;
      byTopic[em.topic].forEach(f => {
        const sc = scoreRichEmail(f, em);
        if (sc > bestScore) { bestScore = sc; bestF = f; }
      });
      if (bestF) {
        bestF.emails.push(em);
        matchedEmailIdx.add(idx);
      }
    });

    /* Pass 2: Match short result emails (parking), replies, and undeliverable bounces in chronological order */
    emails.forEach((em, idx) => {
      if (matchedEmailIdx.has(idx) || !byTopic[em.topic] || !Number.isFinite(em.dtMs)) return;
      const ex = em.extracted || {};
      const addrs = extractAddrs(em.to + ' ' + em.from);
      const failLocal = ex.failedTo ? ex.failedTo.split('@')[0].toLowerCase() : '';
      const cands = byTopic[em.topic].filter(f => {
        if (!Number.isFinite(f.completedMs)) return false;
        const diff = em.dtMs - f.completedMs;
        if (diff < -10 * 60000 || diff > 14 * 86400000) return false;
        if (em.kind === 'undeliverable') {
          const fLocal = f.reqEmail ? f.reqEmail.split('@')[0] : '';
          return (fLocal && failLocal && (fLocal === failLocal || fLocal.slice(0, 8) === failLocal.slice(0, 8))) ||
            (f.reqEmail && (em.body || '').toLowerCase().includes(f.reqEmail));
        }
        const emailMatch = f.reqEmail && addrs.includes(f.reqEmail);
        const nameMatch = namesMatch(f.reqName, ex.recipientGreeting);
        return emailMatch || nameMatch;
      });
      if (!cands.length) return;
      /* Prefer a candidate that doesn't already have this email kind yet, closest preceding completion time */
      cands.sort((a, b) => {
        const aHas = a.emails.some(x => x.kind === em.kind) ? 1 : 0;
        const bHas = b.emails.some(x => x.kind === em.kind) ? 1 : 0;
        if (aHas !== bHas) return aHas - bHas;
        return Math.abs(em.dtMs - a.completedMs) - Math.abs(em.dtMs - b.completedMs);
      });
      cands[0].emails.push(em);
      matchedEmailIdx.add(idx);
    });

    /* Finalize per-request rollup */
    const cases = forms.map(f => {
      f.emails.sort((a, b) => (a.dtMs || 0) - (b.dtMs || 0));
      let steps = [];
      for (let i = f.emails.length - 1; i >= 0; i--) {
        if (f.emails[i].steps && f.emails[i].steps.length) {
          if (f.emails[i].steps.length > steps.length || f.emails[i].outcome === 'approved' || f.emails[i].outcome === 'rejected') {
            steps = f.emails[i].steps;
            if (f.emails[i].outcome === 'approved' || f.emails[i].outcome === 'rejected') break;
          }
        }
      }
      const hasBounce = f.emails.some(e => e.kind === 'undeliverable');
      let status = 'no_email';
      if (f.emails.length) {
        if (f.emails.some(e => e.outcome === 'rejected')) status = 'rejected';
        else if (f.emails.some(e => e.outcome === 'approved')) status = 'approved';
        else if (f.emails.some(e => e.outcome === 'pending') || steps.some(s => s.status === 'pending')) status = 'pending';
        else status = 'notified';
      }
      const rWin = topicRanges[f.topic] || globalRange;
      const inEmailWindow = !!(rWin && Number.isFinite(f.completedMs) && f.completedMs >= rWin.minMs && f.completedMs <= rWin.maxMs);
      const rejectNote = (steps.find(s => s.status === 'rejected' && s.note) || {}).note || '';
      const lastEm = f.emails.length ? f.emails[f.emails.length - 1] : null;
      return Object.assign({}, f, {
        steps,
        status,
        hasBounce,
        inEmailWindow,
        rejectNote,
        emailCount: f.emails.length,
        lastEmailIso: lastEm ? lastEm.dtIso : '',
        lastEmailSubj: lastEm ? lastEm.subject : ''
      });
    });

    const unmatchedTopicEmails = [];
    const flowErrors = [];
    const otherEmails = [];
    emails.forEach((em, idx) => {
      if (matchedEmailIdx.has(idx)) return;
      if (em.topic === 'parking' || em.topic === 'acc' || em.topic === 'cctv') unmatchedTopicEmails.push(em);
      else if (em.topic === 'flow_error') flowErrors.push(em);
      else otherEmails.push(em);
    });

    return {
      cases,
      unmatchedTopicEmails,
      flowErrors,
      otherEmails,
      totalUniqueEmails: emails.length,
      emailRange: globalRange ? { from: fmtBkkIso(globalRange.minMs + 2 * 3600000), to: fmtBkkIso(globalRange.maxMs - 2 * 3600000) } : null
    };
  }

  /* ---------- Comparison Excel Exporter ---------- */
  const STATUS_TH = {
    approved: 'อนุมัติแล้ว',
    rejected: 'ไม่อนุมัติ',
    pending: 'รออนุมัติ',
    notified: 'ส่งเมลแล้ว (รอผล)',
    no_email: 'ไม่มีอีเมลคู่'
  };
  const STEP_ICON = { approved: '✅', rejected: '❌', pending: '⏳' };

  function formatStepsSummary(c) {
    if (!c.steps || !c.steps.length) return c.emailCount ? (STATUS_TH[c.status] || '') : '';
    return c.steps.map(s => (STEP_ICON[s.status] || '') + ' ' + (s.role || s.approver || s.status) + (s.approver && s.role ? ' (' + s.approver + ')' : '') + (s.note ? ' [' + s.note + ']' : '')).join(' → ');
  }

  function buildComparisonWorkbook(opts) {
    const sheet = opts.sheet, data = opts.data || { cases: [] }, inWindowOnly = !!opts.inWindowOnly;
    const rawCases = data.cases || [];
    const cases = inWindowOnly ? rawCases.filter(c => c.inEmailWindow || c.emailCount > 0) : rawCases;
    const FONT = 'Tahoma', GRID = { style: 'thin', color: { argb: 'FFBFC5CC' } };
    const ST_FILL = {
      approved: { fill: 'FFE6F4EA', fg: 'FF1E6F43' },
      rejected: { fill: 'FFFDE8E8', fg: 'FFC53030' },
      pending: { fill: 'FFFFF4D6', fg: 'FF9C6500' },
      notified: { fill: 'FFE3F0FB', fg: 'FF2B6CB0' },
      no_email: { fill: 'FFF2F4F7', fg: 'FF6B7280' }
    };

    const styleSheet = (ws, cols, leftCols, title) => {
      ws.spliceRows(1, 0, [title]);
      ws.mergeCells(1, 1, 1, cols);
      ws.getRow(1).font = { name: FONT, bold: true, size: 13 };
      ws.getRow(1).height = 24;
      ws.getRow(1).alignment = { vertical: 'middle' };
      const hdr = ws.getRow(2);
      hdr.font = { name: FONT, bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
      hdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F6F5E' } };
      hdr.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      hdr.height = 30;
      ws.views = [{ state: 'frozen', ySplit: 2 }];
      ws.autoFilter = { from: { row: 2, column: 1 }, to: { row: 2, column: cols } };
      ws.eachRow((row, r) => {
        if (r <= 2) return;
        let maxLines = 1;
        for (let c = 1; c <= cols; c++) {
          const cell = row.getCell(c);
          const colW = Math.max(8, (ws.getColumn(c).width || 14) - 2);
          const txt = cell.value == null ? '' : String(cell.value);
          const lines = txt.split(/\r?\n/).reduce((sum, part) => sum + Math.max(1, Math.ceil(part.length / colW)), 0);
          if (lines > maxLines) maxLines = lines;
          cell.border = { top: GRID, left: GRID, bottom: GRID, right: GRID };
          if (r % 2 === 0) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7FAF9' } };
          cell.font = Object.assign({ name: FONT, size: 10 }, cell.font || {}, { name: FONT, size: 10 });
          cell.alignment = { vertical: 'middle', horizontal: leftCols.includes(c) ? 'left' : 'center', wrapText: true };
        }
        row.height = Math.max(22, Math.min(96, maxLines * 15 + 6));
      });
      ws.pageSetup = { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
    };

    /* 1. Summary sheet */
    const sumRows = TOPICS.map(tp => {
      const sub = cases.filter(c => c.topic === tp.id);
      const matched = sub.filter(c => c.emailCount > 0).length;
      const appr = sub.filter(c => c.status === 'approved').length;
      const pend = sub.filter(c => c.status === 'pending' || c.status === 'notified').length;
      const rej = sub.filter(c => c.status === 'rejected').length;
      const noEm = sub.filter(c => c.status === 'no_email').length;
      const bounce = sub.filter(c => c.hasBounce).length;
      const pct = sub.length ? Math.round(matched / sub.length * 1000) / 10 + '%' : '0%';
      return [tp.fullLabel, sub.length, matched, pct, appr, pend, rej, noEm, bounce];
    });
    const sumWs = sheet('สรุปภาพรวม',
      ['หัวข้อคำขอ', 'คำขอในฟอร์มทั้งหมด', 'จับคู่อีเมลได้', 'อัตราจับคู่', 'อนุมัติแล้ว', 'รออนุมัติ / ส่งเมลแล้ว', 'ไม่อนุมัติ', 'ยังไม่พบอีเมลคู่', 'เมลตีกลับ'],
      sumRows, [42, 18, 16, 12, 13, 20, 12, 16, 12]);
    styleSheet(sumWs, 9, [1], 'รายงานเปรียบเทียบคำขอ MS Forms กับอีเมลอนุมัติ (3 หัวข้อ)' + (inWindowOnly ? ' · เฉพาะช่วงที่มีอีเมล' : ''));

    /* Monthly breakdown of matched pairs inside summary sheet */
    const matchedCases = cases.filter(c => c.emailCount > 0);
    const mMap = {};
    matchedCases.forEach(c => {
      const ym = (c.completedDate || '').slice(0, 7) || 'ไม่ระบุ';
      if (!mMap[ym]) mMap[ym] = [];
      mMap[ym].push(c);
    });
    const mKeys = Object.keys(mMap).sort();
    if (mKeys.length) {
      sumWs.addRow([]);
      const secRow = sumWs.addRow(['สรุปรายเดือน (เฉพาะคำขอที่มีอีเมลคู่ครบ)']);
      sumWs.mergeCells(secRow.number, 1, secRow.number, 9);
      secRow.font = { name: FONT, bold: true, size: 12 };
      secRow.height = 22;
      const mHdr = sumWs.addRow(['ช่วงเดือน', 'จองที่จอดรถ (คู่/เมล)', 'Access Control (คู่/เมล)', 'ขอข้อมูล CCTV (คู่/เมล)', 'รวมมีคู่ (เคส)', 'รวมอีเมล (ฉบับ)', 'อนุมัติแล้ว', 'รออนุมัติ / ส่งเมลแล้ว', 'ไม่อนุมัติ']);
      mHdr.height = 26;
      for (let col = 1; col <= 9; col++) {
        const cell = mHdr.getCell(col);
        cell.font = { name: FONT, bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F6F5E' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      }
      const addMonthlyRow = (label, list, bold) => {
        const pairStr = (tid) => {
          const sub = list.filter(c => c.topic === tid);
          return sub.length ? (sub.length + ' เคส / ' + sub.reduce((s, c) => s + c.emailCount, 0) + ' เมล') : '0';
        };
        const emSum = list.reduce((s, c) => s + c.emailCount, 0);
        const r = sumWs.addRow([
          label, pairStr('parking'), pairStr('acc'), pairStr('cctv'), list.length, emSum,
          list.filter(c => c.status === 'approved').length,
          list.filter(c => c.status === 'pending' || c.status === 'notified').length,
          list.filter(c => c.status === 'rejected').length
        ]);
        r.height = 20;
        for (let col = 1; col <= 9; col++) {
          const cell = r.getCell(col);
          cell.border = { top: GRID, left: GRID, bottom: GRID, right: GRID };
          cell.font = { name: FONT, size: 10, bold: !!bold };
          cell.alignment = { horizontal: col === 1 ? 'left' : 'center', vertical: 'middle', wrapText: true };
        }
      };
      mKeys.forEach(ym => addMonthlyRow(fmtThaiMonth(ym), mMap[ym], false));
      addMonthlyRow('รวมที่มีข้อมูลคู่ครบ', matchedCases, true);
    }

    /* 2..4 Per-topic comparison sheets */
    const paintStatusCol = (ws, list, stCol) => {
      list.forEach((c, i) => {
        const sty = ST_FILL[c.status] || ST_FILL.no_email;
        const cell = ws.getRow(3 + i).getCell(stCol);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: sty.fill } };
        cell.font = { name: FONT, size: 10, bold: true, color: { argb: sty.fg } };
      });
    };

    const pk = cases.filter(c => c.topic === 'parking');
    const pkRows = pk.map(c => [
      c.id, fmtThaiDateTime(c.completedIso), c.reqName, c.dept, c.visitor, fmtThaiDateTime(c.targetDate),
      c.plate, c.timeRange, c.emailCount > 0 ? 'จับคู่ได้ (' + c.emailCount + ' ฉบับ)' : 'ยังไม่พบอีเมล',
      STATUS_TH[c.status], fmtThaiDateTime(c.lastEmailIso), formatStepsSummary(c),
      c.hasBounce ? 'ส่งไม่ถึงผู้รับ' : '', c.emails.map(e => e.filename).join(', ')
    ]);
    const pkWs = sheet('1. จองที่จอดรถ',
      ['ID', 'วันเวลาส่งฟอร์ม', 'ผู้ขอจอง', 'แผนก', 'ผู้มาติดต่อ', 'วันที่จอง', 'ป้ายทะเบียน', 'เวลาเข้า-ออก', 'จับคู่อีเมล', 'สถานะจากอีเมล', 'เวลาอีเมลล่าสุด', 'รายละเอียดการอนุมัติ', 'หมายเหตุ/ตีกลับ', 'ไฟล์ .eml ที่คู่กัน'],
      pkRows, [8, 18, 22, 18, 22, 14, 18, 14, 17, 16, 18, 34, 18, 36]);
    styleSheet(pkWs, 14, [3, 4, 5, 7, 12, 13, 14], '1. เปรียบเทียบคำขอจองที่จอดรถ (MS Forms ↔ Email)');
    paintStatusCol(pkWs, pk, 10);

    const ac = cases.filter(c => c.topic === 'acc');
    const acRows = ac.map(c => [
      c.id, fmtThaiDateTime(c.completedIso), fmtThaiDateTime(c.targetDate), c.reqName, c.empId, c.doors,
      c.actionType, c.peopleCount, c.emailCount > 0 ? 'จับคู่ได้ (' + c.emailCount + ' ฉบับ)' : 'ยังไม่พบอีเมล',
      STATUS_TH[c.status], fmtThaiDateTime(c.lastEmailIso), formatStepsSummary(c),
      c.hasBounce ? 'ส่งไม่ถึงผู้รับ' : (c.rejectNote || ''), c.emails.map(e => e.filename).join(', ')
    ]);
    const acWs = sheet('2. Access Control',
      ['ID', 'วันเวลาส่งฟอร์ม', 'วันที่ขอ', 'ผู้ขอ', 'รหัสพนักงาน', 'ประตู/โซน', 'ประเภทคำขอ', 'จำนวนคน', 'จับคู่อีเมล', 'สถานะจากอีเมล', 'เวลาอีเมลล่าสุด', 'ขั้นตอนอนุมัติจากอีเมล', 'หมายเหตุ/ตีกลับ', 'ไฟล์ .eml ที่คู่กัน'],
      acRows, [8, 18, 14, 22, 13, 28, 20, 12, 17, 16, 18, 42, 24, 36]);
    styleSheet(acWs, 14, [4, 6, 7, 12, 13, 14], '2. เปรียบเทียบคำขอ เพิ่ม/ลบ รหัส Access Control (MS Forms ↔ Email)');
    paintStatusCol(acWs, ac, 10);

    const ct = cases.filter(c => c.topic === 'cctv');
    const ctRows = ct.map(c => [
      c.id, fmtThaiDateTime(c.completedIso), c.reqName, c.dept, fmtThaiDateTime(c.targetDate), c.timeRange,
      c.location, c.purpose, c.emailCount > 0 ? 'จับคู่ได้ (' + c.emailCount + ' ฉบับ)' : 'ยังไม่พบอีเมล',
      STATUS_TH[c.status], fmtThaiDateTime(c.lastEmailIso), formatStepsSummary(c),
      c.hasBounce ? 'ส่งไม่ถึงผู้รับ' : (c.rejectNote || ''), c.emails.map(e => e.filename).join(', ')
    ]);
    const ctWs = sheet('3. ขอข้อมูล CCTV',
      ['ID', 'วันเวลาส่งฟอร์ม', 'ผู้ขอ', 'แผนก', 'วันที่เหตุการณ์', 'เวลาเหตุการณ์', 'บริเวณ', 'วัตถุประสงค์', 'จับคู่อีเมล', 'สถานะจากอีเมล', 'เวลาอีเมลล่าสุด', 'ขั้นตอนอนุมัติจากอีเมล', 'หมายเหตุ/ตีกลับ', 'ไฟล์ .eml ที่คู่กัน'],
      ctRows, [8, 18, 22, 22, 14, 15, 22, 24, 17, 16, 18, 44, 24, 36]);
    styleSheet(ctWs, 14, [3, 4, 7, 8, 12, 13, 14], '3. เปรียบเทียบคำขอข้อมูลกล้องวงจรปิด CCTV (MS Forms ↔ Email)');
    paintStatusCol(ctWs, ct, 10);
    return cases.length;
  }

  function parseCsvRows(text) {
    const rows = []; let row = [], cur = '', inQ = false;
    const s = String(text || '').replace(/^\uFEFF/, '');
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inQ) {
        if (c === '"' && s[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') inQ = false;
        else cur += c;
      } else {
        if (c === '"') inQ = true;
        else if (c === ',') { row.push(cur); cur = ''; }
        else if (c === '\r' && s[i + 1] === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; i++; }
        else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
        else cur += c;
      }
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  function parseTeamsTimestamp(str) {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)$/i.exec(String(str || '').trim());
    if (m) {
      let hr = Number(m[4]);
      const ap = m[7].toUpperCase();
      if (ap === 'PM' && hr < 12) hr += 12;
      if (ap === 'AM' && hr === 12) hr = 0;
      const p = n => String(n).padStart(2, '0');
      const iso = m[3] + '-' + p(m[1]) + '-' + p(m[2]) + ' ' + p(hr) + ':' + m[5] + ':' + m[6];
      return { iso, date: iso.slice(0, 10), ms: Date.parse(iso.replace(' ', 'T') + '+07:00') };
    }
    return parseFormTimestamp(str);
  }

  /* Parse Microsoft Teams Approvals CSV export into standard email objects for reconcileRequests() */
  function parseTeamsCsv(csvText, filename) {
    const rows = parseCsvRows(csvText);
    if (rows.length < 2) return [];
    const hdr = rows[0].map(h => cleanStr(h).toLowerCase());
    const idx = name => hdr.indexOf(name);
    const cTitle = idx('title'), cDet = idx('details'), cStat = idx('status');
    const cStage = idx('stage'), cAt = idx('create at'), cBy = idx('sent by'), cTo = idx('sent to');
    if (cTitle < 0 || cDet < 0) return [];
    const out = [];
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      if (!r || r.length < 2 || !cleanStr(r[cTitle])) continue;
      const title = cleanStr(r[cTitle]);
      const details = String(r[cDet] || '').replace(/\r\n/g, '\n').trim();
      const status = cStat >= 0 ? cleanStr(r[cStat]) : '';
      const stage = cStage >= 0 ? cleanStr(r[cStage]) : '';
      const dt = parseTeamsTimestamp(cAt >= 0 ? r[cAt] : '');
      const sentBy = cBy >= 0 ? cleanStr(r[cBy]) : '';
      const sentTo = cTo >= 0 ? cleanStr(r[cTo]) : '';
      let stageBlock = '';
      if (stage) {
        const parts = stage.split('|').map(x => cleanStr(x));
        const apName = parts[0] || '';
        const apAct = parts[2] || status;
        const apNote = parts.slice(3).join(' | ').replace(/^Comment\s*:\s*/i, '');
        const emoji = /approve/i.test(apAct) ? '✅' : /reject/i.test(apAct) ? '❌' : '⏳';
        const actLabel = /approve/i.test(apAct) ? 'Approve' : /reject/i.test(apAct) ? 'Reject' : 'รออนุมัติ';
        stageBlock = '\n' + emoji + '\n' + actLabel + (apName ? '\n' + apName : '') + (apNote ? '\nหมายเหตุ: ' + apNote : '');
      } else if (status) {
        stageBlock = '\n' + (/approved/i.test(status) ? '✅\nApprove' : /rejected/i.test(status) ? '❌\nReject' : '⏳\nรออนุมัติ');
      }
      out.push({
        filename: filename || 'teams-approvals.csv',
        messageId: 'teams-csv:' + i + ':' + dt.iso + ':' + title.slice(0, 24),
        subject: title,
        from: sentBy,
        to: sentTo,
        dtMs: dt.ms,
        dtIso: dt.iso,
        date: dt.date,
        body: details + stageBlock
      });
    }
    return out;
  }

  const api = {
    TOPICS, TOPIC_MAP, STATUS_TH,
    fmtThaiMonth, fmtThaiDateTime, parseFormTimestamp, normKey,
    decodeRfc2047, parseEmlBytes, parseTeamsCsv, unzipEntries, unzipEmlEntries, readXlsxRows,
    detectFormTopic, parseFormRows, classifyEmail,
    reconcileRequests, buildComparisonWorkbook, formatStepsSummary
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCRequests = api;
})(typeof window !== 'undefined' ? window : globalThis);
