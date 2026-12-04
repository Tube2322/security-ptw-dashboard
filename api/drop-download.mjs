/* Same-origin streaming file download proxy for SOC Drop.
   Streams directly from private Vercel Blob (Singapore sin1) through
   https://security-ptw-dashboard.vercel.app/api/drop-download?t=<ticket>
   so hospital/corporate firewalls that block *.blob.vercel-storage.com never interrupt downloads.
   Uses Web API ReadableStream Response -> exempt from the 4.5 MB buffered response cap. */

import crypto from 'node:crypto';
import { get } from '@vercel/blob';

function verifyTicket(ticket, secret) {
  if (!ticket || !secret) return null;
  const dot = String(ticket).lastIndexOf('.');
  if (dot <= 0) return null;
  const payloadB64 = ticket.slice(0, dot);
  const sig = ticket.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const obj = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!obj || typeof obj.p !== 'string' || !obj.p.startsWith('drop/') || obj.p.includes('..')) return null;
    if (!Number.isFinite(obj.exp) || Date.now() > obj.exp) return null;
    return obj;
  } catch (_) {
    return null;
  }
}

function contentDisposition(filename) {
  const clean = String(filename || 'file').replace(/[\r\n]/g, '_');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file';
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(clean);
}

export async function GET(request) {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    return new Response('Storage not configured', { status: 503 });
  }

  const url = new URL(request.url);
  const ticket = url.searchParams.get('t') || '';
  const data = verifyTicket(ticket, token);
  if (!data) {
    return new Response('ลิงก์ดาวน์โหลดไม่ถูกต้องหรือหมดอายุ กรุณากดดาวน์โหลดใหม่อีกครั้ง', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }

  try {
    const result = await get(data.p, { access: 'private', useCache: false, token });
    if (!result || result.statusCode !== 200 || !result.stream) {
      return new Response('ไม่พบไฟล์ (อาจถูกกดจบงานและลบออกไปแล้ว)', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }

    const filename = data.n || data.p.split('/').pop() || 'file';
    const headers = new Headers({
      'Content-Type': (result.blob && result.blob.contentType) || 'application/octet-stream',
      'Content-Disposition': contentDisposition(filename),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    if (result.blob && Number.isFinite(result.blob.size)) {
      headers.set('Content-Length', String(result.blob.size));
    }

    return new Response(result.stream, { status: 200, headers });
  } catch (err) {
    console.error('[drop-download] stream error:', err && err.message ? err.message : err);
    return new Response('ดาวน์โหลดไฟล์ไม่สำเร็จ กรุณาลองใหม่อีกครั้ง', {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }
}
