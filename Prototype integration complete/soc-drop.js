/* ============================================================
   SOC Drop — Temporary Cloud Intermediary File Transfer
   window.SOCDrop
     • Workflow  : Upload (up to 1 GB) -> Receiver downloads on ANY network ->
                   Click "จบงาน (ดีดไฟล์ออก)" -> Permanently deleted from Vercel Blob immediately
     • Storage   : Private Vercel Blob (Singapore sin1), auto-TTL 24h safety net, zero DB tables
     • Realtime  : Supabase Realtime (Presence + Broadcast refresh) so uploads & job finishes
                   appear live on all open screens without refreshing
     • Works in  : Admin Console (ตั้งค่าระบบ) & standalone /drop.html
   ============================================================ */
(function (root) {
  'use strict';

  var ROOM_DIGITS = '0123456789';
  var MAX_FILE_BYTES = 1024 * 1024 * 1024; /* 1 GB per file */
  var MULTIPART_THRESHOLD = 8 * 1024 * 1024; /* > 8 MB uses multipart */
  var PART_SIZE = 8 * 1024 * 1024; /* 8 MB per part */
  var PART_CONCURRENCY = 3;
  var PART_RETRIES = 3;
  var NAME_STORAGE_KEY = 'soc.drop.name';

  /* ---------------- Pure helpers (unit-tested in Node) ---------------- */

  function sanitizeRoom(raw) {
    return String(raw == null ? '' : raw)
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '')
      .slice(0, 16);
  }

  function generateRoomCode(len) {
    var n = len || 6;
    var out = '';
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      var buf = new Uint8Array(n);
      crypto.getRandomValues(buf);
      for (var i = 0; i < n; i++) out += ROOM_DIGITS[buf[i] % ROOM_DIGITS.length];
    } else {
      for (var j = 0; j < n; j++) out += ROOM_DIGITS[Math.floor(Math.random() * ROOM_DIGITS.length)];
    }
    return out;
  }

  function channelTopic(room, allowTeam) {
    var code = sanitizeRoom(room);
    if (!code) return null;
    if (code === 'TEAM') return allowTeam ? 'soc-drop:team-v1' : null;
    if (code.length < 4) return null;
    return 'soc-drop:room-' + code;
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    if (n < 1024) return Math.round(n) + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
    return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function formatEta(remainingBytes, speedBps) {
    if (!remainingBytes || remainingBytes <= 0 || !speedBps || speedBps <= 0) return '';
    var sec = Math.ceil(remainingBytes / speedBps);
    if (sec < 60) return 'เหลือ ~' + sec + ' วิ';
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return 'เหลือ ~' + m + ' นาที' + (s ? ' ' + s + ' วิ' : '');
  }

  function formatTimeAgo(ts, nowMs) {
    var diff = Math.max(0, (nowMs || Date.now()) - (Number(ts) || 0));
    var sec = Math.floor(diff / 1000);
    if (sec < 45) return 'เมื่อสักครู่';
    var min = Math.floor(sec / 60);
    if (min < 60) return min + ' นาทีที่แล้ว';
    var hr = Math.floor(min / 60);
    return hr + ' ชม. ที่แล้ว';
  }

  function formatExpiresIn(expiresAt, nowMs) {
    var rem = Math.max(0, (Number(expiresAt) || 0) - (nowMs || Date.now()));
    var hr = Math.ceil(rem / (60 * 60 * 1000));
    if (hr <= 1) return 'ลบอัตโนมัติใน ~1 ชม.';
    return 'ลบอัตโนมัติใน ' + hr + ' ชม.';
  }

  function fileIconFor(filename) {
    var ext = String(filename || '').toLowerCase().split('.').pop();
    if (/^(mp4|mov|avi|mkv|webm|flv|dav)$/.test(ext)) return { icon: '🎬', tag: 'VIDEO' };
    if (/^(zip|rar|7z|tar|gz)$/.test(ext)) return { icon: '🗜️', tag: 'ZIP' };
    if (/^(jpg|jpeg|png|gif|webp|bmp|heic|svg)$/.test(ext)) return { icon: '🖼️', tag: 'IMG' };
    if (/^(xlsx|xls|csv)$/.test(ext)) return { icon: '📊', tag: 'EXCEL' };
    if (/^(pdf)$/.test(ext)) return { icon: '📕', tag: 'PDF' };
    if (/^(doc|docx|txt|rtf)$/.test(ext)) return { icon: '📄', tag: 'DOC' };
    return { icon: '📦', tag: (ext && ext.length <= 4 ? ext.toUpperCase() : 'FILE') };
  }

  function detectDevice(ua) {
    var s = String(ua || (typeof navigator !== 'undefined' ? navigator.userAgent : '') || '');
    var isIPad = /iPad/i.test(s) || (/Macintosh/i.test(s) && /Mobile/i.test(s));
    var isIPhone = /iPhone|iPod/i.test(s);
    var isAndroid = /Android/i.test(s);
    var isTablet = isIPad || (isAndroid && !/Mobile/i.test(s));
    var isMobile = isIPhone || (isAndroid && /Mobile/i.test(s));
    var os = isIPhone ? 'iPhone'
      : isIPad ? 'iPad'
      : isAndroid ? 'Android'
      : /Windows/i.test(s) ? 'Windows'
      : /Macintosh|Mac OS/i.test(s) ? 'macOS'
      : /Linux/i.test(s) ? 'Linux'
      : 'อุปกรณ์';
    var browser = /Edg\//i.test(s) ? 'Edge'
      : /OPR\//i.test(s) ? 'Opera'
      : /Chrome\//i.test(s) && !/Edg\//i.test(s) ? 'Chrome'
      : /Firefox\//i.test(s) ? 'Firefox'
      : /Safari\//i.test(s) && !/Chrome\//i.test(s) ? 'Safari'
      : 'Browser';
    var kind = isMobile ? 'mobile' : isTablet ? 'tablet' : 'desktop';
    return { kind: kind, icon: kind === 'desktop' ? '💻' : '📱', os: os, browser: browser, label: os + ' · ' + browser };
  }

  function buildDropUrl(baseHref, roomCode) {
    var code = sanitizeRoom(roomCode);
    if (!code || code === 'TEAM') return '';
    try {
      return new URL('/drop.html?room=' + encodeURIComponent(code), baseHref).href;
    } catch (e) {
      return './drop.html?room=' + encodeURIComponent(code);
    }
  }

  function normalizePeers(presenceState, selfId) {
    var byId = {};
    var state = presenceState || {};
    Object.keys(state).forEach(function (k) {
      var metas = state[k];
      if (!Array.isArray(metas)) return;
      metas.forEach(function (m) {
        if (!m || !m.peerId || m.peerId === selfId) return;
        byId[m.peerId] = {
          id: m.peerId,
          name: String(m.name || 'อุปกรณ์อื่น').slice(0, 40),
          icon: m.icon || '💻',
          deviceLabel: String(m.deviceLabel || '')
        };
      });
    });
    return Object.keys(byId).map(function (id) { return byId[id]; });
  }

  function groupDropFiles(files) {
    var list = Array.isArray(files) ? files : [];
    var groupMap = {};
    var groups = [];
    var ungrouped = [];
    list.forEach(function (f) {
      var title = String((f && f.group) || '').trim();
      if (!title) {
        ungrouped.push(f);
        return;
      }
      if (!groupMap[title]) {
        groupMap[title] = { title: title, files: [], totalBytes: 0, latestAt: 0 };
        groups.push(groupMap[title]);
      }
      var g = groupMap[title];
      g.files.push(f);
      g.totalBytes += Number(f.size) || 0;
      var ts = Number(f.uploadedAt) || 0;
      if (ts > g.latestAt) g.latestAt = ts;
    });
    groups.sort(function (a, b) { return b.latestAt - a.latestAt; });
    return { groups: groups, ungrouped: ungrouped };
  }

  function randomId(prefix) {
    return (prefix || 'id') + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function defaultDisplayName(email, device) {
    try {
      var saved = localStorage.getItem(NAME_STORAGE_KEY);
      if (saved && saved.trim()) return saved.trim().slice(0, 40);
    } catch (e) {}
    if (email && String(email).indexOf('@') > 0) {
      return String(email).split('@')[0].slice(0, 28);
    }
    return device.os + '-' + generateRoomCode(3);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* ---------------- Direct Vercel Blob Uploader (XHR + Multipart) ---------------- */

  function xhrRequest(method, url, headers, body, onProgress, abortRef) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      if (abortRef) {
        abortRef.xhrs.push(xhr);
        if (abortRef.aborted) { reject(new Error('ยกเลิกการอัปโหลดแล้ว')); return; }
      }
      xhr.open(method, url, true);
      Object.keys(headers || {}).forEach(function (k) {
        if (headers[k] !== undefined && headers[k] !== null) {
          xhr.setRequestHeader(k, String(headers[k]));
        }
      });
      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = function (ev) {
          if (ev.lengthComputable) onProgress(ev.loaded, ev.total);
        };
      }
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) {
          var data = null;
          try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = {}; }
          resolve(data);
        } else {
          var msg = 'อัปโหลดไม่สำเร็จ (HTTP ' + xhr.status + ')';
          try {
            var errJson = JSON.parse(xhr.responseText || '{}');
            if (errJson && errJson.error && errJson.error.message) msg = errJson.error.message;
          } catch (e) {}
          reject(new Error(msg));
        }
      };
      xhr.onerror = function () { reject(new Error('เครือข่ายขัดข้องระหว่างอัปโหลด')); };
      xhr.onabort = function () { reject(new Error('ยกเลิกการอัปโหลดแล้ว')); };
      xhr.send(body);
    });
  }

  async function uploadFileToBlob(file, tokenInfo, onProgress, abortRef) {
    if (tokenInfo && tokenInfo.provider === 'cf-kv' && tokenInfo.uploadUrl) {
      return xhrRequest('PUT', tokenInfo.uploadUrl, { 'Content-Type': file.type || 'application/octet-stream' }, file, function (loaded) {
        if (onProgress) onProgress(loaded, file.size);
      }, abortRef);
    }
    var apiUrl = tokenInfo.apiUrl || 'https://vercel.com/api/blob';
    var pathname = tokenInfo.pathname;
    var storeId = tokenInfo.storeId || '';
    var baseHeaders = {
      'authorization': 'Bearer ' + tokenInfo.clientToken,
      'x-api-version': String(tokenInfo.apiVersion || '13'),
      'x-vercel-blob-access': tokenInfo.access || 'private',
      'x-vercel-blob-store-id': storeId,
      'x-api-blob-request-id': storeId + ':' + Date.now() + ':' + Math.random().toString(16).slice(2),
      'x-api-blob-request-attempt': '0'
    };
    if (file.type) baseHeaders['x-content-type'] = file.type;

    var qs = 'pathname=' + encodeURIComponent(pathname);

    if (file.size <= MULTIPART_THRESHOLD) {
      var putHeaders = Object.assign({}, baseHeaders, { 'x-content-length': String(file.size) });
      return xhrRequest('PUT', apiUrl + '/?' + qs, putHeaders, file, function (loaded) {
        if (onProgress) onProgress(loaded, file.size);
      }, abortRef);
    }

    /* Official Vercel Blob Multipart Upload (8 MB parts, parallel workers + retry) */
    var createHeaders = Object.assign({}, baseHeaders, { 'x-mpu-action': 'create' });
    var created = await xhrRequest('POST', apiUrl + '/mpu?' + qs, createHeaders, null, null, abortRef);
    if (!created || !created.uploadId || !created.key) {
      throw new Error('เริ่มการอัปโหลดแบบแบ่งส่วนไม่สำเร็จ');
    }

    var totalParts = Math.ceil(file.size / PART_SIZE);
    var partLoaded = {};
    var completedParts = new Array(totalParts);
    var nextIdx = 0;

    function reportProgress() {
      if (!onProgress) return;
      var sum = 0;
      Object.keys(partLoaded).forEach(function (k) { sum += partLoaded[k]; });
      onProgress(Math.min(sum, file.size), file.size);
    }

    async function uploadOnePart(idx) {
      var partNumber = idx + 1;
      var start = idx * PART_SIZE;
      var end = Math.min(file.size, start + PART_SIZE);
      var slice = file.slice(start, end);
      var attempt = 0;

      while (true) {
        if (abortRef && abortRef.aborted) throw new Error('ยกเลิกการอัปโหลดแล้ว');
        attempt++;
        try {
          var partHeaders = Object.assign({}, baseHeaders, {
            'x-mpu-action': 'upload',
            'x-mpu-upload-id': created.uploadId,
            'x-mpu-key': encodeURIComponent(created.key),
            'x-mpu-part-number': String(partNumber),
            'x-content-length': String(slice.size)
          });
          var res = await xhrRequest('POST', apiUrl + '/mpu?' + qs, partHeaders, slice, function (loaded) {
            partLoaded[partNumber] = loaded;
            reportProgress();
          }, abortRef);
          partLoaded[partNumber] = slice.size;
          reportProgress();
          completedParts[idx] = { etag: res.etag, partNumber: partNumber };
          return;
        } catch (err) {
          if ((abortRef && abortRef.aborted) || attempt >= PART_RETRIES) throw err;
          partLoaded[partNumber] = 0;
          await new Promise(function (r) { setTimeout(r, 700 * attempt); });
        }
      }
    }

    var workers = [];
    var workerCount = Math.min(PART_CONCURRENCY, totalParts);
    for (var w = 0; w < workerCount; w++) {
      workers.push((async function () {
        while (nextIdx < totalParts) {
          if (abortRef && abortRef.aborted) return;
          var myIdx = nextIdx++;
          await uploadOnePart(myIdx);
        }
      })());
    }
    await Promise.all(workers);

    if (abortRef && abortRef.aborted) throw new Error('ยกเลิกการอัปโหลดแล้ว');

    var completeHeaders = Object.assign({}, baseHeaders, {
      'content-type': 'application/json',
      'x-mpu-action': 'complete',
      'x-mpu-upload-id': created.uploadId,
      'x-mpu-key': encodeURIComponent(created.key)
    });
    return xhrRequest('POST', apiUrl + '/mpu?' + qs, completeHeaders, JSON.stringify(completedParts), null, abortRef);
  }

  /* ---------------- Session Controller (API + Live Realtime Sync) ---------------- */

  function createSession(opts) {
    var sb = opts.supabase;
    var allowTeam = !!opts.allowTeam;
    var apiBase = opts.apiBase || '/api/drop';
    var device = detectDevice();
    var selfId = opts.peerId || randomId('peer');
    var displayName = (opts.name || defaultDisplayName(opts.email, device)).slice(0, 40);
    var room = sanitizeRoom(opts.room || (allowTeam ? 'TEAM' : ''));
    var destroyed = false;

    var channel = null;
    var rtStatus = 'idle'; // idle | connecting | online
    var peers = [];
    var files = [];
    var totalBytes = 0;
    var provider = 'vercel-blob';
    var maxFileBytes = MAX_FILE_BYTES;
    var loadingList = false;
    var apiError = '';
    var uploads = []; // [{ id, name, size, loaded, percent, speedBps, etaText, state, note, abortRef }]
    var busyPaths = {}; // pathname -> 'downloading' | 'finishing'
    var downloadedLocal = {}; // pathname -> downloadUrl (same-origin link for manual retry too)
    var confirmFinishPath = null;
    var messages = []; // ephemeral quick notes via broadcast
    var onState = typeof opts.onState === 'function' ? opts.onState : function () {};

    function emit() {
      if (destroyed) return;
      onState({
        selfId: selfId,
        name: displayName,
        device: device,
        room: room,
        isTeamRoom: room === 'TEAM',
        allowTeam: allowTeam,
        rtStatus: rtStatus,
        peers: peers.slice(),
        files: files.slice(),
        totalBytes: totalBytes,
        provider: provider,
        maxFileBytes: maxFileBytes,
        loadingList: loadingList,
        apiError: apiError,
        uploads: uploads.slice(),
        busyPaths: Object.assign({}, busyPaths),
        downloadedLocal: Object.assign({}, downloadedLocal),
        confirmFinishPath: confirmFinishPath,
        messages: messages.slice()
      });
    }

    async function getAuthHeaders() {
      var headers = { 'content-type': 'application/json' };
      if (sb && sb.auth && typeof sb.auth.getSession === 'function') {
        try {
          var res = await sb.auth.getSession();
          var tok = res && res.data && res.data.session && res.data.session.access_token;
          if (tok) headers['authorization'] = 'Bearer ' + tok;
        } catch (e) {}
      }
      return headers;
    }

    async function callApi(payload) {
      var headers = await getAuthHeaders();
      var res = await fetch(apiBase, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload),
        cache: 'no-store'
      });
      var data = await res.json().catch(function () { return null; });
      if (!res.ok) {
        if (res.status === 404) {
          throw new Error('เซิร์ฟเวอร์ทดสอบในเครื่องไม่มี /api/drop — บนเว็บจริง (Vercel) ใช้งานได้เต็มระบบ');
        }
        throw new Error((data && data.error) || ('เกิดข้อผิดพลาด (HTTP ' + res.status + ')'));
      }
      return data || {};
    }

    function broadcastRoom(payload) {
      if (!channel || rtStatus !== 'online') return;
      channel.send({ type: 'broadcast', event: 'drop', payload: Object.assign({ from: selfId, fromName: displayName, fromIcon: device.icon }, payload) }).catch(function () {});
    }

    async function refreshList(silent) {
      if (destroyed) return;
      var topic = channelTopic(room, allowTeam);
      if (!topic) {
        files = [];
        totalBytes = 0;
        apiError = '';
        emit();
        return;
      }
      if (!silent) { loadingList = true; emit(); }
      try {
        var data = await callApi({ action: 'list', room: room });
        if (destroyed) return;
        files = Array.isArray(data.files) ? data.files : [];
        totalBytes = Number(data.totalBytes) || 0;
        if (data.provider) provider = String(data.provider);
        if (Number(data.maxFileBytes) > 0) maxFileBytes = Number(data.maxFileBytes);
        apiError = '';
      } catch (err) {
        if (destroyed) return;
        apiError = err && err.message ? err.message : 'โหลดรายการไฟล์ไม่สำเร็จ';
      } finally {
        loadingList = false;
        emit();
      }
    }

    async function uploadFiles(fileList, noteText, groupText) {
      var list = Array.prototype.slice.call(fileList || []).filter(Boolean);
      if (!list.length) return;
      if (!channelTopic(room, allowTeam)) {
        return { error: 'กรุณาเข้าห้องด้วยโค้ดเลข 6 หลักก่อนอัปโหลด' };
      }

      var errors = [];
      var activeMax = maxFileBytes || MAX_FILE_BYTES;
      for (var i = 0; i < list.length; i++) {
        var f = list[i];
        if (f.size <= 0) { errors.push(f.name + ': ไฟล์ว่าง (0 B)'); continue; }
        if (f.size > activeMax) { errors.push(f.name + ': ขนาดเกิน ' + formatBytes(activeMax)); continue; }
        startSingleUpload(f, noteText, groupText);
      }
      if (errors.length) return { error: errors.join(' · ') };
      return { ok: true };
    }

    function startSingleUpload(file, noteText, groupText) {
      var abortRef = { aborted: false, xhrs: [] };
      var up = {
        id: randomId('up'),
        name: file.name || 'file',
        size: file.size || 0,
        loaded: 0,
        percent: 0,
        speedBps: 0,
        etaText: '',
        startedAt: Date.now(),
        state: 'uploading', // uploading | done | error | cancelled
        note: 'กำลังเตรียมอัปโหลด…',
        abortRef: abortRef
      };
      uploads.unshift(up);
      emit();

      var lastUi = 0;
      (async function () {
        try {
          var tokenInfo = await callApi({
            action: 'upload-token',
            room: room,
            filename: file.name,
            size: file.size,
            contentType: file.type || 'application/octet-stream',
            uploader: displayName,
            note: String(noteText || '').trim().slice(0, 100),
            group: String(groupText || '').trim().slice(0, 80)
          });
          if (abortRef.aborted || destroyed) return;
          up.startedAt = Date.now();
          up.note = tokenInfo && tokenInfo.provider === 'cf-kv'
            ? 'กำลังอัปโหลดผ่านระบบสำรอง Cloudflare…'
            : (file.size > MULTIPART_THRESHOLD ? 'กำลังอัปโหลดแบบแบ่งส่วน (ข้ามเน็ตเสถียร)…' : 'กำลังอัปโหลดฝากไว้ชั่วคราว…');
          emit();

          await uploadFileToBlob(file, tokenInfo, function (loaded, total) {
            var now = Date.now();
            if (now - lastUi < 100 && loaded < total) return;
            lastUi = now;
            var elapsed = Math.max(0.1, (now - up.startedAt) / 1000);
            var speed = loaded / elapsed;
            up.loaded = loaded;
            up.percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 99;
            up.speedBps = speed;
            up.etaText = formatEta(total - loaded, speed);
            emit();
          }, abortRef);

          if (abortRef.aborted || destroyed) return;
          up.loaded = file.size;
          up.percent = 100;
          up.etaText = '';
          up.state = 'done';
          up.note = '✓ อัปโหลดฝากไว้เรียบร้อย — อีกเครื่องกดโหลดได้เลย';
          emit();

          broadcastRoom({ type: 'refresh', kind: 'uploaded', fileName: file.name });
          await refreshList(true);
          setTimeout(function () {
            uploads = uploads.filter(function (u) { return u.id !== up.id; });
            emit();
          }, 4500);
        } catch (err) {
          if (destroyed) return;
          if (abortRef.aborted) {
            up.state = 'cancelled';
            up.note = 'ยกเลิกการอัปโหลดแล้ว';
          } else {
            up.state = 'error';
            up.note = (err && err.message) ? err.message : 'อัปโหลดไม่สำเร็จ';
          }
          up.etaText = '';
          emit();
        }
      })();
    }

    function cancelUpload(uploadId) {
      var up = uploads.filter(function (u) { return u.id === uploadId; })[0];
      if (!up) return;
      if (up.state === 'uploading' && up.abortRef) {
        up.abortRef.aborted = true;
        up.abortRef.xhrs.forEach(function (x) { try { x.abort(); } catch (e) {} });
        up.state = 'cancelled';
        up.note = 'ยกเลิกการอัปโหลดแล้ว';
        emit();
      } else {
        uploads = uploads.filter(function (u) { return u.id !== uploadId; });
        emit();
      }
    }

    async function downloadFile(fileObj) {
      if (!fileObj || !fileObj.pathname) return;
      busyPaths[fileObj.pathname] = 'downloading';
      emit();
      try {
        var data = await callApi({ action: 'download-url', room: room, pathname: fileObj.pathname });
        if (!data || !data.downloadUrl) throw new Error('สร้างลิงก์ดาวน์โหลดไม่สำเร็จ');
        var a = document.createElement('a');
        a.href = data.downloadUrl;
        a.download = fileObj.name || 'file';
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { try { document.body.removeChild(a); } catch (e) {} }, 200);
        downloadedLocal[fileObj.pathname] = data.downloadUrl;
        confirmFinishPath = null;
        return { ok: true };
      } catch (err) {
        return { error: err && err.message ? err.message : 'ดาวน์โหลดไม่สำเร็จ' };
      } finally {
        delete busyPaths[fileObj.pathname];
        emit();
      }
    }

    async function finishFile(fileObj, force) {
      if (!fileObj || !fileObj.pathname) return;
      /* Safety guard: require 1-click inline confirmation if this tab hasn't clicked Download yet */
      if (!force && !downloadedLocal[fileObj.pathname] && confirmFinishPath !== fileObj.pathname) {
        confirmFinishPath = fileObj.pathname;
        emit();
        return { confirm: true };
      }
      confirmFinishPath = null;
      busyPaths[fileObj.pathname] = 'finishing';
      emit();
      try {
        await callApi({ action: 'finish', room: room, pathname: fileObj.pathname });
        delete downloadedLocal[fileObj.pathname];
        files = files.filter(function (f) { return f.pathname !== fileObj.pathname; });
        totalBytes = files.reduce(function (s, f) { return s + f.size; }, 0);
        broadcastRoom({ type: 'refresh', kind: 'finished', fileName: fileObj.name });
        return { ok: true };
      } catch (err) {
        return { error: err && err.message ? err.message : 'ลบไฟล์ไม่สำเร็จ' };
      } finally {
        delete busyPaths[fileObj.pathname];
        emit();
      }
    }

    function cancelConfirmFinish() {
      confirmFinishPath = null;
      emit();
    }

    async function setGroup(pathnames, groupName) {
      var list = (Array.isArray(pathnames) ? pathnames : []).filter(Boolean);
      if (!list.length) return { error: 'กรุณาเลือกอย่างน้อย 1 ไฟล์' };
      var clean = String(groupName || '').trim().slice(0, 80);
      loadingList = true;
      emit();
      try {
        await callApi({ action: 'set-group', room: room, pathnames: list, group: clean });
        var set = {};
        list.forEach(function (p) { set[p] = true; });
        files = files.map(function (f) {
          return set[f.pathname] ? Object.assign({}, f, { group: clean }) : f;
        });
        broadcastRoom({ type: 'refresh', kind: 'grouped', groupName: clean });
        return { ok: true, group: clean };
      } catch (err) {
        return { error: err && err.message ? err.message : 'จัดกลุ่มไฟล์ไม่สำเร็จ' };
      } finally {
        loadingList = false;
        emit();
      }
    }

    async function finishMany(pathnames, groupName) {
      var list = (Array.isArray(pathnames) ? pathnames : []).filter(Boolean);
      if (!list.length) return;
      loadingList = true;
      emit();
      try {
        await callApi({ action: 'finish-many', room: room, pathnames: list });
        var set = {};
        list.forEach(function (p) { set[p] = true; delete downloadedLocal[p]; });
        files = files.filter(function (f) { return !set[f.pathname]; });
        totalBytes = files.reduce(function (s, f) { return s + f.size; }, 0);
        confirmFinishPath = null;
        broadcastRoom({ type: 'refresh', kind: 'finished-group', groupName: groupName || '' });
        return { ok: true };
      } catch (err) {
        return { error: err && err.message ? err.message : 'ลบไฟล์กลุ่มนี้ไม่สำเร็จ' };
      } finally {
        loadingList = false;
        emit();
      }
    }

    async function finishAll() {
      if (!files.length) return;
      loadingList = true;
      emit();
      try {
        await callApi({ action: 'finish-all', room: room });
        files = [];
        totalBytes = 0;
        downloadedLocal = {};
        confirmFinishPath = null;
        broadcastRoom({ type: 'refresh', kind: 'finished-all' });
        return { ok: true };
      } catch (err) {
        return { error: err && err.message ? err.message : 'ลบไฟล์ทั้งหมดไม่สำเร็จ' };
      } finally {
        loadingList = false;
        emit();
      }
    }

    function sendQuickText(raw) {
      var text = String(raw || '').trim().slice(0, 2000);
      if (!text) return false;
      broadcastRoom({ type: 'text', text: text });
      messages.unshift({ id: randomId('msg'), text: text, fromName: displayName + ' (คุณ)', fromIcon: device.icon, at: Date.now() });
      if (messages.length > 10) messages.pop();
      emit();
      return true;
    }

    function clearMessages() {
      messages = [];
      emit();
    }

    function disconnectRealtime() {
      peers = [];
      if (channel && sb) {
        var ch = channel;
        channel = null;
        try { ch.untrack(); } catch (e) {}
        try { sb.removeChannel(ch); } catch (e) {}
      }
      rtStatus = 'idle';
    }

    function joinRoom(nextRoom) {
      if (destroyed) return;
      if (typeof nextRoom === 'string') room = sanitizeRoom(nextRoom);
      disconnectRealtime();
      confirmFinishPath = null;
      messages = [];
      files = [];
      totalBytes = 0;
      apiError = '';

      var topic = channelTopic(room, allowTeam);
      if (!topic) {
        emit();
        return;
      }

      refreshList(false);

      if (sb && typeof sb.channel === 'function') {
        rtStatus = 'connecting';
        emit();
        var ch = sb.channel(topic, {
          config: { presence: { key: selfId }, broadcast: { self: false, ack: false } }
        });
        channel = ch;

        ch.on('presence', { event: 'sync' }, function () {
          if (channel !== ch || destroyed) return;
          peers = normalizePeers(ch.presenceState(), selfId);
          emit();
        });

        ch.on('broadcast', { event: 'drop' }, function (msg) {
          if (channel !== ch || destroyed) return;
          var p = msg && msg.payload;
          if (!p) return;
          if (p.type === 'refresh') {
            refreshList(true);
            if (typeof opts.onRemoteEvent === 'function') opts.onRemoteEvent(p);
          } else if (p.type === 'text' && p.text) {
            messages.unshift({ id: randomId('msg'), text: String(p.text).slice(0, 2000), fromName: p.fromName || 'อุปกรณ์อื่น', fromIcon: p.fromIcon || '💻', at: Date.now() });
            if (messages.length > 10) messages.pop();
            emit();
          }
        });

        ch.subscribe(function (st) {
          if (channel !== ch || destroyed) return;
          if (st === 'SUBSCRIBED') {
            rtStatus = 'online';
            ch.track({ peerId: selfId, name: displayName, icon: device.icon, deviceLabel: device.label }).catch(function () {});
            emit();
          }
        });
      }
    }

    function setName(next) {
      var clean = String(next || '').trim().slice(0, 40);
      if (!clean) return;
      displayName = clean;
      try { localStorage.setItem(NAME_STORAGE_KEY, clean); } catch (e) {}
      if (channel && rtStatus === 'online') {
        channel.track({ peerId: selfId, name: displayName, icon: device.icon, deviceLabel: device.label }).catch(function () {});
      }
      emit();
    }

    function onPageHide() {
      if (channel) { try { channel.untrack(); } catch (e) {} }
    }
    if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

    function destroy() {
      destroyed = true;
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
      uploads.forEach(function (u) {
        if (u.abortRef) {
          u.abortRef.aborted = true;
          u.abortRef.xhrs.forEach(function (x) { try { x.abort(); } catch (e) {} });
        }
      });
      disconnectRealtime();
    }

    return {
      joinRoom: joinRoom,
      refreshList: refreshList,
      uploadFiles: uploadFiles,
      cancelUpload: cancelUpload,
      downloadFile: downloadFile,
      finishFile: finishFile,
      cancelConfirmFinish: cancelConfirmFinish,
      setGroup: setGroup,
      finishMany: finishMany,
      finishAll: finishAll,
      sendQuickText: sendQuickText,
      clearMessages: clearMessages,
      setName: setName,
      destroy: destroy
    };
  }

  /* ---------------- Polished UX/UI Widget ---------------- */

  function ensureStyles() {
    if (typeof document === 'undefined' || document.getElementById('soc-drop-styles')) return;
    var css = [
      '.sd-wrap { display: flex; flex-direction: column; gap: 14px; color: var(--text); font-size: 13px; }',
      '.sd-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px; }',
      '.sd-title { margin: 0; font-size: 16.5px; font-weight: 700; display: flex; align-items: center; gap: 8px; letter-spacing: -0.2px; }',
      '.sd-steps { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; }',
      '.sd-step { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--muted); background: var(--bg-2); border: 1px solid var(--line); border-radius: 99px; padding: 3px 10px; }',
      '.sd-step b { color: var(--accent); font-weight: 600; }',
      '.sd-pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 99px; font-size: 12px; font-weight: 500; border: 1px solid var(--line); background: var(--bg-2); color: var(--muted); white-space: nowrap; }',
      '.sd-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dim); flex: none; }',
      '.sd-pill.is-on { border-color: rgba(63,191,143,0.45); background: rgba(63,191,143,0.12); color: var(--ok); }',
      '.sd-pill.is-on .sd-dot { background: var(--ok); box-shadow: 0 0 0 3px rgba(63,191,143,0.22); }',
      '.sd-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 11px 13px; border-radius: 13px; border: 1px solid var(--line); background: var(--bg-2); }',
      '.sd-seg { display: inline-flex; padding: 3px; border-radius: 10px; border: 1px solid var(--line); background: var(--panel); gap: 3px; }',
      '.sd-seg button { min-height: 32px; padding: 0 11px; border-radius: 7px; border: none; background: transparent; color: var(--muted); cursor: pointer; font-size: 12.5px; font-weight: 500; }',
      '.sd-seg button.active { background: var(--accent-soft); color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent-line); }',
      '.sd-btn { min-height: 36px; padding: 0 12px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel); color: var(--text); cursor: pointer; font-size: 12.5px; font-weight: 500; display: inline-flex; align-items: center; justify-content: center; gap: 6px; transition: background 140ms ease, border-color 140ms ease, transform 90ms ease; }',
      '.sd-btn:hover:not(:disabled) { background: var(--panel-2); border-color: var(--line-2); }',
      '.sd-btn:active:not(:disabled) { transform: scale(0.98); }',
      '.sd-btn:disabled { opacity: 0.55; cursor: not-allowed; }',
      '.sd-btn.primary { border-color: var(--accent-line); background: var(--accent-soft); color: var(--accent); font-weight: 600; }',
      '.sd-btn.ok { border-color: rgba(63,191,143,0.5); background: rgba(63,191,143,0.16); color: var(--ok); font-weight: 600; }',
      '.sd-btn.danger { border-color: rgba(232,115,95,0.45); background: rgba(232,115,95,0.12); color: var(--danger); font-weight: 600; }',
      '.sd-input { min-height: 36px; padding: 0 11px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel); color: var(--text); font-size: 13px; }',
      '.sd-mono { font-family: "IBM Plex Mono", monospace; }',
      '.sd-qr-box { display: flex; flex-wrap: wrap; align-items: center; gap: 15px; padding: 14px; border-radius: 14px; border: 1px solid var(--accent-line); background: linear-gradient(135deg, var(--accent-soft) 0%, var(--bg-2) 55%); }',
      '.sd-qr-canvas { width: 144px; height: 144px; flex: none; border-radius: 11px; background: #fff; padding: 9px; display: grid; place-items: center; box-shadow: 0 4px 14px rgba(0,0,0,0.12); }',
      '.sd-dropzone { position: relative; border-radius: 15px; border: 2px dashed var(--line-2); background: radial-gradient(circle at 50% 0%, var(--accent-soft) 0%, transparent 65%), var(--bg-2); padding: 24px 16px; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 8px; cursor: pointer; transition: border-color 160ms ease, background 160ms ease, transform 140ms ease; }',
      '.sd-dropzone:hover { border-color: var(--accent-line); }',
      '.sd-dropzone.is-drag { border-color: var(--accent); background: var(--accent-soft); transform: scale(1.006); }',
      '.sd-dz-icon { width: 52px; height: 52px; border-radius: 15px; display: grid; place-items: center; font-size: 25px; background: var(--accent-soft); border: 1px solid var(--accent-line); }',
      '.sd-queue-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-top: 2px; }',
      '.sd-list { display: flex; flex-direction: column; gap: 9px; }',
      '.sd-file-card { border: 1px solid var(--line); border-radius: 14px; background: var(--bg-2); padding: 13px 14px; display: flex; flex-direction: column; gap: 10px; transition: border-color 160ms ease, box-shadow 160ms ease; }',
      '.sd-file-card:hover { border-color: var(--line-2); }',
      '.sd-file-card.is-dl { border-color: rgba(63,191,143,0.42); }',
      '.sd-file-card.is-sel { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent-line); }',
      '.sd-up-meta { display: flex; flex-wrap: wrap; gap: 8px; }',
      '.sd-up-meta .sd-input { flex: 1 1 220px; min-width: 0; }',
      '.sd-chk { width: 18px; height: 18px; margin-top: 12px; flex: none; accent-color: var(--accent); cursor: pointer; }',
      '.sd-sel-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--accent-line); background: var(--accent-soft); }',
      '.sd-group-box { border: 1px solid var(--accent-line); border-radius: 15px; background: linear-gradient(180deg, var(--accent-soft) 0%, var(--bg-2) 56px); padding: 12px; display: flex; flex-direction: column; gap: 10px; }',
      '.sd-group-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 8px; border-bottom: 1px solid var(--line); }',
      '.sd-group-title { display: inline-flex; align-items: center; gap: 7px; font-size: 14px; font-weight: 700; color: var(--text); overflow-wrap: anywhere; }',
      '.sd-group-badge { font-size: 11.5px; font-weight: 500; color: var(--muted); background: var(--panel); border: 1px solid var(--line); border-radius: 99px; padding: 2px 9px; white-space: nowrap; }',
      '.sd-group-body { display: flex; flex-direction: column; gap: 8px; }',
      '.sd-group-body .sd-file-card { background: var(--panel); }',
      '.sd-file-top { display: flex; align-items: flex-start; gap: 11px; min-width: 0; }',
      '.sd-ftype { width: 44px; height: 44px; flex: none; border-radius: 11px; border: 1px solid var(--line); background: var(--panel); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1px; }',
      '.sd-ftype-ico { font-size: 19px; line-height: 1; }',
      '.sd-ftype-tag { font-family: "IBM Plex Mono", monospace; font-size: 8.5px; font-weight: 700; color: var(--dim); letter-spacing: 0.4px; }',
      '.sd-file-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }',
      '.sd-file-name { font-size: 14px; font-weight: 600; color: var(--text); overflow-wrap: anywhere; line-height: 1.35; }',
      '.sd-file-sub { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 9px; font-size: 11.5px; color: var(--dim); }',
      '.sd-size-tag { font-family: "IBM Plex Mono", monospace; font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 99px; background: var(--panel); border: 1px solid var(--line); color: var(--text); }',
      '.sd-note-chip { font-size: 12px; color: var(--muted); background: var(--panel); border-left: 3px solid var(--accent); padding: 5px 9px; border-radius: 0 8px 8px 0; overflow-wrap: anywhere; }',
      '.sd-file-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
      '.sd-file-actions .sd-btn { flex: 1 1 150px; min-height: 38px; }',
      '.sd-prog-track { height: 7px; border-radius: 99px; background: var(--line); overflow: hidden; }',
      '.sd-prog-fill { height: 100%; border-radius: 99px; background: var(--accent); transition: width 120ms linear; }',
      '.sd-empty { border: 1px dashed var(--line); border-radius: 13px; padding: 20px 14px; text-align: center; color: var(--dim); font-size: 12.5px; background: var(--bg-2); }',
      '.sd-card { border: 1px solid var(--line); border-radius: 12px; background: var(--bg-2); padding: 11px 13px; display: flex; flex-direction: column; gap: 8px; }',
      '.sd-banner { padding: 9px 12px; border-radius: 10px; font-size: 12.5px; line-height: 1.45; }',
      '.sd-banner.info { border: 1px solid var(--accent-line); background: var(--accent-soft); color: var(--accent); }',
      '.sd-banner.err { border: 1px solid rgba(232,115,95,0.45); background: rgba(232,115,95,0.11); color: var(--danger); }',
      '@media (max-width: 480px) { .sd-file-actions .sd-btn { flex: 1 1 100%; } .sd-bar { padding: 10px; } }'
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'soc-drop-styles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function mount(container, opts) {
    if (!container) return null;
    ensureStyles();
    opts = opts || {};

    var allowTeam = opts.allowTeam !== false;
    var initialRoom = sanitizeRoom(opts.room || (allowTeam ? 'TEAM' : ''));
    var showQr = !allowTeam && !!initialRoom;
    var showTextComposer = false;
    var editingName = false;
    var nameDraft = '';
    var groupDraft = '';
    var noteDraft = '';
    var textDraft = '';
    var selectedPaths = {};
    var selGroupDraft = '';
    var renamingGroup = '';
    var renameDraft = '';
    var confirmGroup = '';
    var roomInput = initialRoom === 'TEAM' ? '' : initialRoom;
    var noticeText = '';
    var noticeTimer = null;
    var confirmAll = false;
    var lastState = null;

    var hiddenFileInput = document.createElement('input');
    hiddenFileInput.type = 'file';
    hiddenFileInput.multiple = true;
    hiddenFileInput.style.display = 'none';

    function flash(msg) {
      noticeText = msg;
      if (noticeTimer) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(function () { noticeText = ''; render(); }, 3800);
      if (typeof opts.onFlash === 'function') opts.onFlash(msg);
      render();
    }

    var session = createSession({
      supabase: opts.supabase || (typeof window !== 'undefined' ? window.supabaseClient : null),
      apiBase: opts.apiBase || '/api/drop',
      room: initialRoom,
      allowTeam: allowTeam,
      name: opts.name,
      email: opts.email,
      role: opts.role,
      onRemoteEvent: function (ev) {
        if (ev.kind === 'uploaded' && ev.fileName) {
          flash('📥 มีไฟล์ใหม่เข้าห้อง: ' + ev.fileName);
        } else if (ev.kind === 'finished' && ev.fileName) {
          flash('✓ จบงานและลบไฟล์ ' + ev.fileName + ' ออกจากระบบแล้ว');
        } else if (ev.kind === 'finished-all') {
          flash('✓ ลบไฟล์ทั้งหมดในห้องนี้เรียบร้อยแล้ว');
        } else if (ev.kind === 'grouped') {
          flash(ev.groupName ? ('📁 อัปเดตกรุ๊ปงาน: ' + ev.groupName) : '📁 อัปเดตการจัดกลุ่มไฟล์แล้ว');
        } else if (ev.kind === 'finished-group') {
          flash('✓ จบงานกลุ่ม' + (ev.groupName ? (' "' + ev.groupName + '"') : '') + ' และลบไฟล์ออกแล้ว');
        }
      },
      onState: function (st) {
        lastState = st;
        if (st && Array.isArray(st.files)) {
          var live = {};
          st.files.forEach(function (f) { live[f.pathname] = true; });
          Object.keys(selectedPaths).forEach(function (p) { if (!live[p]) delete selectedPaths[p]; });
        }
        render();
      }
    });

    hiddenFileInput.addEventListener('change', function () {
      if (hiddenFileInput.files && hiddenFileInput.files.length) {
        var noteToSend = noteDraft;
        var groupToSend = groupDraft;
        noteDraft = '';
        session.uploadFiles(hiddenFileInput.files, noteToSend, groupToSend).then(function (res) {
          if (res && res.error) flash(res.error);
        });
      }
      hiddenFileInput.value = '';
    });

    function copyToClipboard(text, okMsg) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { flash(okMsg || '✓ คัดลอกแล้ว'); }).catch(function () {});
      } else {
        try {
          var ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          flash(okMsg || '✓ คัดลอกแล้ว');
        } catch (e) {}
      }
    }

    function renderQrInto(el, url) {
      if (!el || !url || !window.QRCode) return;
      el.innerHTML = '';
      try {
        new window.QRCode(el, {
          text: url,
          width: 126,
          height: 126,
          colorDark: '#0b0e13',
          colorLight: '#ffffff',
          correctLevel: window.QRCode.CorrectLevel.M
        });
      } catch (e) {}
    }

    function render() {
      var st = lastState;
      if (!st) return;

      var activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      var isEditableFocus = !!(activeEl && container.contains(activeEl) && /^(INPUT|TEXTAREA|SELECT)$/i.test(activeEl.tagName));
      var activeKey = isEditableFocus ? activeEl.getAttribute('data-sd') : null;
      var activeSel = activeKey && typeof activeEl.selectionStart === 'number'
        ? { start: activeEl.selectionStart, end: activeEl.selectionEnd } : null;
      var prevScrollX = typeof window !== 'undefined' ? (window.scrollX || window.pageXOffset || 0) : 0;
      var prevScrollY = typeof window !== 'undefined' ? (window.scrollY || window.pageYOffset || 0) : 0;
      var prevHeight = container.offsetHeight || 0;

      var hasValidRoom = !!channelTopic(st.room, allowTeam);
      var dropUrl = !st.isTeamRoom && st.room ? buildDropUrl(window.location.href, st.room) : '';
      var onlineCount = st.peers.length + (st.rtStatus === 'online' ? 1 : 0);
      var roomLabel = st.isTeamRoom ? 'ห้องทีม (Admin Console)' : (st.room ? 'ห้องโค้ด ' + st.room : 'ยังไม่ได้เลือกห้อง');

      var html = '<div class="sd-wrap">';

      /* 1. Header + 3-Step Visual Guide */
      html += '<div class="sd-head">'
        + '<div style="min-width:0;flex:1;">'
        + '<h2 class="sd-title"><span>📦</span><span>ส่งไฟล์ข้ามเครื่อง (SOC Drop)</span></h2>'
        + '<div class="sd-steps">'
        + '<span class="sd-step"><b>①</b> อัปโหลดฝากไว้ (สูงสุด 1 GB)</span>'
        + '<span class="sd-step"><b>②</b> อีกเครื่องกดโหลด (ข้ามได้ทุกเน็ต)</span>'
        + '<span class="sd-step"><b>③</b> กดจบงาน ดีดไฟล์ลบทิ้งทันที</span>'
        + '</div></div>'
        + '<span class="sd-pill ' + (hasValidRoom ? 'is-on' : '') + '"><span class="sd-dot"></span><span>'
        + (hasValidRoom ? ('พร้อมใช้งาน · เปิดห้องนี้ ' + onlineCount + ' เครื่อง') : 'ใส่โค้ดเลข 6 หลักเพื่อเริ่ม')
        + '</span></span>'
        + '</div>';

      /* 2. Room Bar + Identity */
      html += '<div class="sd-bar">';
      html += '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">';
      if (allowTeam) {
        html += '<div class="sd-seg">'
          + '<button type="button" class="' + (st.isTeamRoom ? 'active' : '') + '" data-sd="join-team">🏢 ห้องทีม</button>'
          + '<button type="button" class="' + (!st.isTeamRoom ? 'active' : '') + '" data-sd="make-qr">🔢 โค้ดเลข 6 หลัก / QR</button>'
          + '</div>';
      } else {
        html += '<button type="button" class="sd-btn primary" data-sd="make-qr">🔢 สร้างโค้ดเลข / QR</button>';
      }
      html += '<div style="display:inline-flex;align-items:center;gap:5px;">'
        + '<input type="text" data-sd="room-input" class="sd-input sd-mono" placeholder="โค้ดเลข 6 หลัก" maxlength="16" value="' + escapeHtml(roomInput) + '" style="width:128px;text-transform:uppercase;">'
        + '<button type="button" class="sd-btn" data-sd="join-room">เข้าห้อง</button>'
        + '</div></div>';

      html += '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:7px;">';
      if (editingName) {
        html += '<input type="text" data-sd="name-input" class="sd-input" maxlength="40" value="' + escapeHtml(nameDraft || st.name) + '" style="width:150px;">'
          + '<button type="button" class="sd-btn primary" data-sd="save-name">บันทึกชื่อ</button>';
      } else {
        html += '<span style="font-size:12px;color:var(--muted);">ผู้ส่ง: <b style="color:var(--text);">' + escapeHtml(st.name) + '</b></span>'
          + '<button type="button" class="sd-btn" data-sd="edit-name" style="min-height:30px;padding:0 9px;font-size:11.5px;">เปลี่ยนชื่อ</button>';
      }
      if (hasValidRoom) {
        html += '<button type="button" class="sd-btn" data-sd="toggle-text" style="min-height:30px;padding:0 9px;font-size:11.5px;">💬 ข้อความด่วน</button>';
        html += '<button type="button" class="sd-btn" data-sd="refresh" style="min-height:30px;padding:0 9px;font-size:11.5px;" ' + (st.loadingList ? 'disabled' : '') + '>↻ รีเฟรช</button>';
      }
      html += '</div></div>';

      /* 3. Private Room 6-digit PIN + QR Card */
      if (showQr && !st.isTeamRoom && st.room) {
        var spacedCode = st.room.length === 6 ? (st.room.slice(0, 3) + ' ' + st.room.slice(3)) : st.room;
        html += '<div class="sd-qr-box">'
          + '<div class="sd-qr-canvas" data-sd="qr-box"></div>'
          + '<div style="flex:1 1 210px;min-width:0;display:flex;flex-direction:column;gap:6px;">'
          + '<div style="font-size:12px;color:var(--muted);">ส่งข้ามเครื่อง/ข้ามเน็ต (ไม่ต้องล็อกอิน) — สแกน QR หรือบอกโค้ดเลขนี้ให้อีกฝั่ง:</div>'
          + '<div class="sd-mono" style="font-size:28px;font-weight:700;letter-spacing:4px;color:var(--accent);line-height:1.1;">' + escapeHtml(spacedCode) + '</div>'
          + '<div class="sd-mono" style="font-size:11px;color:var(--dim);overflow-wrap:anywhere;">' + escapeHtml(dropUrl) + '</div>'
          + '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:3px;">'
          + '<button type="button" class="sd-btn primary" data-sd="copy-code">คัดลอกโค้ดเลข</button>'
          + '<button type="button" class="sd-btn" data-sd="copy-url">คัดลอกลิงก์</button>'
          + '<button type="button" class="sd-btn" data-sd="new-room">สุ่มโค้ดใหม่</button>'
          + '<button type="button" class="sd-btn" data-sd="hide-qr">ซ่อน QR</button>'
          + '</div></div></div>';
      } else if (!st.isTeamRoom && st.room) {
        html += '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 12px;border-radius:10px;background:var(--bg-2);border:1px solid var(--line);font-size:12px;color:var(--muted);">'
          + '<span>กำลังใช้งาน <b class="sd-mono" style="color:var(--accent);">' + escapeHtml(roomLabel) + '</b></span>'
          + '<button type="button" class="sd-btn" data-sd="show-qr" style="min-height:28px;padding:0 9px;font-size:11.5px;">แสดง QR / โค้ดเลข</button>'
          + '</div>';
      }

      if (noticeText) {
        html += '<div class="sd-banner info">' + escapeHtml(noticeText) + '</div>';
      }
      if (st.apiError) {
        html += '<div class="sd-banner err">⚠️ ' + escapeHtml(st.apiError) + '</div>';
      }

      /* 4. Optional Quick Text Composer */
      if (showTextComposer && hasValidRoom) {
        html += '<div class="sd-card" style="border-color:var(--accent-line);">'
          + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">'
          + '<div style="font-weight:600;">💬 ส่งข้อความ / ลิงก์ด่วนเข้าห้องนี้ (ไม่เก็บลงฐานข้อมูล)</div>'
          + '<button type="button" class="sd-btn" data-sd="toggle-text" style="min-height:26px;padding:0 8px;font-size:11px;">ปิด</button>'
          + '</div>'
          + '<div style="display:flex;gap:8px;">'
          + '<input type="text" data-sd="text-input" class="sd-input" value="' + escapeHtml(textDraft) + '" placeholder="พิมพ์ข้อความหรือวางลิงก์…" style="flex:1;min-width:0;">'
          + '<button type="button" class="sd-btn primary" data-sd="send-text">ส่ง</button>'
          + '</div></div>';
      }

      /* 5. Hero Upload Dropzone */
      var groupedData = groupDropFiles(st.files);
      var existingGroupNames = groupedData.groups.map(function (g) { return g.title; });
      if (hasValidRoom) {
        html += '<div style="display:flex;flex-direction:column;gap:8px;">'
          + '<div class="sd-up-meta">'
          + '<input type="text" data-sd="group-input" list="sd-group-datalist" class="sd-input" maxlength="80" value="' + escapeHtml(groupDraft) + '" placeholder="📁 หัวข้องาน / ชื่อกรุ๊ป (ไม่บังคับ — เว้นว่างได้)">'
          + '<input type="text" data-sd="note-input" class="sd-input" maxlength="100" value="' + escapeHtml(noteDraft) + '" placeholder="💬 หมายเหตุแนบกับไฟล์ (ไม่บังคับ) เช่น คลิปกล้องชั้น 3">'
          + '</div>'
          + '<datalist id="sd-group-datalist">'
          + existingGroupNames.map(function (t) { return '<option value="' + escapeHtml(t) + '"></option>'; }).join('')
          + '</datalist>'
          + '<div class="sd-dropzone" data-sd="dropzone" role="button" tabindex="0">'
          + '<div class="sd-dz-icon">☁️</div>'
          + '<div style="font-size:14.5px;font-weight:600;color:var(--text);">ลากไฟล์มาวางที่นี่ หรือคลิกเพื่อเลือกไฟล์ฝากส่ง</div>'
          + '<div style="font-size:12px;color:var(--muted);max-width:440px;">'
          + (st.provider === 'cf-kv'
            ? 'โหมดสำรอง Cloudflare · รองรับทุกไฟล์ สูงสุด <b>24 MB ต่อไฟล์</b> · ฝากชั่วคราว 24 ชม. เมื่อกดจบงานจะลบทิ้งทันที'
            : 'รองรับทุกไฟล์ (ZIP, MP4, XLSX, PDF, รูปภาพ) สูงสุด <b>1 GB ต่อไฟล์</b> · ฝากชั่วคราวบนเซิร์ฟเวอร์ส่วนตัว เมื่อกดจบงานจะลบทิ้งทันที')
          + '</div>'
          + '<button type="button" class="sd-btn primary" data-sd="pick-files" style="margin-top:4px;min-height:38px;padding:0 16px;">📎 เลือกไฟล์จากเครื่อง</button>'
          + '</div></div>';
      } else {
        html += '<div class="sd-empty" style="padding:28px 16px;">'
          + '<div style="font-size:26px;margin-bottom:6px;">🔢</div>'
          + '<div style="font-size:14px;font-weight:600;color:var(--text);margin-bottom:4px;">ใส่โค้ดเลข 6 หลัก หรือกด "สร้างโค้ดเลข / QR" ด้านบน</div>'
          + '<div>เมื่อเข้าห้องเดียวกันแล้ว สามารถอัปโหลดฝากไฟล์ โหลดลงอีกเครื่อง และกดจบงานเพื่อลบไฟล์ออกทันที</div>'
          + '</div>';
      }

      /* 6. Active Upload Progress Queue */
      if (st.uploads.length) {
        html += '<div class="sd-list">';
        st.uploads.forEach(function (u) {
          var fillColor = u.state === 'done' ? 'var(--ok)' : u.state === 'error' || u.state === 'cancelled' ? 'var(--danger)' : 'var(--accent)';
          var speedPart = u.state === 'uploading' && u.speedBps > 0
            ? (' · ' + formatBytes(u.speedBps) + '/s' + (u.etaText ? ' · ' + u.etaText : ''))
            : '';
          html += '<div class="sd-card" data-sd-upload="' + escapeHtml(u.id) + '" data-sd-state="' + escapeHtml(u.state) + '">'
            + '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;">'
            + '<div style="min-width:0;flex:1;">'
            + '<div style="font-weight:600;overflow-wrap:anywhere;">⬆️ ' + escapeHtml(u.name) + '</div>'
            + '<div style="font-size:11.5px;color:var(--muted);margin-top:2px;">' + escapeHtml(u.note) + ' (' + escapeHtml(formatBytes(u.loaded)) + ' / ' + escapeHtml(formatBytes(u.size)) + speedPart + ')</div>'
            + '</div>'
            + '<button type="button" class="sd-btn ' + (u.state === 'uploading' ? 'danger' : '') + '" data-sd="cancel-up" data-id="' + escapeHtml(u.id) + '" style="min-height:30px;padding:0 10px;font-size:11.5px;">' + (u.state === 'uploading' ? 'ยกเลิก' : 'ปิด') + '</button>'
            + '</div>'
            + '<div class="sd-prog-track"><div class="sd-prog-fill" style="width:' + u.percent + '%;background:' + fillColor + ';"></div></div>'
            + '</div>';
        });
        html += '</div>';
      }

      /* 7. Waiting Files Queue (Download -> Finish & Eject!) */
      if (hasValidRoom) {
        var selectedList = Object.keys(selectedPaths).filter(function (p) { return selectedPaths[p]; });
        var hasGroupedSelected = selectedList.some(function (p) {
          var found = st.files.filter(function (x) { return x.pathname === p; })[0];
          return found && !!String(found.group || '').trim();
        });

        html += '<div class="sd-queue-head">'
          + '<div style="font-weight:600;font-size:14px;">รายการไฟล์ที่รอรับในห้องนี้'
          + (st.files.length ? (' <span style="font-weight:400;color:var(--muted);font-size:12.5px;">(' + st.files.length + ' ไฟล์ · รวม ' + escapeHtml(formatBytes(st.totalBytes)) + ')</span>') : '')
          + (st.files.length ? '<div style="font-weight:400;font-size:11.5px;color:var(--dim);margin-top:2px;">ติ๊กเลือกไฟล์เพื่อจัดกรุ๊ปและตั้งชื่อหัวข้องานได้ (ถ้าไม่กรุ๊ปจะเรียงตามปกติ)</div>' : '')
          + '</div>';
        if (st.files.length > 1) {
          if (confirmAll) {
            html += '<div style="display:inline-flex;gap:6px;align-items:center;">'
              + '<span style="font-size:12px;color:var(--danger);">ลบทุกไฟล์ในห้องนี้?</span>'
              + '<button type="button" class="sd-btn danger" data-sd="confirm-all" style="min-height:30px;padding:0 10px;font-size:11.5px;">ยืนยันลบทั้งหมด</button>'
              + '<button type="button" class="sd-btn" data-sd="cancel-all" style="min-height:30px;padding:0 9px;font-size:11.5px;">ยกเลิก</button>'
              + '</div>';
          } else {
            html += '<button type="button" class="sd-btn danger" data-sd="ask-all" style="min-height:30px;padding:0 10px;font-size:11.5px;">🧹 จบงานทั้งหมด (ลบทุกไฟล์)</button>';
          }
        }
        html += '</div>';

        if (selectedList.length > 0) {
          html += '<div class="sd-sel-bar">'
            + '<span style="font-weight:600;font-size:12.5px;color:var(--accent);white-space:nowrap;">เลือกแล้ว ' + selectedList.length + ' ไฟล์</span>'
            + '<input type="text" data-sd="sel-group-input" list="sd-group-datalist" class="sd-input" maxlength="80" value="' + escapeHtml(selGroupDraft) + '" placeholder="พิมพ์ข้อความ / หัวข้องานที่ต้องการกรุ๊ป…" style="flex:1 1 200px;min-width:0;min-height:34px;">'
            + '<button type="button" class="sd-btn primary" data-sd="apply-group" ' + (st.loadingList ? 'disabled' : '') + ' style="min-height:34px;padding:0 12px;font-size:12px;">📁 จัดกลุ่ม (' + selectedList.length + ')</button>'
            + (hasGroupedSelected ? ('<button type="button" class="sd-btn" data-sd="ungroup-sel" ' + (st.loadingList ? 'disabled' : '') + ' style="min-height:34px;padding:0 10px;font-size:12px;">แยกออกจากกลุ่ม</button>') : '')
            + '<button type="button" class="sd-btn" data-sd="clear-sel" style="min-height:34px;padding:0 9px;font-size:12px;">ยกเลิก</button>'
            + '</div>';
        }

        function renderFileCard(f) {
          var ft = fileIconFor(f.name);
          var busy = st.busyPaths[f.pathname];
          var wasDl = !!st.downloadedLocal[f.pathname];
          var isConfirming = st.confirmFinishPath === f.pathname;
          var isSel = !!selectedPaths[f.pathname];

          var out = '<div class="sd-file-card ' + (wasDl ? 'is-dl ' : '') + (isSel ? 'is-sel' : '') + '" data-sd-file="' + escapeHtml(f.pathname) + '">'
            + '<div class="sd-file-top">'
            + '<input type="checkbox" class="sd-chk" data-sd="select-file" data-path="' + escapeHtml(f.pathname) + '" ' + (isSel ? 'checked' : '') + ' title="เลือกไฟล์นี้เพื่อจัดกลุ่ม">'
            + '<div class="sd-ftype"><span class="sd-ftype-ico">' + ft.icon + '</span><span class="sd-ftype-tag">' + escapeHtml(ft.tag) + '</span></div>'
            + '<div class="sd-file-meta">'
            + '<div class="sd-file-name">' + escapeHtml(f.name) + '</div>'
            + '<div class="sd-file-sub">'
            + '<span class="sd-size-tag">' + escapeHtml(formatBytes(f.size)) + '</span>'
            + (f.uploader ? ('<span>จาก: <b style="color:var(--muted);">' + escapeHtml(f.uploader) + '</b></span>') : '')
            + '<span>' + escapeHtml(formatTimeAgo(f.uploadedAt)) + '</span>'
            + '<span>· ' + escapeHtml(formatExpiresIn(f.expiresAt)) + '</span>'
            + '</div></div></div>';

          if (f.note) {
            out += '<div class="sd-note-chip">💬 ' + escapeHtml(f.note) + '</div>';
          }

          if (wasDl) {
            var dlHref = typeof st.downloadedLocal[f.pathname] === 'string' ? st.downloadedLocal[f.pathname] : '';
            out += '<div style="font-size:12px;color:var(--ok);font-weight:500;">✓ เริ่มดาวน์โหลดผ่านเว็บนี้แล้ว — เมื่อโหลดเสร็จกด "จบงาน" เพื่อดีดไฟล์ออก'
              + (dlHref ? (' · <a href="' + escapeHtml(dlHref) + '" download="' + escapeHtml(f.name) + '" style="color:var(--accent);text-decoration:underline;">คลิกที่นี่หากไม่เริ่มโหลดอัตโนมัติ</a>') : '')
              + '</div>';
          }

          if (isConfirming) {
            out += '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:9px 11px;border-radius:10px;border:1px solid rgba(232,115,95,0.45);background:rgba(232,115,95,0.1);">'
              + '<span style="font-size:12.5px;color:var(--danger);font-weight:500;">ยืนยันจบงานและลบไฟล์นี้ออกจากเว็บถาวร? (กู้คืนไม่ได้)</span>'
              + '<div style="display:flex;gap:6px;">'
              + '<button type="button" class="sd-btn danger" data-sd="finish-confirm" data-path="' + escapeHtml(f.pathname) + '" style="min-height:32px;">ยืนยันลบออกทันที</button>'
              + '<button type="button" class="sd-btn" data-sd="finish-cancel" style="min-height:32px;">ยกเลิก</button>'
              + '</div></div>';
          } else {
            out += '<div class="sd-file-actions">'
              + '<button type="button" class="sd-btn primary" data-sd="download" data-path="' + escapeHtml(f.pathname) + '" ' + (busy ? 'disabled' : '') + '>'
              + (busy === 'downloading' ? 'กำลังสร้างลิงก์โหลด…' : '↓ ดาวน์โหลดไฟล์')
              + '</button>'
              + '<button type="button" class="sd-btn ' + (wasDl ? 'ok' : 'danger') + '" data-sd="finish" data-path="' + escapeHtml(f.pathname) + '" ' + (busy ? 'disabled' : '') + '>'
              + (busy === 'finishing' ? 'กำลังดีดไฟล์ออก…' : '✓ จบงาน (ดีดไฟล์ออก)')
              + '</button>'
              + '</div>';
          }
          out += '</div>';
          return out;
        }

        if (st.loadingList && !st.files.length) {
          html += '<div class="sd-empty">กำลังโหลดรายการไฟล์ในห้อง…</div>';
        } else if (!st.files.length) {
          html += '<div class="sd-empty">ยังไม่มีไฟล์ค้างอยู่ในห้องนี้ · เมื่อกด "จบงาน" ไฟล์จะถูกลบออกจากเซิร์ฟเวอร์ทันที</div>';
        } else {
          html += '<div class="sd-list">';
          groupedData.groups.forEach(function (grp) {
            var isRenaming = renamingGroup === grp.title;
            var isConfirmGrp = confirmGroup === grp.title;
            html += '<div class="sd-group-box" data-sd-group="' + escapeHtml(grp.title) + '">'
              + '<div class="sd-group-head">';
            if (isRenaming) {
              html += '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;flex:1;min-width:0;">'
                + '<input type="text" data-sd="rename-group-input" class="sd-input" maxlength="80" value="' + escapeHtml(renameDraft) + '" style="flex:1 1 180px;min-width:0;min-height:32px;">'
                + '<button type="button" class="sd-btn primary" data-sd="rename-group-save" data-group="' + escapeHtml(grp.title) + '" style="min-height:32px;padding:0 10px;font-size:12px;">บันทึกชื่อ</button>'
                + '<button type="button" class="sd-btn" data-sd="rename-group-cancel" style="min-height:32px;padding:0 9px;font-size:12px;">ยกเลิก</button>'
                + '</div>';
            } else {
              html += '<div class="sd-group-title"><span>📁</span><span>' + escapeHtml(grp.title) + '</span>'
                + '<span class="sd-group-badge">' + grp.files.length + ' ไฟล์ · ' + escapeHtml(formatBytes(grp.totalBytes)) + '</span></div>';
              if (isConfirmGrp) {
                html += '<div style="display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;">'
                  + '<span style="font-size:12px;color:var(--danger);">ลบทั้ง ' + grp.files.length + ' ไฟล์ในกลุ่มนี้?</span>'
                  + '<button type="button" class="sd-btn danger" data-sd="finish-group-confirm" data-group="' + escapeHtml(grp.title) + '" style="min-height:30px;padding:0 10px;font-size:11.5px;">ยืนยันลบทั้งกลุ่ม</button>'
                  + '<button type="button" class="sd-btn" data-sd="finish-group-cancel" style="min-height:30px;padding:0 9px;font-size:11.5px;">ยกเลิก</button>'
                  + '</div>';
              } else {
                html += '<div style="display:inline-flex;flex-wrap:wrap;gap:6px;align-items:center;">'
                  + '<button type="button" class="sd-btn" data-sd="rename-group" data-group="' + escapeHtml(grp.title) + '" style="min-height:30px;padding:0 9px;font-size:11.5px;">✎ แก้ชื่อ</button>'
                  + '<button type="button" class="sd-btn" data-sd="ungroup-all" data-group="' + escapeHtml(grp.title) + '" style="min-height:30px;padding:0 9px;font-size:11.5px;">แยกกลุ่ม</button>'
                  + '<button type="button" class="sd-btn danger" data-sd="finish-group" data-group="' + escapeHtml(grp.title) + '" style="min-height:30px;padding:0 10px;font-size:11.5px;">✓ จบงานกลุ่มนี้</button>'
                  + '</div>';
              }
            }
            html += '</div><div class="sd-group-body">';
            grp.files.forEach(function (f) { html += renderFileCard(f); });
            html += '</div></div>';
          });
          groupedData.ungrouped.forEach(function (f) { html += renderFileCard(f); });
          html += '</div>';
        }
      }

      /* 8. Ephemeral Quick Messages (if any received/sent this session) */
      if (st.messages.length) {
        html += '<div class="sd-card">'
          + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">'
          + '<div style="font-weight:600;">💬 ข้อความด่วนในห้องนี้ (หายทันทีเมื่อปิดหน้า)</div>'
          + '<button type="button" class="sd-btn" data-sd="clear-msgs" style="min-height:26px;padding:0 8px;font-size:11px;">ล้าง</button>'
          + '</div>';
        st.messages.forEach(function (m) {
          html += '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:9px;background:var(--panel);border:1px solid var(--line);">'
            + '<div style="min-width:0;flex:1;"><div style="font-size:11px;color:var(--dim);">' + escapeHtml(m.fromIcon + ' ' + m.fromName) + '</div>'
            + '<div style="font-size:13px;overflow-wrap:anywhere;margin-top:2px;">' + escapeHtml(m.text) + '</div></div>'
            + '<button type="button" class="sd-btn" data-sd="copy-msg" data-msg-id="' + escapeHtml(m.id) + '" style="min-height:28px;padding:0 9px;font-size:11px;">คัดลอก</button>'
            + '</div>';
        });
        html += '</div>';
      }

      html += '</div>';

      if (prevHeight > 0) container.style.minHeight = prevHeight + 'px';
      container.innerHTML = html;
      container.style.minHeight = '';
      container.appendChild(hiddenFileInput);

      var qrEl = container.querySelector('[data-sd="qr-box"]');
      if (qrEl && dropUrl) renderQrInto(qrEl, dropUrl);

      /* Wire DOM Events */
      function byPath(path) {
        return st.files.filter(function (f) { return f.pathname === path; })[0];
      }

      var joinTeamBtn = container.querySelector('[data-sd="join-team"]');
      if (joinTeamBtn) joinTeamBtn.addEventListener('click', function () {
        showQr = false; confirmAll = false; roomInput = ''; session.joinRoom('TEAM');
      });

      var makeQrBtn = container.querySelector('[data-sd="make-qr"]');
      if (makeQrBtn) makeQrBtn.addEventListener('click', function () {
        confirmAll = false;
        if (st.isTeamRoom || !st.room) {
          var code = generateRoomCode(6);
          roomInput = code; showQr = true; session.joinRoom(code);
        } else {
          showQr = !showQr; render();
        }
      });

      var showQrBtn = container.querySelector('[data-sd="show-qr"]');
      if (showQrBtn) showQrBtn.addEventListener('click', function () { showQr = true; render(); });

      var hideQrBtn = container.querySelector('[data-sd="hide-qr"]');
      if (hideQrBtn) hideQrBtn.addEventListener('click', function () { showQr = false; render(); });

      var newRoomBtn = container.querySelector('[data-sd="new-room"]');
      if (newRoomBtn) newRoomBtn.addEventListener('click', function () {
        var code = generateRoomCode(6);
        roomInput = code; showQr = true; confirmAll = false; session.joinRoom(code);
      });

      var copyCodeBtn = container.querySelector('[data-sd="copy-code"]');
      if (copyCodeBtn && st.room) copyCodeBtn.addEventListener('click', function () { copyToClipboard(st.room, '✓ คัดลอกโค้ดเลข ' + st.room + ' แล้ว'); });

      var copyUrlBtn = container.querySelector('[data-sd="copy-url"]');
      if (copyUrlBtn && dropUrl) copyUrlBtn.addEventListener('click', function () { copyToClipboard(dropUrl, '✓ คัดลอกลิงก์ห้องส่งไฟล์แล้ว'); });

      var roomIn = container.querySelector('[data-sd="room-input"]');
      function submitRoom() {
        if (!roomIn) return;
        var code = sanitizeRoom(roomIn.value);
        if (!code || code.length < 4) { flash('กรุณาใส่โค้ดเลขอย่างน้อย 4 ตัว'); return; }
        if (!allowTeam && code === 'TEAM') { flash('ห้องทีมเปิดได้เฉพาะในหน้า Admin Console'); return; }
        roomInput = code; showQr = code !== 'TEAM'; confirmAll = false;
        session.joinRoom(code);
      }
      if (roomIn) {
        roomIn.addEventListener('input', function () { roomInput = roomIn.value; });
        roomIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') submitRoom(); });
      }
      var joinRoomBtn = container.querySelector('[data-sd="join-room"]');
      if (joinRoomBtn) joinRoomBtn.addEventListener('click', submitRoom);

      var nameIn = container.querySelector('[data-sd="name-input"]');
      if (nameIn) {
        nameIn.addEventListener('input', function () { nameDraft = nameIn.value; });
        nameIn.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { editingName = false; nameDraft = ''; session.setName(nameIn.value); }
        });
      }
      var saveNameBtn = container.querySelector('[data-sd="save-name"]');
      if (saveNameBtn && nameIn) saveNameBtn.addEventListener('click', function () { editingName = false; nameDraft = ''; session.setName(nameIn.value); });
      var editNameBtn = container.querySelector('[data-sd="edit-name"]');
      if (editNameBtn) editNameBtn.addEventListener('click', function () {
        editingName = true; nameDraft = st.name; render();
        var ni = container.querySelector('[data-sd="name-input"]');
        if (ni) { ni.focus(); ni.select(); }
      });

      var refreshBtn = container.querySelector('[data-sd="refresh"]');
      if (refreshBtn) refreshBtn.addEventListener('click', function () { session.refreshList(false); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="toggle-text"]'), function (b) {
        b.addEventListener('click', function () { showTextComposer = !showTextComposer; render(); });
      });

      var textIn = container.querySelector('[data-sd="text-input"]');
      var sendTextBtn = container.querySelector('[data-sd="send-text"]');
      function doSendText() {
        if (!textIn) return;
        if (session.sendQuickText(textIn.value)) { textDraft = ''; textIn.value = ''; flash('✓ ส่งข้อความด่วนแล้ว'); }
      }
      if (sendTextBtn) sendTextBtn.addEventListener('click', doSendText);
      if (textIn) {
        textIn.addEventListener('input', function () { textDraft = textIn.value; });
        textIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') doSendText(); });
      }

      var groupIn = container.querySelector('[data-sd="group-input"]');
      if (groupIn) groupIn.addEventListener('input', function () { groupDraft = groupIn.value; });

      var noteIn = container.querySelector('[data-sd="note-input"]');
      if (noteIn) noteIn.addEventListener('input', function () { noteDraft = noteIn.value; });

      var dz = container.querySelector('[data-sd="dropzone"]');
      if (dz) {
        dz.addEventListener('click', function () { hiddenFileInput.value = ''; hiddenFileInput.click(); });
        dz.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); hiddenFileInput.value = ''; hiddenFileInput.click(); } });
        dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('is-drag'); });
        dz.addEventListener('dragleave', function (e) { if (e.target === dz) dz.classList.remove('is-drag'); });
        dz.addEventListener('drop', function (e) {
          e.preventDefault();
          dz.classList.remove('is-drag');
          if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
            var n = noteDraft, g = groupDraft; noteDraft = '';
            session.uploadFiles(e.dataTransfer.files, n, g).then(function (res) { if (res && res.error) flash(res.error); });
          }
        });
      }

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="select-file"]'), function (cb) {
        cb.addEventListener('change', function () {
          var p = cb.getAttribute('data-path');
          if (cb.checked) selectedPaths[p] = true; else delete selectedPaths[p];
          render();
        });
      });

      var selGroupIn = container.querySelector('[data-sd="sel-group-input"]');
      function applySelectedGroup() {
        var paths = Object.keys(selectedPaths).filter(function (p) { return selectedPaths[p]; });
        var title = String(selGroupDraft || '').trim();
        if (!paths.length) return;
        if (!title) { flash('กรุณาพิมพ์ชื่อกรุ๊ป / หัวข้องานก่อน'); if (selGroupIn) selGroupIn.focus(); return; }
        session.setGroup(paths, title).then(function (res) {
          if (res && res.error) flash(res.error);
          else { selectedPaths = {}; selGroupDraft = ''; flash('📁 จัดกลุ่ม ' + paths.length + ' ไฟล์ไว้ใน "' + title + '" แล้ว'); }
        });
      }
      if (selGroupIn) {
        selGroupIn.addEventListener('input', function () { selGroupDraft = selGroupIn.value; });
        selGroupIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') applySelectedGroup(); });
      }
      var applyGroupBtn = container.querySelector('[data-sd="apply-group"]');
      if (applyGroupBtn) applyGroupBtn.addEventListener('click', applySelectedGroup);

      var ungroupSelBtn = container.querySelector('[data-sd="ungroup-sel"]');
      if (ungroupSelBtn) ungroupSelBtn.addEventListener('click', function () {
        var paths = Object.keys(selectedPaths).filter(function (p) { return selectedPaths[p]; });
        if (!paths.length) return;
        session.setGroup(paths, '').then(function (res) {
          if (res && res.error) flash(res.error);
          else { selectedPaths = {}; selGroupDraft = ''; flash('✓ แยกไฟล์ออกจากกลุ่มเรียบร้อยแล้ว'); }
        });
      });

      var clearSelBtn = container.querySelector('[data-sd="clear-sel"]');
      if (clearSelBtn) clearSelBtn.addEventListener('click', function () { selectedPaths = {}; selGroupDraft = ''; render(); });

      function pathsInGroup(title) {
        return st.files.filter(function (f) { return String(f.group || '').trim() === title; }).map(function (f) { return f.pathname; });
      }

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="rename-group"]'), function (b) {
        b.addEventListener('click', function () {
          renamingGroup = b.getAttribute('data-group') || '';
          renameDraft = renamingGroup;
          confirmGroup = '';
          render();
          var ri = container.querySelector('[data-sd="rename-group-input"]');
          if (ri) { ri.focus(); ri.select(); }
        });
      });
      var renameIn = container.querySelector('[data-sd="rename-group-input"]');
      function commitRenameGroup(oldTitle) {
        var nextTitle = String(renameDraft || '').trim();
        if (!nextTitle) { flash('กรุณาใส่ชื่อกรุ๊ป'); return; }
        var paths = pathsInGroup(oldTitle);
        renamingGroup = ''; renameDraft = '';
        if (!paths.length || nextTitle === oldTitle) { render(); return; }
        session.setGroup(paths, nextTitle).then(function (res) {
          if (res && res.error) flash(res.error);
          else flash('✓ เปลี่ยนชื่อกรุ๊ปเป็น "' + nextTitle + '" แล้ว');
        });
      }
      if (renameIn) {
        renameIn.addEventListener('input', function () { renameDraft = renameIn.value; });
        renameIn.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') commitRenameGroup(renamingGroup);
          else if (e.key === 'Escape') { renamingGroup = ''; renameDraft = ''; render(); }
        });
      }
      var renameSaveBtn = container.querySelector('[data-sd="rename-group-save"]');
      if (renameSaveBtn) renameSaveBtn.addEventListener('click', function () { commitRenameGroup(renameSaveBtn.getAttribute('data-group') || ''); });
      var renameCancelBtn = container.querySelector('[data-sd="rename-group-cancel"]');
      if (renameCancelBtn) renameCancelBtn.addEventListener('click', function () { renamingGroup = ''; renameDraft = ''; render(); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="ungroup-all"]'), function (b) {
        b.addEventListener('click', function () {
          var title = b.getAttribute('data-group') || '';
          var paths = pathsInGroup(title);
          if (!paths.length) return;
          session.setGroup(paths, '').then(function (res) {
            if (res && res.error) flash(res.error);
            else flash('✓ แยกกรุ๊ป "' + title + '" กลับเป็นรายการปกติแล้ว');
          });
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="finish-group"]'), function (b) {
        b.addEventListener('click', function () { confirmGroup = b.getAttribute('data-group') || ''; renamingGroup = ''; render(); });
      });
      var finishGrpCancel = container.querySelector('[data-sd="finish-group-cancel"]');
      if (finishGrpCancel) finishGrpCancel.addEventListener('click', function () { confirmGroup = ''; render(); });
      var finishGrpConfirm = container.querySelector('[data-sd="finish-group-confirm"]');
      if (finishGrpConfirm) finishGrpConfirm.addEventListener('click', function () {
        var title = finishGrpConfirm.getAttribute('data-group') || '';
        var paths = pathsInGroup(title);
        confirmGroup = '';
        if (!paths.length) { render(); return; }
        session.finishMany(paths, title).then(function (res) {
          if (res && res.error) flash(res.error);
          else flash('✓ จบงานกลุ่ม "' + title + '" และลบไฟล์ออกแล้ว');
        });
      });

      var pickBtn = container.querySelector('[data-sd="pick-files"]');
      if (pickBtn) pickBtn.addEventListener('click', function (e) { e.stopPropagation(); hiddenFileInput.value = ''; hiddenFileInput.click(); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="cancel-up"]'), function (b) {
        b.addEventListener('click', function () { session.cancelUpload(b.getAttribute('data-id')); });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="download"]'), function (b) {
        b.addEventListener('click', function () {
          var f = byPath(b.getAttribute('data-path'));
          if (!f) return;
          session.downloadFile(f).then(function (res) {
            if (res && res.error) flash(res.error);
            else flash('⬇️ เริ่มดาวน์โหลด ' + f.name + ' แล้ว');
          });
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="finish"]'), function (b) {
        b.addEventListener('click', function () {
          var f = byPath(b.getAttribute('data-path'));
          if (!f) return;
          session.finishFile(f, false).then(function (res) {
            if (res && res.error) flash(res.error);
            else if (res && res.ok) flash('✓ จบงานแล้ว — ดีดไฟล์ ' + f.name + ' ออกจากเว็บถาวร');
          });
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="finish-confirm"]'), function (b) {
        b.addEventListener('click', function () {
          var f = byPath(b.getAttribute('data-path'));
          if (!f) return;
          session.finishFile(f, true).then(function (res) {
            if (res && res.error) flash(res.error);
            else if (res && res.ok) flash('✓ จบงานแล้ว — ดีดไฟล์ ' + f.name + ' ออกจากเว็บถาวร');
          });
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="finish-cancel"]'), function (b) {
        b.addEventListener('click', function () { session.cancelConfirmFinish(); });
      });

      var askAllBtn = container.querySelector('[data-sd="ask-all"]');
      if (askAllBtn) askAllBtn.addEventListener('click', function () { confirmAll = true; render(); });
      var cancelAllBtn = container.querySelector('[data-sd="cancel-all"]');
      if (cancelAllBtn) cancelAllBtn.addEventListener('click', function () { confirmAll = false; render(); });
      var confirmAllBtn = container.querySelector('[data-sd="confirm-all"]');
      if (confirmAllBtn) confirmAllBtn.addEventListener('click', function () {
        confirmAll = false;
        session.finishAll().then(function (res) {
          if (res && res.error) flash(res.error);
          else if (res && res.ok) flash('✓ จบงานทั้งหมด — ดีดไฟล์ออกจากเว็บเรียบร้อย');
        });
      });

      var clearMsgsBtn = container.querySelector('[data-sd="clear-msgs"]');
      if (clearMsgsBtn) clearMsgsBtn.addEventListener('click', function () { session.clearMessages(); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="copy-msg"]'), function (b) {
        b.addEventListener('click', function () {
          var id = b.getAttribute('data-msg-id');
          var found = st.messages.filter(function (m) { return m.id === id; })[0];
          if (found) copyToClipboard(found.text, '✓ คัดลอกข้อความแล้ว');
        });
      });

      if (activeKey) {
        var restore = container.querySelector('[data-sd="' + activeKey + '"]');
        if (restore && restore.focus) {
          try { restore.focus({ preventScroll: true }); } catch (e) { restore.focus(); }
          if (activeSel && restore.setSelectionRange) {
            try { restore.setSelectionRange(activeSel.start, activeSel.end); } catch (e) {}
          }
        }
      }
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        var nowY = window.scrollY || window.pageYOffset || 0;
        if (Math.abs(nowY - prevScrollY) > 2) window.scrollTo(prevScrollX, prevScrollY);
      }
    }

    session.joinRoom(initialRoom);

    return {
      session: session,
      destroy: function () {
        if (noticeTimer) clearTimeout(noticeTimer);
        session.destroy();
        container.innerHTML = '';
      }
    };
  }

  var api = {
    MAX_FILE_BYTES: MAX_FILE_BYTES,
    PART_SIZE: PART_SIZE,
    sanitizeRoom: sanitizeRoom,
    generateRoomCode: generateRoomCode,
    channelTopic: channelTopic,
    formatBytes: formatBytes,
    formatEta: formatEta,
    formatTimeAgo: formatTimeAgo,
    formatExpiresIn: formatExpiresIn,
    fileIconFor: fileIconFor,
    detectDevice: detectDevice,
    buildDropUrl: buildDropUrl,
    normalizePeers: normalizePeers,
    groupDropFiles: groupDropFiles,
    createSession: createSession,
    mount: mount
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCDrop = api;
})(typeof window !== 'undefined' ? window : globalThis);
