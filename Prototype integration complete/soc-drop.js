/* ============================================================
   SOC Drop — Pure intermediary peer-to-peer file & text transfer
   window.SOCDrop
     • Zero retention        : NEVER stores files on server, DB, or in browser after transfer;
                               streams large files directly to disk on Chrome/Edge and wipes
                               temporary buffers + revokes Blob URLs immediately on completion.
     • Max job size          : 1 GB per transfer (P2P WebRTC DataChannel)
     • Discovery & Signaling : Supabase Realtime (Presence + Broadcast) — zero DB tables
     • Backpressure & Flow   : Strict bufferedAmount loop + 4 MB window ack + final all-ack
                               so 500 MB–1 GB files stay stable even over slower Wi-Fi
     • Automatic Fallback    : Supabase Broadcast relay (≤ 8 MB) if firewall blocks P2P
   ============================================================ */
(function (root) {
  'use strict';

  var ROOM_DIGITS = '0123456789';
  var RTC_CHUNK_SIZE = 64 * 1024;
  var RTC_HIGH_WATER = 512 * 1024;
  var RTC_LOW_WATER = 128 * 1024;
  var RTC_FLOW_WINDOW = 4 * 1024 * 1024; /* receiver acks every 4 MB written */
  var RTC_FLOW_TIMEOUT = 30000;
  var RTC_CONNECT_TIMEOUT = 10000; /* allow time for cross-network STUN/TURN hole-punching */
  var RELAY_CHUNK_SIZE = 24 * 1024;
  var RELAY_ACK_EVERY = 4;
  var RELAY_ACK_TIMEOUT = 10000;
  var RELAY_MAX_TOTAL = 8 * 1024 * 1024;
  var RTC_MAX_TOTAL = 1024 * 1024 * 1024; /* 1 GB hard cap per job */
  var STREAM_PROMPT_THRESHOLD = 20 * 1024 * 1024; /* ≥ 20 MB prompts Save-to-Disk on Chrome/Edge */
  var NAME_STORAGE_KEY = 'soc.drop.name';

  var DEFAULT_ICE_SERVERS = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }
  ];
  var cachedIce = null; /* { iceServers, hasTurn, expiresAt } */

  function fetchIceConfig() {
    var now = Date.now();
    if (cachedIce && cachedIce.expiresAt > now) {
      return Promise.resolve(cachedIce);
    }
    if (typeof fetch !== 'function' || typeof window === 'undefined') {
      return Promise.resolve({ iceServers: DEFAULT_ICE_SERVERS, hasTurn: false, expiresAt: now + 300000 });
    }
    return fetch('/api/turn-credentials', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (body) {
        if (body && Array.isArray(body.iceServers) && body.iceServers.length) {
          cachedIce = {
            iceServers: body.iceServers,
            hasTurn: !!body.hasTurn,
            expiresAt: Date.now() + Math.max(60, Number(body.ttl) || 300) * 1000
          };
          return cachedIce;
        }
        cachedIce = { iceServers: DEFAULT_ICE_SERVERS, hasTurn: false, expiresAt: Date.now() + 300000 };
        return cachedIce;
      })
      .catch(function () {
        cachedIce = { iceServers: DEFAULT_ICE_SERVERS, hasTurn: false, expiresAt: Date.now() + 300000 };
        return cachedIce;
      });
  }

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
    var icon = kind === 'desktop' ? '💻' : '📱';
    return { kind: kind, icon: icon, os: os, browser: browser, label: os + ' · ' + browser };
  }

  function bytesToBase64(bytes) {
    var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof Buffer !== 'undefined' && typeof btoa === 'undefined') {
      return Buffer.from(u8).toString('base64');
    }
    var parts = [];
    var step = 8192;
    for (var i = 0; i < u8.length; i += step) {
      var slice = u8.subarray(i, Math.min(i + step, u8.length));
      var str = '';
      for (var j = 0; j < slice.length; j++) str += String.fromCharCode(slice[j]);
      parts.push(str);
    }
    return btoa(parts.join(''));
  }

  function base64ToBytes(b64) {
    if (typeof Buffer !== 'undefined' && typeof atob === 'undefined') {
      return new Uint8Array(Buffer.from(b64, 'base64'));
    }
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function normalizePeers(presenceState, selfId) {
    var byId = {};
    var state = presenceState || {};
    Object.keys(state).forEach(function (k) {
      var metas = state[k];
      if (!Array.isArray(metas)) return;
      metas.forEach(function (m) {
        if (!m || !m.peerId || m.peerId === selfId) return;
        var prev = byId[m.peerId];
        if (!prev || (m.updatedAt || 0) >= (prev.updatedAt || 0)) {
          byId[m.peerId] = {
            id: m.peerId,
            name: String(m.name || 'อุปกรณ์ไม่ระบุชื่อ').slice(0, 40),
            deviceLabel: String(m.deviceLabel || ''),
            deviceKind: m.deviceKind || 'desktop',
            icon: m.icon || (m.deviceKind === 'desktop' ? '💻' : '📱'),
            role: m.role || '',
            email: m.email || '',
            joinedAt: m.joinedAt || 0,
            updatedAt: m.updatedAt || 0
          };
        }
      });
    });
    return Object.keys(byId).map(function (id) { return byId[id]; }).sort(function (a, b) {
      return (a.joinedAt - b.joinedAt) || a.name.localeCompare(b.name);
    });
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

  function createChunkAssembler(fileMetas) {
    var metas = (fileMetas || []).map(function (m) {
      return { name: String(m.name || 'file'), size: Number(m.size) || 0, mime: String(m.mime || 'application/octet-stream') };
    });
    var buckets = metas.map(function () { return []; });
    var fileBytes = metas.map(function () { return 0; });
    var totalExpected = metas.reduce(function (s, m) { return s + m.size; }, 0);
    var totalReceived = 0;
    var currentIdx = 0;

    return {
      metas: metas,
      totalExpected: totalExpected,
      startFile: function (idx) {
        if (idx >= 0 && idx < metas.length) currentIdx = idx;
      },
      pushChunk: function (chunk, idx) {
        var target = (typeof idx === 'number' && idx >= 0 && idx < metas.length) ? idx : currentIdx;
        var u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        buckets[target].push(u8);
        fileBytes[target] += u8.byteLength;
        totalReceived += u8.byteLength;
        return { idx: target, received: totalReceived, total: totalExpected };
      },
      finishFile: function (idx) {
        var target = (typeof idx === 'number' && idx >= 0 && idx < metas.length) ? idx : currentIdx;
        var parts = buckets[target] || [];
        var meta = metas[target] || { name: 'file', size: 0, mime: 'application/octet-stream' };
        var size = fileBytes[target] || 0;
        buckets[target] = [];
        return { idx: target, name: meta.name, mime: meta.mime, size: size, parts: parts };
      },
      clear: function () {
        buckets = metas.map(function () { return []; });
      },
      progress: function () {
        return { received: totalReceived, total: totalExpected };
      }
    };
  }

  function supportsDiskStream() {
    return typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function';
  }

  function supportsDirStream() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
  }

  function safeFileName(name) {
    return String(name || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 180) || 'file';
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
      return String(email).split('@')[0].slice(0, 28) + ' (' + device.os + ')';
    }
    var adjectives = ['ฟ้าใส', 'สายลม', 'ดาวเหนือ', 'แสงทอง', 'มรกต', 'ไพลิน', 'ตะวัน', 'สายน้ำ'];
    var pick = adjectives[Math.floor(Math.random() * adjectives.length)];
    return device.os + '-' + pick;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* ---------------- Realtime + WebRTC / Relay Session ---------------- */

  function createSession(opts) {
    var sb = opts.supabase;
    var allowTeam = !!opts.allowTeam;
    var device = detectDevice();
    var selfId = opts.peerId || randomId('peer');
    var joinedAt = Date.now();
    var displayName = (opts.name || defaultDisplayName(opts.email, device)).slice(0, 40);
    var room = sanitizeRoom(opts.room || (allowTeam ? 'TEAM' : ''));
    var status = 'idle'; // idle | connecting | online | error | disconnected
    var errorMsg = '';
    var peers = [];
    var autoAccept = false;
    var channel = null;
    var destroyed = false;

    var incomingOffers = []; // [{ transferId, from, fromName, fromIcon, files, totalSize, at }]
    var transfers = {}; // transferId -> active/recent status (no file data retained!)
    var transferOrder = [];
    var messages = []; // ephemeral text snippets (cleared on disconnect/leave)
    var activeConns = {};
    var autoClearTimers = {};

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
        status: status,
        errorMsg: errorMsg,
        autoAccept: autoAccept,
        peers: peers.slice(),
        incomingOffers: incomingOffers.slice(),
        transfers: transferOrder.map(function (id) { return transfers[id]; }).filter(Boolean),
        messages: messages.slice()
      });
    }

    function presencePayload() {
      return {
        peerId: selfId,
        name: displayName,
        deviceLabel: device.label,
        deviceKind: device.kind,
        icon: device.icon,
        role: opts.role || '',
        email: opts.email || '',
        joinedAt: joinedAt,
        updatedAt: Date.now()
      };
    }

    function sendSignal(payload) {
      if (!channel || status !== 'online') return Promise.resolve();
      return channel.send({ type: 'broadcast', event: 'signal', payload: payload }).catch(function () {});
    }

    function closeDiskWriter(conn, abort) {
      if (!conn) return;
      var w = conn.diskWritable;
      conn.diskWritable = null;
      if (w) {
        try {
          if (abort && typeof w.abort === 'function') w.abort().catch(function () {});
          else if (typeof w.close === 'function') w.close().catch(function () {});
        } catch (e) {}
      }
      conn.diskFileHandle = null;
      conn.diskDirHandle = null;
    }

    function cleanupConn(transferId, abortDisk) {
      var c = activeConns[transferId];
      if (!c) return;
      if (c.timeoutId) { clearTimeout(c.timeoutId); c.timeoutId = null; }
      if (c.ackWaiter && c.ackWaiter.reject) {
        c.ackWaiter.reject(new Error('cancelled'));
        c.ackWaiter = null;
      }
      if (c.flowWaiter && c.flowWaiter.reject) {
        c.flowWaiter.reject(new Error('cancelled'));
        c.flowWaiter = null;
      }
      if (c.allAckWaiter && c.allAckWaiter.resolve) {
        c.allAckWaiter.resolve();
        c.allAckWaiter = null;
      }
      if (c.assembler && c.assembler.clear) c.assembler.clear();
      closeDiskWriter(c, !!abortDisk);
      if (c.dc) {
        try { c.dc.onopen = c.dc.onmessage = c.dc.onclose = c.dc.onerror = c.dc.onbufferedamountlow = null; c.dc.close(); } catch (e) {}
      }
      if (c.pc) {
        try { c.pc.onicecandidate = c.pc.ondatachannel = c.pc.onconnectionstatechange = null; c.pc.close(); } catch (e) {}
      }
      c.files = null; /* release File references immediately */
      delete activeConns[transferId];
    }

    function scheduleAutoClear(transferId, delayMs) {
      if (autoClearTimers[transferId]) clearTimeout(autoClearTimers[transferId]);
      autoClearTimers[transferId] = setTimeout(function () {
        delete autoClearTimers[transferId];
        var t = transfers[transferId];
        if (t && (t.state === 'done' || t.state === 'cancelled' || t.state === 'declined')) {
          delete transfers[transferId];
          transferOrder = transferOrder.filter(function (x) { return x !== transferId; });
          emit();
        }
      }, delayMs || 8000);
    }

    function addTransferRecord(rec) {
      transfers[rec.id] = rec;
      transferOrder.unshift(rec.id);
      if (transferOrder.length > 10) {
        var drop = transferOrder.pop();
        if (transfers[drop] && transfers[drop].state !== 'transferring' && transfers[drop].state !== 'connecting' && transfers[drop].state !== 'waiting') {
          delete transfers[drop];
        }
      }
      emit();
    }

    function updateTransfer(id, patch) {
      var t = transfers[id];
      if (!t) return;
      Object.keys(patch).forEach(function (k) { t[k] = patch[k]; });
      emit();
    }

    function dismissTransfer(id) {
      if (autoClearTimers[id]) { clearTimeout(autoClearTimers[id]); delete autoClearTimers[id]; }
      delete transfers[id];
      transferOrder = transferOrder.filter(function (x) { return x !== id; });
      emit();
    }

    /* Trigger browser download AND immediately wipe chunks + revoke Blob URL so zero file data stays in RAM */
    function downloadAndPurge(finished) {
      var blob = new Blob(finished.parts, { type: finished.mime || 'application/octet-stream' });
      finished.parts = null;
      var url = URL.createObjectURL(blob);
      blob = null;
      try {
        var a = document.createElement('a');
        a.href = url;
        a.download = finished.name || 'file';
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(function () {
          try { document.body.removeChild(a); } catch (e) {}
        }, 100);
      } catch (e) {}
      /* give the browser download manager a moment to latch onto the blob stream, then revoke immediately */
      setTimeout(function () {
        try { URL.revokeObjectURL(url); } catch (e) {}
      }, 2000);
    }

    /* ---------------- Sender Flow ---------------- */

    function sendFiles(peerId, fileList) {
      var files = Array.prototype.slice.call(fileList || []).filter(Boolean);
      if (!files.length || status !== 'online') return null;
      var peer = peers.filter(function (p) { return p.id === peerId; })[0];
      if (!peer) return null;

      var totalSize = files.reduce(function (s, f) { return s + (f.size || 0); }, 0);
      if (totalSize > RTC_MAX_TOTAL) {
        return { error: 'ขนาดไฟล์รวมเกินกำหนด (สูงสุด 1 GB ต่อครั้ง)' };
      }

      var transferId = randomId('tx');
      var fileMetas = files.map(function (f) {
        return { name: f.name || 'file', size: f.size || 0, mime: f.type || 'application/octet-stream' };
      });

      activeConns[transferId] = {
        role: 'sender',
        peerId: peerId,
        files: files,
        fileMetas: fileMetas,
        totalSize: totalSize,
        cancelled: false,
        mode: 'pending',
        iceQueue: [],
        pc: null,
        dc: null,
        timeoutId: null,
        ackWaiter: null,
        flowWaiter: null,
        allAckWaiter: null,
        receiverAckedBytes: 0
      };

      addTransferRecord({
        id: transferId,
        direction: 'send',
        peerId: peerId,
        peerName: peer.name,
        files: fileMetas,
        label: fileMetas.length === 1 ? fileMetas[0].name : (fileMetas[0].name + ' และอีก ' + (fileMetas.length - 1) + ' ไฟล์'),
        totalSize: totalSize,
        transferred: 0,
        percent: 0,
        speedBps: 0,
        etaText: '',
        startedAt: 0,
        mode: 'waiting',
        state: 'waiting',
        note: 'รอ ' + peer.name + ' กดรับไฟล์…'
      });

      sendSignal({
        type: 'file-offer',
        to: peerId,
        from: selfId,
        fromName: displayName,
        fromIcon: device.icon,
        transferId: transferId,
        files: fileMetas,
        totalSize: totalSize
      });

      return { transferId: transferId };
    }

    function startSenderTransport(transferId) {
      var conn = activeConns[transferId];
      if (!conn || conn.cancelled) return;
      updateTransfer(transferId, { state: 'connecting', note: 'กำลังเชื่อมต่อข้ามเครื่อง (P2P)…' });

      if (typeof RTCPeerConnection === 'undefined') {
        startSenderRelay(transferId);
        return;
      }

      fetchIceConfig().then(function (iceCfg) {
        if (conn.cancelled) return;
        var pc;
        try {
          pc = new RTCPeerConnection({ iceServers: iceCfg.iceServers, iceCandidatePoolSize: 4 });
        } catch (e) {
          startSenderRelay(transferId);
          return;
        }
        conn.pc = pc;
        conn.hasTurn = !!iceCfg.hasTurn;

        var dc;
        try {
          dc = pc.createDataChannel('soc-drop-' + transferId, { ordered: true });
          dc.binaryType = 'arraybuffer';
          dc.bufferedAmountLowThreshold = RTC_LOW_WATER;
        } catch (e) {
          try { pc.close(); } catch (err) {}
          conn.pc = null;
          startSenderRelay(transferId);
          return;
        }
        conn.dc = dc;

        var fellBack = false;
        function fallbackToRelay() {
          if (fellBack || conn.cancelled || conn.mode === 'p2p-open' || conn.mode === 'relay') return;
          fellBack = true;
          if (conn.timeoutId) { clearTimeout(conn.timeoutId); conn.timeoutId = null; }
          try { dc.onopen = dc.onerror = dc.onclose = dc.onmessage = null; dc.close(); } catch (e) {}
          try { pc.onicecandidate = pc.onconnectionstatechange = null; pc.close(); } catch (e) {}
          conn.dc = null;
          conn.pc = null;
          startSenderRelay(transferId);
        }

        conn.timeoutId = setTimeout(fallbackToRelay, RTC_CONNECT_TIMEOUT);

        pc.onicecandidate = function (ev) {
          if (ev.candidate && !conn.cancelled && !fellBack) {
            sendSignal({
              type: 'rtc-ice',
              to: conn.peerId,
              from: selfId,
              transferId: transferId,
              candidate: ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate
            });
          }
        };

        pc.onconnectionstatechange = function () {
          if (pc.connectionState === 'failed') {
            if (conn.mode !== 'p2p-open') fallbackToRelay();
          }
        };

        dc.onmessage = function (ev) {
          if (typeof ev.data !== 'string' || conn.cancelled) return;
          var msg;
          try { msg = JSON.parse(ev.data); } catch (e) { return; }
          if (msg.k === 'flow-ack') {
            conn.receiverAckedBytes = Math.max(conn.receiverAckedBytes || 0, Number(msg.bytes) || 0);
            if (conn.flowWaiter && conn.receiverAckedBytes >= conn.flowWaiter.need) {
              conn.flowWaiter.resolve();
            }
          } else if (msg.k === 'all-ack') {
            if (conn.allAckWaiter) conn.allAckWaiter.resolve();
          }
        };

        dc.onopen = function () {
          if (fellBack || conn.cancelled) return;
          if (conn.timeoutId) { clearTimeout(conn.timeoutId); conn.timeoutId = null; }
          conn.mode = 'p2p-open';
          pumpFilesOverDataChannel(transferId);
        };

        dc.onerror = function () {
          if (conn.mode !== 'p2p-open') fallbackToRelay();
        };

        pc.createOffer().then(function (offer) {
          if (fellBack || conn.cancelled) return;
          return pc.setLocalDescription(offer).then(function () {
            sendSignal({
              type: 'rtc-offer',
              to: conn.peerId,
              from: selfId,
              transferId: transferId,
              sdp: pc.localDescription
            });
          });
        }).catch(fallbackToRelay);
      });
    }

    function waitBufferLow(dc) {
      return new Promise(function (resolve) {
        if (!dc || dc.readyState !== 'open' || dc.bufferedAmount <= RTC_HIGH_WATER) { resolve(); return; }
        var done = false;
        function finish() {
          if (done) return;
          done = true;
          dc.onbufferedamountlow = null;
          clearTimeout(timer);
          resolve();
        }
        dc.onbufferedamountlow = finish;
        var timer = setTimeout(finish, 120);
      });
    }

    function waitFlowAck(conn, needBytes) {
      if ((conn.receiverAckedBytes || 0) >= needBytes) return Promise.resolve();
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
          if (conn.flowWaiter && conn.flowWaiter.need === needBytes) conn.flowWaiter = null;
          reject(new Error('ปลายทางรับข้อมูลช้าหรือขาดการเชื่อมต่อ'));
        }, RTC_FLOW_TIMEOUT);
        conn.flowWaiter = {
          need: needBytes,
          resolve: function () { clearTimeout(timer); conn.flowWaiter = null; resolve(); },
          reject: function (e) { clearTimeout(timer); conn.flowWaiter = null; reject(e); }
        };
      });
    }

    function waitAllAck(conn) {
      return new Promise(function (resolve) {
        var timer = setTimeout(function () {
          conn.allAckWaiter = null;
          resolve();
        }, 12000);
        conn.allAckWaiter = {
          resolve: function () { clearTimeout(timer); conn.allAckWaiter = null; resolve(); }
        };
      });
    }

    function pumpFilesOverDataChannel(transferId) {
      var conn = activeConns[transferId];
      if (!conn || !conn.dc || conn.cancelled) return;
      var dc = conn.dc;
      var startedAt = Date.now();
      var sentTotal = 0;
      var lastUiAt = 0;

      /* clamp chunk size safely to peer SCTP maxMessageSize when reported */
      var maxMsg = conn.pc && conn.pc.sctp && conn.pc.sctp.maxMessageSize ? conn.pc.sctp.maxMessageSize : 262144;
      var chunkSize = Math.min(RTC_CHUNK_SIZE, Math.max(16 * 1024, Math.floor(maxMsg / 2)));

      updateTransfer(transferId, {
        mode: 'p2p',
        state: 'transferring',
        startedAt: startedAt,
        note: 'กำลังส่งตรง P2P (ไม่เก็บไฟล์บนเว็บ)…'
      });

      (async function () {
        try {
          for (var i = 0; i < conn.files.length; i++) {
            if (conn.cancelled || dc.readyState !== 'open') return;
            var file = conn.files[i];
            dc.send(JSON.stringify({ k: 'file-start', idx: i, name: file.name, size: file.size, mime: file.type || 'application/octet-stream' }));

            var offset = 0;
            while (offset < file.size) {
              if (conn.cancelled || dc.readyState !== 'open') return;
              /* strict while-loop backpressure so slow Wi-Fi never overflows the SCTP send queue */
              while (!conn.cancelled && dc.readyState === 'open' && dc.bufferedAmount > RTC_HIGH_WATER) {
                await waitBufferLow(dc);
              }
              if (conn.cancelled || dc.readyState !== 'open') return;

              /* application-level flow window so receiver disk writes never fall > 8 MB behind */
              if (sentTotal - (conn.receiverAckedBytes || 0) >= RTC_FLOW_WINDOW * 2) {
                await waitFlowAck(conn, sentTotal - RTC_FLOW_WINDOW);
                if (conn.cancelled || dc.readyState !== 'open') return;
              }

              var slice = file.slice(offset, Math.min(offset + chunkSize, file.size));
              var buf = await slice.arrayBuffer();
              if (conn.cancelled || dc.readyState !== 'open') return;
              dc.send(buf);
              offset += buf.byteLength;
              sentTotal += buf.byteLength;

              var now = Date.now();
              if (now - lastUiAt > 120 || sentTotal >= conn.totalSize) {
                lastUiAt = now;
                var elapsed = Math.max(0.1, (now - startedAt) / 1000);
                var speed = sentTotal / elapsed;
                updateTransfer(transferId, {
                  transferred: sentTotal,
                  percent: conn.totalSize ? Math.min(100, Math.round((sentTotal / conn.totalSize) * 100)) : 100,
                  speedBps: speed,
                  etaText: formatEta(conn.totalSize - sentTotal, speed)
                });
              }
            }
            dc.send(JSON.stringify({ k: 'file-end', idx: i }));
          }

          if (!conn.cancelled && dc.readyState === 'open') {
            var ackP = waitAllAck(conn);
            dc.send(JSON.stringify({ k: 'all-done' }));
            updateTransfer(transferId, {
              transferred: conn.totalSize,
              percent: 99,
              etaText: '',
              note: 'กำลังยืนยันการบันทึกลงเครื่องปลายทาง…'
            });
            await ackP;
            if (!conn.cancelled) {
              updateTransfer(transferId, {
                transferred: conn.totalSize,
                percent: 100,
                etaText: '',
                state: 'done',
                note: '✓ ส่งไฟล์สำเร็จ (P2P ตรง · ไม่มีการเก็บข้อมูลไว้ในเว็บ)'
              });
              cleanupConn(transferId, false);
              scheduleAutoClear(transferId, 8000);
            }
          }
        } catch (err) {
          if (!conn.cancelled) {
            updateTransfer(transferId, { state: 'error', etaText: '', note: 'ส่งไฟล์ไม่สำเร็จ: ' + (err && err.message ? err.message : 'ขาดการเชื่อมต่อ') });
            cleanupConn(transferId, true);
          }
        }
      })();
    }

    function startSenderRelay(transferId) {
      var conn = activeConns[transferId];
      if (!conn || conn.cancelled) return;
      if (conn.totalSize > RELAY_MAX_TOTAL) {
        sendSignal({ type: 'file-cancel', to: conn.peerId, from: selfId, transferId: transferId, reason: 'too-large-for-relay' });
        updateTransfer(transferId, {
          state: 'error',
          etaText: '',
          note: conn.hasTurn
            ? 'ไม่สามารถสร้างเส้นทางส่งไฟล์ขนาดใหญ่ได้ กรุณาลองกดส่งใหม่อีกครั้ง'
            : 'เน็ตสองฝั่งติดไฟร์วอลล์/NAT และไฟล์ใหญ่เกิน ' + formatBytes(RELAY_MAX_TOTAL) + ' — หากต้องการส่งข้ามเน็ตองค์กร/4G ได้ถึง 1 GB ให้ตั้งค่า Cloudflare TURN (ฟรี) บน Vercel'
        });
        cleanupConn(transferId, true);
        return;
      }

      conn.mode = 'relay';
      var startedAt = Date.now();
      var sentTotal = 0;
      var seq = 0;

      updateTransfer(transferId, {
        mode: 'relay',
        state: 'transferring',
        startedAt: startedAt,
        note: 'กำลังส่งผ่านตัวกลางชั่วคราว (ไม่เก็บไฟล์)…'
      });

      sendSignal({ type: 'relay-start', to: conn.peerId, from: selfId, transferId: transferId });

      function waitAck(expectSeq) {
        return new Promise(function (resolve, reject) {
          var timer = setTimeout(function () {
            if (conn.ackWaiter && conn.ackWaiter.seq === expectSeq) conn.ackWaiter = null;
            reject(new Error('ผู้รับไม่ตอบกลับ (หมดเวลา)'));
          }, RELAY_ACK_TIMEOUT);
          conn.ackWaiter = {
            seq: expectSeq,
            resolve: function () { clearTimeout(timer); conn.ackWaiter = null; resolve(); },
            reject: function (e) { clearTimeout(timer); conn.ackWaiter = null; reject(e); }
          };
        });
      }

      (async function () {
        try {
          for (var i = 0; i < conn.files.length; i++) {
            if (conn.cancelled) return;
            var file = conn.files[i];
            await sendSignal({
              type: 'relay-file-start',
              to: conn.peerId,
              from: selfId,
              transferId: transferId,
              idx: i,
              name: file.name,
              size: file.size,
              mime: file.type || 'application/octet-stream'
            });

            var offset = 0;
            while (offset < file.size) {
              if (conn.cancelled) return;
              var slice = file.slice(offset, Math.min(offset + RELAY_CHUNK_SIZE, file.size));
              var buf = await slice.arrayBuffer();
              if (conn.cancelled) return;
              seq++;
              var needAck = (seq % RELAY_ACK_EVERY === 0) || (offset + buf.byteLength >= file.size);
              var ackPromise = needAck ? waitAck(seq) : null;

              await sendSignal({
                type: 'relay-chunk',
                to: conn.peerId,
                from: selfId,
                transferId: transferId,
                idx: i,
                seq: seq,
                needAck: needAck,
                b64: bytesToBase64(new Uint8Array(buf))
              });

              if (ackPromise) await ackPromise;
              if (conn.cancelled) return;

              offset += buf.byteLength;
              sentTotal += buf.byteLength;
              var elapsed = Math.max(0.1, (Date.now() - startedAt) / 1000);
              var speed = sentTotal / elapsed;
              updateTransfer(transferId, {
                transferred: sentTotal,
                percent: conn.totalSize ? Math.min(100, Math.round((sentTotal / conn.totalSize) * 100)) : 100,
                speedBps: speed,
                etaText: formatEta(conn.totalSize - sentTotal, speed)
              });
            }

            await sendSignal({
              type: 'relay-file-end',
              to: conn.peerId,
              from: selfId,
              transferId: transferId,
              idx: i
            });
          }

          if (!conn.cancelled) {
            await sendSignal({ type: 'relay-done', to: conn.peerId, from: selfId, transferId: transferId });
            updateTransfer(transferId, {
              transferred: conn.totalSize,
              percent: 100,
              etaText: '',
              state: 'done',
              note: '✓ ส่งไฟล์สำเร็จ (ผ่านตัวกลาง · ไม่มีการเก็บข้อมูลไว้ในเว็บ)'
            });
            cleanupConn(transferId, false);
            scheduleAutoClear(transferId, 8000);
          }
        } catch (err) {
          if (!conn.cancelled) {
            updateTransfer(transferId, { state: 'error', etaText: '', note: 'ส่งไฟล์ไม่สำเร็จ: ' + (err && err.message ? err.message : 'ขาดการเชื่อมต่อ') });
            cleanupConn(transferId, true);
          }
        }
      })();
    }

    /* ---------------- Receiver Flow ---------------- */

    async function acceptOffer(transferId, acceptOpts) {
      acceptOpts = acceptOpts || {};
      var idx = -1;
      for (var i = 0; i < incomingOffers.length; i++) {
        if (incomingOffers[i].transferId === transferId) { idx = i; break; }
      }
      if (idx < 0) return;
      var offer = incomingOffers[idx];

      var diskFileHandle = null;
      var diskDirHandle = null;
      var useDisk = false;

      if (acceptOpts.saveToDisk) {
        try {
          if (offer.files.length === 1 && supportsDiskStream()) {
            diskFileHandle = await window.showSaveFilePicker({
              suggestedName: safeFileName(offer.files[0].name)
            });
            useDisk = true;
          } else if (offer.files.length > 1 && supportsDirStream()) {
            diskDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
            useDisk = true;
          }
        } catch (err) {
          /* User cancelled the OS Save dialog — keep the offer open so they can retry or decline */
          if (err && err.name === 'AbortError') return;
          /* Any other error (e.g. non-gesture context) falls back gracefully to download-and-purge */
          useDisk = false;
        }
      }

      /* Re-locate offer in case state changed while save picker was open */
      idx = -1;
      for (var j = 0; j < incomingOffers.length; j++) {
        if (incomingOffers[j].transferId === transferId) { idx = j; break; }
      }
      if (idx < 0) return;
      offer = incomingOffers.splice(idx, 1)[0];

      var assembler = useDisk ? null : createChunkAssembler(offer.files);

      activeConns[transferId] = {
        role: 'receiver',
        peerId: offer.from,
        files: offer.files,
        totalSize: offer.totalSize,
        assembler: assembler,
        useDisk: useDisk,
        diskFileHandle: diskFileHandle,
        diskDirHandle: diskDirHandle,
        diskWritable: null,
        writeChain: Promise.resolve(),
        receivedBytes: 0,
        lastFlowAckBytes: 0,
        cancelled: false,
        mode: 'pending',
        iceQueue: [],
        pc: null,
        dc: null,
        startedAt: Date.now(),
        lastUiAt: 0
      };

      addTransferRecord({
        id: transferId,
        direction: 'receive',
        peerId: offer.from,
        peerName: offer.fromName,
        files: offer.files,
        label: offer.files.length === 1 ? offer.files[0].name : (offer.files[0].name + ' และอีก ' + (offer.files.length - 1) + ' ไฟล์'),
        totalSize: offer.totalSize,
        transferred: 0,
        percent: 0,
        speedBps: 0,
        etaText: '',
        startedAt: Date.now(),
        mode: useDisk ? 'p2p-disk' : 'waiting',
        state: 'connecting',
        note: useDisk ? 'กำลังเชื่อมต่อเพื่อเขียนลงเครื่องโดยตรง (ไม่กิน RAM)…' : ('กำลังเชื่อมต่อกับ ' + offer.fromName + '…')
      });

      sendSignal({
        type: 'file-accept',
        to: offer.from,
        from: selfId,
        transferId: transferId
      });
    }

    function declineOffer(transferId) {
      var idx = -1;
      for (var i = 0; i < incomingOffers.length; i++) {
        if (incomingOffers[i].transferId === transferId) { idx = i; break; }
      }
      if (idx < 0) return;
      var offer = incomingOffers.splice(idx, 1)[0];
      sendSignal({ type: 'file-decline', to: offer.from, from: selfId, transferId: transferId });
      emit();
    }

    function cancelTransfer(transferId) {
      var conn = activeConns[transferId];
      var t = transfers[transferId];
      if (conn) {
        conn.cancelled = true;
        sendSignal({ type: 'file-cancel', to: conn.peerId, from: selfId, transferId: transferId });
        cleanupConn(transferId, true);
      }
      if (t && t.state !== 'done') {
        updateTransfer(transferId, { state: 'cancelled', etaText: '', note: 'ยกเลิกการส่งแล้ว' });
        scheduleAutoClear(transferId, 5000);
      }
    }

    function enqueueDiskStart(conn, fileIdx, meta) {
      conn.writeChain = conn.writeChain.then(async function () {
        if (conn.cancelled) return;
        if (conn.diskWritable) {
          await conn.diskWritable.close();
          conn.diskWritable = null;
        }
        var handle = conn.diskFileHandle;
        if (!handle && conn.diskDirHandle) {
          handle = await conn.diskDirHandle.getFileHandle(safeFileName(meta && meta.name ? meta.name : ('file-' + fileIdx)), { create: true });
        }
        if (handle) {
          conn.diskWritable = await handle.createWritable();
        }
      });
    }

    function enqueueDiskChunk(conn, u8, dc) {
      conn.writeChain = conn.writeChain.then(async function () {
        if (conn.cancelled) return;
        if (conn.diskWritable) {
          await conn.diskWritable.write(u8);
        }
        conn.receivedBytes += u8.byteLength;
        if (dc && dc.readyState === 'open' && (conn.receivedBytes - conn.lastFlowAckBytes >= RTC_FLOW_WINDOW)) {
          conn.lastFlowAckBytes = conn.receivedBytes;
          try { dc.send(JSON.stringify({ k: 'flow-ack', bytes: conn.receivedBytes })); } catch (e) {}
        }
      });
    }

    function enqueueDiskEnd(conn) {
      conn.writeChain = conn.writeChain.then(async function () {
        if (conn.diskWritable) {
          var w = conn.diskWritable;
          conn.diskWritable = null;
          await w.close();
        }
      });
    }

    function handleRtcOffer(payload) {
      var conn = activeConns[payload.transferId];
      if (!conn || conn.role !== 'receiver' || conn.cancelled || typeof RTCPeerConnection === 'undefined') return;
      fetchIceConfig().then(function (iceCfg) {
        if (conn.cancelled) return;
        var pc;
        try {
          pc = new RTCPeerConnection({ iceServers: iceCfg.iceServers, iceCandidatePoolSize: 4 });
        } catch (e) { return; }
        conn.pc = pc;

        pc.onicecandidate = function (ev) {
          if (ev.candidate && !conn.cancelled) {
            sendSignal({
              type: 'rtc-ice',
              to: conn.peerId,
              from: selfId,
              transferId: payload.transferId,
              candidate: ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate
            });
          }
        };

        pc.ondatachannel = function (ev) {
          var dc = ev.channel;
          dc.binaryType = 'arraybuffer';
          conn.dc = dc;
          conn.mode = conn.useDisk ? 'p2p-disk' : 'p2p';
          conn.startedAt = Date.now();
          updateTransfer(payload.transferId, {
            mode: conn.mode,
            state: 'transferring',
            note: conn.useDisk ? 'กำลังเขียนลงเครื่องโดยตรง (P2P · ไม่กิน RAM)…' : 'กำลังรับไฟล์ตรง (P2P)…'
          });

          dc.onmessage = function (msgEv) {
            if (conn.cancelled) return;
            var t = transfers[payload.transferId];
            if (!t) return;
            if (typeof msgEv.data === 'string') {
              var ctrl;
              try { ctrl = JSON.parse(msgEv.data); } catch (e) { return; }
              if (ctrl.k === 'file-start') {
                if (conn.useDisk) enqueueDiskStart(conn, ctrl.idx, ctrl);
                else if (conn.assembler) conn.assembler.startFile(ctrl.idx);
              } else if (ctrl.k === 'file-end') {
                if (conn.useDisk) {
                  enqueueDiskEnd(conn);
                } else if (conn.assembler) {
                  var fin = conn.assembler.finishFile(ctrl.idx);
                  downloadAndPurge(fin);
                }
              } else if (ctrl.k === 'all-done') {
                conn.writeChain.then(function () {
                  if (conn.cancelled) return;
                  try { if (dc.readyState === 'open') dc.send(JSON.stringify({ k: 'all-ack' })); } catch (e) {}
                  updateTransfer(payload.transferId, {
                    transferred: t.totalSize,
                    percent: 100,
                    etaText: '',
                    state: 'done',
                    note: conn.useDisk
                      ? '✓ บันทึกลงเครื่องสำเร็จ (ไม่เก็บข้อมูลไว้ในเว็บ)'
                      : '✓ ดาวน์โหลดสำเร็จ (ล้างข้อมูลชั่วคราวออกจากเว็บแล้ว)'
                  });
                  cleanupConn(payload.transferId, false);
                  scheduleAutoClear(payload.transferId, 8000);
                }).catch(function (err) {
                  if (!conn.cancelled) {
                    updateTransfer(payload.transferId, { state: 'error', etaText: '', note: 'เขียนไฟล์ลงเครื่องไม่สำเร็จ: ' + (err && err.message ? err.message : '') });
                    cleanupConn(payload.transferId, true);
                  }
                });
              }
            } else {
              var u8 = new Uint8Array(msgEv.data);
              var recBytes;
              if (conn.useDisk) {
                enqueueDiskChunk(conn, u8, dc);
                recBytes = Math.min(t.totalSize, (t.transferred || 0) + u8.byteLength);
              } else if (conn.assembler) {
                var prog = conn.assembler.pushChunk(u8);
                recBytes = prog.received;
                if (dc.readyState === 'open' && (recBytes - conn.lastFlowAckBytes >= RTC_FLOW_WINDOW)) {
                  conn.lastFlowAckBytes = recBytes;
                  try { dc.send(JSON.stringify({ k: 'flow-ack', bytes: recBytes })); } catch (e) {}
                }
              } else {
                return;
              }

              var now = Date.now();
              if (now - conn.lastUiAt > 120 || recBytes >= t.totalSize) {
                conn.lastUiAt = now;
                var elapsed = Math.max(0.1, (now - conn.startedAt) / 1000);
                var speed = recBytes / elapsed;
                updateTransfer(payload.transferId, {
                  transferred: recBytes,
                  percent: t.totalSize ? Math.min(100, Math.round((recBytes / t.totalSize) * 100)) : 100,
                  speedBps: speed,
                  etaText: formatEta(t.totalSize - recBytes, speed)
                });
              }
            }
          };
        };

        pc.setRemoteDescription(new RTCSessionDescription(payload.sdp))
          .then(function () {
            var q = conn.iceQueue.splice(0);
            q.forEach(function (c) { pc.addIceCandidate(new RTCIceCandidate(c)).catch(function () {}); });
            return pc.createAnswer();
          })
          .then(function (answer) {
            return pc.setLocalDescription(answer).then(function () {
              sendSignal({
                type: 'rtc-answer',
                to: conn.peerId,
                from: selfId,
                transferId: payload.transferId,
                sdp: pc.localDescription
              });
            });
          })
          .catch(function () {});
      });
    }

    function handleRtcAnswer(payload) {
      var conn = activeConns[payload.transferId];
      if (!conn || conn.role !== 'sender' || !conn.pc || conn.cancelled) return;
      conn.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp))
        .then(function () {
          var q = conn.iceQueue.splice(0);
          q.forEach(function (c) { conn.pc.addIceCandidate(new RTCIceCandidate(c)).catch(function () {}); });
        })
        .catch(function () {});
    }

    function handleRtcIce(payload) {
      var conn = activeConns[payload.transferId];
      if (!conn || !payload.candidate || conn.cancelled) return;
      if (conn.pc && conn.pc.remoteDescription) {
        conn.pc.addIceCandidate(new RTCIceCandidate(payload.candidate)).catch(function () {});
      } else {
        conn.iceQueue.push(payload.candidate);
      }
    }

    /* ---------------- Signal Dispatcher ---------------- */

    function onSignal(payload) {
      if (!payload || payload.to !== selfId || payload.from === selfId) return;
      var type = payload.type;

      if (type === 'file-offer') {
        var totalSize = Number(payload.totalSize) || 0;
        if (totalSize > RTC_MAX_TOTAL) {
          sendSignal({ type: 'file-decline', to: payload.from, from: selfId, transferId: payload.transferId });
          return;
        }
        incomingOffers.unshift({
          transferId: payload.transferId,
          from: payload.from,
          fromName: payload.fromName || 'อุปกรณ์อื่น',
          fromIcon: payload.fromIcon || '💻',
          files: payload.files || [],
          totalSize: totalSize,
          at: Date.now()
        });
        emit();
        if (autoAccept) acceptOffer(payload.transferId, { saveToDisk: false });
        return;
      }

      if (type === 'file-accept') {
        startSenderTransport(payload.transferId);
        return;
      }

      if (type === 'file-decline') {
        updateTransfer(payload.transferId, { state: 'declined', etaText: '', note: 'อีกฝ่ายปฏิเสธการรับไฟล์' });
        cleanupConn(payload.transferId, true);
        scheduleAutoClear(payload.transferId, 6000);
        return;
      }

      if (type === 'file-cancel') {
        incomingOffers = incomingOffers.filter(function (o) { return o.transferId !== payload.transferId; });
        var conn = activeConns[payload.transferId];
        if (conn) { conn.cancelled = true; cleanupConn(payload.transferId, true); }
        if (transfers[payload.transferId] && transfers[payload.transferId].state !== 'done') {
          var msg = payload.reason === 'too-large-for-relay'
            ? 'อีกฝ่ายยกเลิก: เชื่อมต่อตรง (P2P) ไม่ได้ และไฟล์ใหญ่เกิน 8 MB — ลองให้ทั้งสองเครื่องอยู่ Wi-Fi / LAN เดียวกัน'
            : 'อีกฝ่ายยกเลิกการส่งไฟล์';
          updateTransfer(payload.transferId, { state: 'cancelled', etaText: '', note: msg });
          scheduleAutoClear(payload.transferId, 8000);
        } else {
          emit();
        }
        return;
      }

      if (type === 'rtc-offer') { handleRtcOffer(payload); return; }
      if (type === 'rtc-answer') { handleRtcAnswer(payload); return; }
      if (type === 'rtc-ice') { handleRtcIce(payload); return; }

      if (type === 'relay-start') {
        var rc = activeConns[payload.transferId];
        if (!rc || rc.role !== 'receiver' || rc.cancelled) return;
        if (rc.pc) { try { rc.pc.close(); } catch (e) {} rc.pc = null; }
        rc.mode = 'relay';
        rc.startedAt = Date.now();
        updateTransfer(payload.transferId, { mode: 'relay', state: 'transferring', note: 'กำลังรับผ่านตัวกลางชั่วคราว (ไม่เก็บไฟล์)…' });
        return;
      }

      if (type === 'relay-file-start') {
        var rfs = activeConns[payload.transferId];
        if (!rfs || rfs.cancelled) return;
        if (rfs.useDisk) enqueueDiskStart(rfs, payload.idx, payload);
        else if (rfs.assembler) rfs.assembler.startFile(payload.idx);
        return;
      }

      if (type === 'relay-chunk') {
        var rch = activeConns[payload.transferId];
        var rt = transfers[payload.transferId];
        if (!rch || !rt || rch.cancelled) return;
        var bytes = base64ToBytes(payload.b64 || '');
        var recTotal;
        if (rch.useDisk) {
          enqueueDiskChunk(rch, bytes, null);
          recTotal = Math.min(rt.totalSize, (rt.transferred || 0) + bytes.byteLength);
        } else if (rch.assembler) {
          recTotal = rch.assembler.pushChunk(bytes, payload.idx).received;
        } else {
          return;
        }
        if (payload.needAck) {
          rch.writeChain.then(function () {
            if (!rch.cancelled) sendSignal({ type: 'relay-ack', to: payload.from, from: selfId, transferId: payload.transferId, seq: payload.seq });
          });
        }
        var now = Date.now();
        if (now - rch.lastUiAt > 120 || recTotal >= rt.totalSize) {
          rch.lastUiAt = now;
          var elapsed = Math.max(0.1, (now - rch.startedAt) / 1000);
          var speed = recTotal / elapsed;
          updateTransfer(payload.transferId, {
            transferred: recTotal,
            percent: rt.totalSize ? Math.min(100, Math.round((recTotal / rt.totalSize) * 100)) : 100,
            speedBps: speed,
            etaText: formatEta(rt.totalSize - recTotal, speed)
          });
        }
        return;
      }

      if (type === 'relay-ack') {
        var sa = activeConns[payload.transferId];
        if (sa && sa.ackWaiter && sa.ackWaiter.seq === payload.seq) sa.ackWaiter.resolve();
        return;
      }

      if (type === 'relay-file-end') {
        var rfe = activeConns[payload.transferId];
        if (!rfe || rfe.cancelled) return;
        if (rfe.useDisk) {
          enqueueDiskEnd(rfe);
        } else if (rfe.assembler) {
          downloadAndPurge(rfe.assembler.finishFile(payload.idx));
        }
        return;
      }

      if (type === 'relay-done') {
        var rd = activeConns[payload.transferId];
        var tDone = transfers[payload.transferId];
        var chain = rd ? rd.writeChain : Promise.resolve();
        chain.then(function () {
          if (tDone) {
            updateTransfer(payload.transferId, {
              transferred: tDone.totalSize,
              percent: 100,
              etaText: '',
              state: 'done',
              note: '✓ ดาวน์โหลดสำเร็จ (ล้างข้อมูลชั่วคราวออกจากเว็บแล้ว)'
            });
          }
          cleanupConn(payload.transferId, false);
          scheduleAutoClear(payload.transferId, 8000);
        });
        return;
      }

      if (type === 'text-msg') {
        var text = String(payload.text || '').trim();
        if (!text) return;
        messages.unshift({
          id: randomId('msg'),
          text: text.slice(0, 4000),
          fromName: payload.fromName || 'อุปกรณ์อื่น',
          fromIcon: payload.fromIcon || '💻',
          at: Date.now(),
          mine: false
        });
        if (messages.length > 10) messages.pop();
        emit();
      }
    }

    function sendText(peerId, rawText) {
      var text = String(rawText || '').trim().slice(0, 4000);
      if (!text || status !== 'online') return false;
      var peer = peers.filter(function (p) { return p.id === peerId; })[0];
      if (!peer) return false;
      sendSignal({
        type: 'text-msg',
        to: peerId,
        from: selfId,
        fromName: displayName,
        fromIcon: device.icon,
        text: text
      });
      messages.unshift({
        id: randomId('msg'),
        text: text,
        fromName: 'ส่งถึง ' + peer.name,
        fromIcon: peer.icon,
        at: Date.now(),
        mine: true
      });
      if (messages.length > 10) messages.pop();
      emit();
      return true;
    }

    /* ---------------- Connect / Disconnect / Room Switch ---------------- */

    function disconnect() {
      Object.keys(autoClearTimers).forEach(function (id) { clearTimeout(autoClearTimers[id]); });
      autoClearTimers = {};
      Object.keys(activeConns).forEach(function (id) {
        activeConns[id].cancelled = true;
        cleanupConn(id, true);
      });
      incomingOffers = [];
      messages = [];
      peers = [];
      if (channel && sb) {
        var ch = channel;
        channel = null;
        try { ch.untrack(); } catch (e) {}
        try { sb.removeChannel(ch); } catch (e) {}
      }
      status = 'disconnected';
      errorMsg = '';
      emit();
    }

    function connect(nextRoom) {
      if (destroyed) return;
      if (typeof nextRoom === 'string') room = sanitizeRoom(nextRoom);
      var topic = channelTopic(room, allowTeam);
      disconnect();
      if (!sb) {
        status = 'error';
        errorMsg = 'ไม่พบตัวเชื่อมต่อ Supabase Realtime';
        emit();
        return;
      }
      if (!topic) {
        status = 'idle';
        errorMsg = 'กรุณาใส่รหัสห้องอย่างน้อย 4 ตัวอักษร';
        emit();
        return;
      }

      status = 'connecting';
      errorMsg = '';
      emit();

      /* pre-warm ICE/TURN credentials in the background as soon as we join a room */
      fetchIceConfig();
      var ch = sb.channel(topic, {
        config: {
          presence: { key: selfId },
          broadcast: { self: false, ack: false }
        }
      });
      channel = ch;

      ch.on('presence', { event: 'sync' }, function () {
        if (channel !== ch || destroyed) return;
        peers = normalizePeers(ch.presenceState(), selfId);
        emit();
      });

      ch.on('broadcast', { event: 'signal' }, function (msg) {
        if (channel !== ch || destroyed) return;
        onSignal(msg && msg.payload);
      });

      ch.subscribe(function (st) {
        if (channel !== ch || destroyed) return;
        if (st === 'SUBSCRIBED') {
          status = 'online';
          errorMsg = '';
          ch.track(presencePayload()).catch(function () {});
          emit();
        } else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') {
          status = 'error';
          errorMsg = 'เชื่อมต่อห้องส่งไฟล์ไม่สำเร็จ ลองกดเชื่อมต่อใหม่';
          emit();
        } else if (st === 'CLOSED') {
          if (status !== 'disconnected') {
            status = 'disconnected';
            emit();
          }
        }
      });
    }

    function setName(next) {
      var clean = String(next || '').trim().slice(0, 40);
      if (!clean) return;
      displayName = clean;
      try { localStorage.setItem(NAME_STORAGE_KEY, clean); } catch (e) {}
      if (channel && status === 'online') {
        channel.track(presencePayload()).catch(function () {});
      }
      emit();
    }

    function setAutoAccept(val) {
      autoAccept = !!val;
      emit();
    }

    function clearMessages() {
      messages = [];
      emit();
    }

    function onPageHide() {
      if (channel) { try { channel.untrack(); } catch (e) {} }
    }
    if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

    function destroy() {
      destroyed = true;
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
      disconnect();
    }

    return {
      connect: connect,
      disconnect: disconnect,
      destroy: destroy,
      sendFiles: sendFiles,
      sendText: sendText,
      acceptOffer: acceptOffer,
      declineOffer: declineOffer,
      cancelTransfer: cancelTransfer,
      dismissTransfer: dismissTransfer,
      setName: setName,
      setAutoAccept: setAutoAccept,
      clearMessages: clearMessages,
      getSelfId: function () { return selfId; }
    };
  }

  /* ---------------- Snapdrop UI Widget ---------------- */

  function ensureStyles() {
    if (typeof document === 'undefined' || document.getElementById('soc-drop-styles')) return;
    var css = [
      '.sd-wrap { display: flex; flex-direction: column; gap: 13px; color: var(--text); font-size: 13px; }',
      '.sd-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px; }',
      '.sd-title { margin: 0; font-size: 16px; font-weight: 600; display: flex; align-items: center; gap: 8px; }',
      '.sd-sub { font-size: 12.5px; color: var(--dim); margin-top: 3px; line-height: 1.5; }',
      '.sd-pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 99px; font-size: 12px; border: 1px solid var(--line); background: var(--bg-2); color: var(--muted); white-space: nowrap; }',
      '.sd-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dim); flex: none; }',
      '.sd-pill.is-on { border-color: rgba(63,191,143,0.45); background: rgba(63,191,143,0.12); color: var(--ok); }',
      '.sd-pill.is-on .sd-dot { background: var(--ok); box-shadow: 0 0 0 3px rgba(63,191,143,0.22); }',
      '.sd-pill.is-err { border-color: rgba(232,115,95,0.45); background: rgba(232,115,95,0.12); color: var(--danger); }',
      '.sd-pill.is-err .sd-dot { background: var(--danger); }',
      '.sd-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--bg-2); }',
      '.sd-btn { min-height: 36px; padding: 0 12px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel); color: var(--text); cursor: pointer; font-size: 12.5px; font-weight: 500; display: inline-flex; align-items: center; gap: 6px; }',
      '.sd-btn:hover { background: var(--panel-2); border-color: var(--line-2); }',
      '.sd-btn.primary { border-color: var(--accent-line); background: var(--accent-soft); color: var(--accent); }',
      '.sd-btn.ok { border-color: rgba(63,191,143,0.45); background: rgba(63,191,143,0.14); color: var(--ok); }',
      '.sd-btn.danger { border-color: rgba(232,115,95,0.45); background: rgba(232,115,95,0.12); color: var(--danger); }',
      '.sd-input { min-height: 36px; padding: 0 10px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel); color: var(--text); font-size: 13px; }',
      '.sd-mono { font-family: "IBM Plex Mono", monospace; }',
      '.sd-stage { position: relative; min-height: 230px; border-radius: 16px; border: 1.5px dashed var(--line-2); background: radial-gradient(circle at 50% 50%, var(--accent-soft) 0%, transparent 66%), var(--bg-2); padding: 20px 14px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; overflow: hidden; transition: border-color 160ms ease, background 160ms ease; }',
      '.sd-stage.is-drag { border-color: var(--accent); box-shadow: inset 0 0 0 2px var(--accent-soft); }',
      '.sd-ring { position: absolute; left: 50%; top: 50%; border-radius: 50%; border: 1px solid var(--accent-line); opacity: 0.22; pointer-events: none; transform: translate(-50%, -50%); }',
      '.sd-ring.r1 { width: 140px; height: 140px; animation: sdRadar 3.6s ease-out infinite; }',
      '.sd-ring.r2 { width: 250px; height: 250px; animation: sdRadar 3.6s ease-out 1.2s infinite; }',
      '.sd-ring.r3 { width: 370px; height: 370px; animation: sdRadar 3.6s ease-out 2.4s infinite; }',
      '@keyframes sdRadar { 0% { opacity: 0.34; transform: translate(-50%, -50%) scale(0.86); } 100% { opacity: 0; transform: translate(-50%, -50%) scale(1.18); } }',
      '@media (prefers-reduced-motion: reduce) { .sd-ring { animation: none !important; opacity: 0.14; } }',
      '.sd-peers { position: relative; z-index: 1; display: flex; flex-wrap: wrap; justify-content: center; gap: 12px; width: 100%; }',
      '.sd-peer { position: relative; width: 168px; max-width: 100%; padding: 14px 12px; border-radius: 15px; border: 1.5px solid var(--line-2); background: var(--panel); display: flex; flex-direction: column; align-items: center; text-align: center; gap: 7px; cursor: pointer; transition: transform 150ms ease, border-color 150ms ease, box-shadow 150ms ease; }',
      '.sd-peer:hover { transform: translateY(-2px); border-color: var(--accent-line); box-shadow: 0 10px 26px -14px rgba(0,0,0,0.45); }',
      '.sd-peer.is-over { border-color: var(--accent); background: var(--accent-soft); transform: scale(1.03); }',
      '.sd-avatar { width: 52px; height: 52px; border-radius: 50%; display: grid; place-items: center; font-size: 24px; background: var(--accent-soft); border: 1px solid var(--accent-line); position: relative; }',
      '.sd-avatar::after { content: ""; position: absolute; right: 2px; bottom: 2px; width: 10px; height: 10px; border-radius: 50%; background: var(--ok); border: 2px solid var(--panel); }',
      '.sd-peer-name { font-size: 13.5px; font-weight: 600; color: var(--text); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.sd-peer-dev { font-size: 11px; color: var(--dim); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.sd-peer-actions { display: flex; gap: 6px; width: 100%; margin-top: 2px; }',
      '.sd-peer-actions button { flex: 1; min-height: 32px; font-size: 11.5px; padding: 0 6px; justify-content: center; }',
      '.sd-empty { position: relative; z-index: 1; text-align: center; max-width: 420px; display: flex; flex-direction: column; align-items: center; gap: 6px; }',
      '.sd-card { border: 1px solid var(--line); border-radius: 12px; background: var(--bg-2); padding: 11px 13px; display: flex; flex-direction: column; gap: 8px; }',
      '.sd-card.offer { border-color: var(--accent-line); background: var(--accent-soft); }',
      '.sd-prog-track { height: 7px; border-radius: 99px; background: var(--line); overflow: hidden; }',
      '.sd-prog-fill { height: 100%; border-radius: 99px; background: var(--accent); transition: width 120ms linear; }',
      '.sd-qr-box { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; padding: 13px; border-radius: 13px; border: 1px solid var(--accent-line); background: var(--bg-2); }',
      '.sd-qr-canvas { width: 148px; height: 148px; flex: none; border-radius: 10px; background: #fff; padding: 10px; display: grid; place-items: center; }',
      '.sd-msg-text { font-size: 13px; color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere; background: var(--panel); border: 1px solid var(--line); border-radius: 9px; padding: 8px 10px; }',
      '@media (max-width: 480px) { .sd-peer { width: calc(50% - 6px); min-width: 138px; padding: 11px 8px; } }'
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'soc-drop-styles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function fmtTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (e) { return ''; }
  }

  function mount(container, opts) {
    if (!container) return null;
    ensureStyles();
    opts = opts || {};

    var allowTeam = opts.allowTeam !== false;
    var initialRoom = sanitizeRoom(opts.room || (allowTeam ? 'TEAM' : ''));
    var showQr = !allowTeam && !!initialRoom;
    var editingName = false;
    var nameDraft = '';
    var roomInput = initialRoom === 'TEAM' ? '' : initialRoom;
    var textTargetPeerId = null;
    var textDraft = '';
    var noticeText = '';
    var noticeTimer = null;
    var lastState = null;

    var hiddenFileInput = document.createElement('input');
    hiddenFileInput.type = 'file';
    hiddenFileInput.multiple = true;
    hiddenFileInput.style.display = 'none';
    var fileTargetPeerId = null;

    function flash(msg) {
      noticeText = msg;
      if (noticeTimer) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(function () { noticeText = ''; render(); }, 3400);
      if (typeof opts.onFlash === 'function') opts.onFlash(msg);
      render();
    }

    var session = createSession({
      supabase: opts.supabase || (typeof window !== 'undefined' ? window.supabaseClient : null),
      room: initialRoom,
      allowTeam: allowTeam,
      name: opts.name,
      email: opts.email,
      role: opts.role,
      onState: function (st) {
        lastState = st;
        if (textTargetPeerId && !st.peers.some(function (p) { return p.id === textTargetPeerId; })) {
          textTargetPeerId = null;
        }
        render();
      }
    });

    hiddenFileInput.addEventListener('change', function () {
      if (fileTargetPeerId && hiddenFileInput.files && hiddenFileInput.files.length) {
        var res = session.sendFiles(fileTargetPeerId, hiddenFileInput.files);
        if (res && res.error) flash(res.error);
      }
      hiddenFileInput.value = '';
      fileTargetPeerId = null;
    });

    function openFilePickerFor(peerId) {
      fileTargetPeerId = peerId;
      hiddenFileInput.value = '';
      hiddenFileInput.click();
    }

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
          width: 128,
          height: 128,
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
      var activeKey = (activeEl && container.contains(activeEl)) ? activeEl.getAttribute('data-sd') : null;
      var activeSel = activeKey && typeof activeEl.selectionStart === 'number'
        ? { start: activeEl.selectionStart, end: activeEl.selectionEnd } : null;

      var statusCls = st.status === 'online' ? 'is-on' : st.status === 'error' ? 'is-err' : '';
      var statusLabel = st.status === 'online'
        ? 'ออนไลน์ · พบ ' + st.peers.length + ' เครื่อง'
        : st.status === 'connecting' ? 'กำลังเชื่อมต่อ…'
        : st.status === 'error' ? (st.errorMsg || 'เชื่อมต่อไม่สำเร็จ')
        : st.status === 'idle' ? 'ใส่รหัสห้องเพื่อเริ่ม'
        : 'ตัดการเชื่อมต่อแล้ว';

      var roomLabel = st.isTeamRoom ? 'ห้องทีม (Admin Console)' : ('ห้อง ' + (st.room || '—'));
      var dropUrl = !st.isTeamRoom && st.room ? buildDropUrl(window.location.href, st.room) : '';

      var html = '<div class="sd-wrap">';

      /* Header */
      html += '<div class="sd-head">'
        + '<div style="min-width:0;">'
        + '<h2 class="sd-title"><span>📡</span><span>ส่งไฟล์ข้ามเครื่อง (SOC Drop)</span></h2>'
        + '<div class="sd-sub">ตัวกลางส่งไฟล์ตรงระหว่างเครื่อง (ไม่เกิน 1 GB ต่อครั้ง) — ไม่เก็บไฟล์และไม่เก็บประวัติไว้บนเว็บ เมื่อส่งเสร็จระบบล้างออกจากหน่วยความจำทันที</div>'
        + '</div>'
        + '<span class="sd-pill ' + statusCls + '"><span class="sd-dot"></span><span>' + escapeHtml(statusLabel) + '</span></span>'
        + '</div>';

      /* Controls & Room Bar */
      html += '<div class="sd-bar">';
      html += '<div style="display:flex;align-items:center;gap:7px;flex:1 1 200px;min-width:0;">'
        + '<span style="font-size:17px;">' + escapeHtml(st.device.icon) + '</span>';
      if (editingName) {
        html += '<input type="text" data-sd="name-input" class="sd-input" maxlength="40" value="' + escapeHtml(nameDraft || st.name) + '" style="flex:1;min-width:120px;">'
          + '<button type="button" class="sd-btn primary" data-sd="save-name">บันทึก</button>';
      } else {
        html += '<div style="min-width:0;">'
          + '<div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">คุณคือ: ' + escapeHtml(st.name) + '</div>'
          + '<div style="font-size:11px;color:var(--dim);">' + escapeHtml(st.device.label) + ' · ' + escapeHtml(roomLabel) + '</div>'
          + '</div>'
          + '<button type="button" class="sd-btn" data-sd="edit-name" style="margin-left:4px;min-height:30px;padding:0 9px;font-size:11.5px;">เปลี่ยนชื่อ</button>';
      }
      html += '</div>';

      html += '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">';
      if (allowTeam) {
        html += '<button type="button" class="sd-btn ' + (st.isTeamRoom ? 'primary' : '') + '" data-sd="join-team">ห้องทีม</button>';
      }
      html += '<button type="button" class="sd-btn ' + (!st.isTeamRoom && showQr ? 'primary' : '') + '" data-sd="make-qr">🔢 สร้างโค้ดเลข / QR</button>';
      html += '<div style="display:inline-flex;align-items:center;gap:4px;">'
        + '<input type="text" data-sd="room-input" class="sd-input sd-mono" placeholder="โค้ดเลข 6 หลัก" maxlength="16" value="' + escapeHtml(roomInput) + '" style="width:124px;text-transform:uppercase;">'
        + '<button type="button" class="sd-btn" data-sd="join-room">เชื่อมโค้ด</button>'
        + '</div>';
      html += '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--muted);cursor:pointer;padding:0 4px;">'
        + '<input type="checkbox" data-sd="auto-accept" ' + (st.autoAccept ? 'checked' : '') + '>'
        + '<span>รับอัตโนมัติ</span></label>';
      if (st.status === 'online' || st.status === 'connecting') {
        html += '<button type="button" class="sd-btn" data-sd="disconnect">พักการเชื่อมต่อ</button>';
      } else {
        html += '<button type="button" class="sd-btn primary" data-sd="reconnect">เชื่อมต่อ</button>';
      }
      html += '</div></div>';

      /* Private Room QR Drawer */
      if (showQr && !st.isTeamRoom && st.room) {
        html += '<div class="sd-qr-box">'
          + '<div class="sd-qr-canvas" data-sd="qr-box"></div>'
          + '<div style="flex:1 1 200px;min-width:0;display:flex;flex-direction:column;gap:7px;">'
          + '<div style="font-size:12px;color:var(--dim);">โค้ดเลขเชื่อมข้ามเครื่อง (คนละเน็ตก็เชื่อมได้ — สแกน QR หรือพิมพ์เลขนี้ในอีกเครื่อง)</div>'
          + '<div class="sd-mono" style="font-size:26px;font-weight:700;letter-spacing:5px;color:var(--accent);">' + escapeHtml(st.room) + '</div>'
          + '<div class="sd-mono" style="font-size:11px;color:var(--muted);overflow-wrap:anywhere;">' + escapeHtml(dropUrl) + '</div>'
          + '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:2px;">'
          + '<button type="button" class="sd-btn primary" data-sd="copy-url">คัดลอกลิงก์</button>'
          + '<button type="button" class="sd-btn" data-sd="new-room">สุ่มรหัสใหม่</button>'
          + '<button type="button" class="sd-btn" data-sd="hide-qr">ซ่อน QR</button>'
          + '</div></div></div>';
      }

      if (noticeText) {
        html += '<div style="padding:8px 12px;border-radius:10px;border:1px solid var(--accent-line);background:var(--accent-soft);color:var(--accent);font-size:12.5px;">' + escapeHtml(noticeText) + '</div>';
      }

      /* Incoming Offers */
      if (st.incomingOffers.length) {
        var canStreamSingle = supportsDiskStream();
        var canStreamMulti = supportsDirStream();
        st.incomingOffers.forEach(function (of) {
          var label = of.files.length === 1
            ? of.files[0].name
            : (of.files[0].name + ' และอีก ' + (of.files.length - 1) + ' ไฟล์');
          var canStreamThis = (of.files.length === 1 && canStreamSingle) || (of.files.length > 1 && canStreamMulti);
          var isLarge = of.totalSize >= STREAM_PROMPT_THRESHOLD;
          var primaryDisk = isLarge && canStreamThis;

          html += '<div class="sd-card offer" data-sd-offer="' + escapeHtml(of.transferId) + '">'
            + '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;">'
            + '<div style="min-width:0;">'
            + '<div style="font-weight:600;color:var(--text);">' + escapeHtml(of.fromIcon) + ' ' + escapeHtml(of.fromName) + ' ต้องการส่งไฟล์ให้คุณ</div>'
            + '<div style="font-size:12.5px;color:var(--muted);margin-top:2px;overflow-wrap:anywhere;">📄 ' + escapeHtml(label) + ' (' + escapeHtml(formatBytes(of.totalSize)) + ')</div>'
            + (primaryDisk ? '<div style="font-size:11.5px;color:var(--ok);margin-top:2px;">ไฟล์ขนาดใหญ่: แนะนำเลือกที่เก็บเพื่อเขียนลงดิสก์โดยตรง (ไม่กิน RAM)</div>' : '')
            + (isLarge && !canStreamThis ? '<div style="font-size:11.5px;color:var(--warn);margin-top:2px;">หมายเหตุ: เบราว์เซอร์นี้ไม่รองรับสตรีมลงดิสก์โดยตรง แนะนำใช้ Chrome/Edge บนคอมสำหรับไฟล์ใหญ่มาก</div>' : '')
            + '</div>'
            + '<div style="display:flex;flex-wrap:wrap;gap:7px;">';
          if (primaryDisk) {
            html += '<button type="button" class="sd-btn ok" data-sd="accept-disk" data-id="' + escapeHtml(of.transferId) + '">💾 เลือกที่เซฟและรับไฟล์</button>'
              + '<button type="button" class="sd-btn" data-sd="accept" data-id="' + escapeHtml(of.transferId) + '">ดาวน์โหลดปกติ</button>';
          } else {
            html += '<button type="button" class="sd-btn ok" data-sd="accept" data-id="' + escapeHtml(of.transferId) + '">✓ รับไฟล์</button>';
            if (canStreamThis) {
              html += '<button type="button" class="sd-btn" data-sd="accept-disk" data-id="' + escapeHtml(of.transferId) + '">💾 เลือกที่เซฟ</button>';
            }
          }
          html += '<button type="button" class="sd-btn danger" data-sd="decline" data-id="' + escapeHtml(of.transferId) + '">✕ ปฏิเสธ</button>'
            + '</div></div></div>';
        });
      }

      /* Snapdrop Radar Stage */
      html += '<div class="sd-stage" data-sd="stage">'
        + '<div class="sd-ring r1"></div><div class="sd-ring r2"></div><div class="sd-ring r3"></div>';

      if (st.peers.length) {
        html += '<div class="sd-peers">';
        st.peers.forEach(function (p) {
          html += '<div class="sd-peer" data-sd="peer" data-peer-id="' + escapeHtml(p.id) + '" title="คลิกหรือลากไฟล์มาวางเพื่อส่งให้ ' + escapeHtml(p.name) + '">'
            + '<div class="sd-avatar">' + escapeHtml(p.icon) + '</div>'
            + '<div class="sd-peer-name">' + escapeHtml(p.name) + '</div>'
            + '<div class="sd-peer-dev">' + escapeHtml(p.deviceLabel || 'ออนไลน์') + '</div>'
            + '<div class="sd-peer-actions">'
            + '<button type="button" class="sd-btn primary" data-sd="pick-file" data-peer-id="' + escapeHtml(p.id) + '">📎 ส่งไฟล์</button>'
            + '<button type="button" class="sd-btn" data-sd="open-text" data-peer-id="' + escapeHtml(p.id) + '">💬</button>'
            + '</div></div>';
        });
        html += '</div>';
        html += '<div style="position:relative;z-index:1;font-size:12px;color:var(--muted);">ลากไฟล์มาวางบนการ์ดอุปกรณ์ หรือกดปุ่ม <b>ส่งไฟล์</b> (สูงสุด 1 GB) / <b>💬</b> เพื่อส่งข้อความ</div>';
      } else {
        html += '<div class="sd-empty">'
          + '<div class="sd-avatar" style="width:60px;height:60px;font-size:28px;">' + escapeHtml(st.device.icon) + '</div>'
          + '<div style="font-size:14px;font-weight:600;margin-top:4px;">'
          + (st.status === 'online'
            ? (st.isTeamRoom ? 'กำลังรอเครื่องอื่นในห้องทีม…' : ('กำลังรอเครื่องอื่นในห้อง ' + escapeHtml(st.room) + '…'))
            : 'ยังไม่ได้เชื่อมต่อห้องส่งไฟล์')
          + '</div>'
          + '<div style="font-size:12.5px;color:var(--muted);line-height:1.55;">'
          + (st.isTeamRoom
            ? 'ให้อีกคนเปิดหน้า <b>ตั้งค่าระบบ</b> นี้พร้อมกัน หรือกด <b>สร้าง QR / ห้องชั่วคราว</b> เพื่อให้มือถือสแกนส่งไฟล์ได้โดยไม่ต้องล็อกอิน'
            : 'สแกน QR ด้านบน หรือพิมพ์รหัสห้อง <b>' + escapeHtml(st.room || '—') + '</b> ในหน้าส่งไฟล์ของอีกเครื่อง')
          + '</div></div>';
      }
      html += '</div>';

      /* Quick Text Composer */
      if (textTargetPeerId) {
        var targetPeer = st.peers.filter(function (p) { return p.id === textTargetPeerId; })[0];
        if (targetPeer) {
          html += '<div class="sd-card" style="border-color:var(--accent-line);">'
            + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">'
            + '<div style="font-weight:600;">💬 ส่งข้อความ / ลิงก์ ให้ ' + escapeHtml(targetPeer.name) + '</div>'
            + '<button type="button" class="sd-btn" data-sd="close-text" style="min-height:28px;padding:0 9px;font-size:11.5px;">ปิด</button>'
            + '</div>'
            + '<div style="display:flex;gap:8px;">'
            + '<input type="text" data-sd="text-input" class="sd-input" value="' + escapeHtml(textDraft) + '" placeholder="วางลิงก์ หรือพิมพ์ข้อความที่ต้องการส่งข้ามเครื่อง…" style="flex:1;min-width:0;">'
            + '<button type="button" class="sd-btn primary" data-sd="send-text">ส่ง</button>'
            + '</div></div>';
        }
      }

      /* Active Transfers (auto-cleared after completion; zero file bytes retained) */
      if (st.transfers.length) {
        html += '<div style="display:flex;flex-direction:column;gap:7px;">';
        st.transfers.forEach(function (t) {
          var badge = t.mode === 'p2p-disk'
            ? '<span style="font-size:11px;padding:2px 7px;border-radius:99px;background:rgba(63,191,143,0.14);color:var(--ok);">P2P · สตรีมลงดิสก์</span>'
            : t.mode === 'p2p'
            ? '<span style="font-size:11px;padding:2px 7px;border-radius:99px;background:rgba(63,191,143,0.14);color:var(--ok);">P2P ตรง</span>'
            : t.mode === 'relay'
            ? '<span style="font-size:11px;padding:2px 7px;border-radius:99px;background:rgba(217,180,92,0.16);color:var(--warn);">ผ่านตัวกลาง</span>'
            : '';
          var dirIcon = t.direction === 'send' ? '↑ ส่งให้ ' : '↓ รับจาก ';
          var fillColor = t.state === 'done' ? 'var(--ok)' : t.state === 'error' || t.state === 'declined' ? 'var(--danger)' : 'var(--accent)';
          var speedPart = t.state === 'transferring' && t.speedBps > 0
            ? (' · ' + formatBytes(t.speedBps) + '/s' + (t.etaText ? ' · ' + t.etaText : ''))
            : '';
          var active = t.state === 'waiting' || t.state === 'connecting' || t.state === 'transferring';

          html += '<div class="sd-card" data-sd-tx="' + escapeHtml(t.id) + '" data-sd-state="' + escapeHtml(t.state) + '">'
            + '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;">'
            + '<div style="min-width:0;flex:1;">'
            + '<div style="font-weight:600;overflow-wrap:anywhere;">' + dirIcon + escapeHtml(t.peerName) + ' · ' + escapeHtml(t.label) + ' ' + badge + '</div>'
            + '<div style="font-size:11.5px;color:var(--muted);margin-top:2px;">' + escapeHtml(t.note || '') + ' (' + escapeHtml(formatBytes(t.transferred)) + ' / ' + escapeHtml(formatBytes(t.totalSize)) + speedPart + ')</div>'
            + '</div>'
            + (active
              ? '<button type="button" class="sd-btn danger" data-sd="cancel-tx" data-id="' + escapeHtml(t.id) + '" style="min-height:30px;padding:0 10px;font-size:11.5px;">ยกเลิก</button>'
              : '<button type="button" class="sd-btn" data-sd="dismiss-tx" data-id="' + escapeHtml(t.id) + '" style="min-height:28px;padding:0 9px;font-size:11px;">ปิด</button>')
            + '</div>'
            + '<div class="sd-prog-track"><div class="sd-prog-fill" style="width:' + t.percent + '%;background:' + fillColor + ';"></div></div>'
            + '</div>';
        });
        html += '</div>';
      }

      /* Ephemeral text messages (not persisted anywhere) */
      if (st.messages.length) {
        html += '<div class="sd-card">'
          + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">'
          + '<div style="font-weight:600;">ข้อความชั่วคราว (หายทันทีเมื่อปิดหน้า)</div>'
          + '<button type="button" class="sd-btn" data-sd="clear-msgs" style="min-height:28px;padding:0 9px;font-size:11.5px;">ล้างข้อความ</button>'
          + '</div>';
        st.messages.forEach(function (m) {
          html += '<div style="display:flex;flex-direction:column;gap:5px;padding:8px 10px;border-radius:10px;border:1px solid var(--line);background:var(--panel);">'
            + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">'
            + '<span style="font-size:11.5px;color:var(--dim);">' + escapeHtml(m.fromIcon) + ' ' + escapeHtml(m.fromName) + ' · ' + escapeHtml(fmtTime(m.at)) + '</span>'
            + '<button type="button" class="sd-btn" data-sd="copy-msg" data-msg-id="' + escapeHtml(m.id) + '" style="min-height:26px;padding:0 8px;font-size:11px;">คัดลอก</button>'
            + '</div>'
            + '<div class="sd-msg-text">' + escapeHtml(m.text) + '</div>'
            + '</div>';
        });
        html += '</div>';
      }

      html += '</div>';

      container.innerHTML = html;
      container.appendChild(hiddenFileInput);

      /* Draw QR if drawer visible */
      var qrEl = container.querySelector('[data-sd="qr-box"]');
      if (qrEl && dropUrl) renderQrInto(qrEl, dropUrl);

      /* Wire DOM Events */
      var nameIn = container.querySelector('[data-sd="name-input"]');
      if (nameIn) {
        nameIn.addEventListener('input', function () { nameDraft = nameIn.value; });
        nameIn.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { editingName = false; nameDraft = ''; session.setName(nameIn.value); }
        });
      }

      var saveNameBtn = container.querySelector('[data-sd="save-name"]');
      if (saveNameBtn && nameIn) {
        saveNameBtn.addEventListener('click', function () { editingName = false; nameDraft = ''; session.setName(nameIn.value); });
      }

      var editNameBtn = container.querySelector('[data-sd="edit-name"]');
      if (editNameBtn) editNameBtn.addEventListener('click', function () {
        editingName = true;
        nameDraft = st.name;
        render();
        var ni = container.querySelector('[data-sd="name-input"]');
        if (ni) { ni.focus(); ni.select(); }
      });

      var joinTeamBtn = container.querySelector('[data-sd="join-team"]');
      if (joinTeamBtn) {
        joinTeamBtn.addEventListener('click', function () {
          showQr = false;
          roomInput = '';
          session.connect('TEAM');
        });
      }

      var makeQrBtn = container.querySelector('[data-sd="make-qr"]');
      if (makeQrBtn) {
        makeQrBtn.addEventListener('click', function () {
          if (st.isTeamRoom || !st.room) {
            var code = generateRoomCode(6);
            roomInput = code;
            showQr = true;
            session.connect(code);
          } else {
            showQr = !showQr;
            render();
          }
        });
      }

      var newRoomBtn = container.querySelector('[data-sd="new-room"]');
      if (newRoomBtn) {
        newRoomBtn.addEventListener('click', function () {
          var code = generateRoomCode(6);
          roomInput = code;
          showQr = true;
          session.connect(code);
        });
      }

      var hideQrBtn = container.querySelector('[data-sd="hide-qr"]');
      if (hideQrBtn) hideQrBtn.addEventListener('click', function () { showQr = false; render(); });

      var copyUrlBtn = container.querySelector('[data-sd="copy-url"]');
      if (copyUrlBtn && dropUrl) copyUrlBtn.addEventListener('click', function () { copyToClipboard(dropUrl, '✓ คัดลอกลิงก์ห้องส่งไฟล์แล้ว'); });

      var roomIn = container.querySelector('[data-sd="room-input"]');
      if (roomIn) {
        roomIn.addEventListener('input', function () { roomInput = roomIn.value; });
        roomIn.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') {
            var code = sanitizeRoom(roomIn.value);
            if (!code || code.length < 4) { flash('รหัสห้องต้องมีอย่างน้อย 4 ตัวอักษร'); return; }
            roomInput = code;
            showQr = code !== 'TEAM';
            session.connect(code);
          }
        });
      }

      var joinRoomBtn = container.querySelector('[data-sd="join-room"]');
      if (joinRoomBtn && roomIn) {
        joinRoomBtn.addEventListener('click', function () {
          var code = sanitizeRoom(roomIn.value);
          if (!code || code.length < 4) { flash('รหัสห้องต้องมีอย่างน้อย 4 ตัวอักษร'); return; }
          roomInput = code;
          showQr = code !== 'TEAM';
          session.connect(code);
        });
      }

      var autoCb = container.querySelector('[data-sd="auto-accept"]');
      if (autoCb) autoCb.addEventListener('change', function () { session.setAutoAccept(autoCb.checked); });

      var discBtn = container.querySelector('[data-sd="disconnect"]');
      if (discBtn) discBtn.addEventListener('click', function () { session.disconnect(); });

      var reconnBtn = container.querySelector('[data-sd="reconnect"]');
      if (reconnBtn) reconnBtn.addEventListener('click', function () { session.connect(st.room || (allowTeam ? 'TEAM' : generateRoomCode(6))); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="accept"]'), function (b) {
        b.addEventListener('click', function () { session.acceptOffer(b.getAttribute('data-id'), { saveToDisk: false }); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="accept-disk"]'), function (b) {
        b.addEventListener('click', function () { session.acceptOffer(b.getAttribute('data-id'), { saveToDisk: true }); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="decline"]'), function (b) {
        b.addEventListener('click', function () { session.declineOffer(b.getAttribute('data-id')); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="cancel-tx"]'), function (b) {
        b.addEventListener('click', function () { session.cancelTransfer(b.getAttribute('data-id')); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="dismiss-tx"]'), function (b) {
        b.addEventListener('click', function () { session.dismissTransfer(b.getAttribute('data-id')); });
      });

      var clearBtn = container.querySelector('[data-sd="clear-msgs"]');
      if (clearBtn) clearBtn.addEventListener('click', function () { session.clearMessages(); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="copy-msg"]'), function (b) {
        b.addEventListener('click', function () {
          var id = b.getAttribute('data-msg-id');
          var found = st.messages.filter(function (m) { return m.id === id; })[0];
          if (found) copyToClipboard(found.text, '✓ คัดลอกข้อความแล้ว');
        });
      });

      /* Peer cards: click + drag-and-drop */
      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="peer"]'), function (card) {
        var pid = card.getAttribute('data-peer-id');
        card.addEventListener('click', function (e) {
          if (e.target.closest('button')) return;
          openFilePickerFor(pid);
        });
        card.addEventListener('dragover', function (e) {
          e.preventDefault();
          e.stopPropagation();
          card.classList.add('is-over');
        });
        card.addEventListener('dragleave', function () {
          card.classList.remove('is-over');
        });
        card.addEventListener('drop', function (e) {
          e.preventDefault();
          e.stopPropagation();
          card.classList.remove('is-over');
          if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
            var res = session.sendFiles(pid, e.dataTransfer.files);
            if (res && res.error) flash(res.error);
          }
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="pick-file"]'), function (b) {
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          openFilePickerFor(b.getAttribute('data-peer-id'));
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="open-text"]'), function (b) {
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          var pid = b.getAttribute('data-peer-id');
          textTargetPeerId = textTargetPeerId === pid ? null : pid;
          render();
          var ti = container.querySelector('[data-sd="text-input"]');
          if (ti) ti.focus();
        });
      });

      var closeTextBtn = container.querySelector('[data-sd="close-text"]');
      if (closeTextBtn) closeTextBtn.addEventListener('click', function () { textTargetPeerId = null; render(); });

      var textIn = container.querySelector('[data-sd="text-input"]');
      var sendTextBtn = container.querySelector('[data-sd="send-text"]');
      function doSendText() {
        if (!textIn || !textTargetPeerId) return;
        if (session.sendText(textTargetPeerId, textIn.value)) {
          textDraft = '';
          textIn.value = '';
          flash('✓ ส่งข้อความแล้ว');
        }
      }
      if (sendTextBtn) sendTextBtn.addEventListener('click', doSendText);
      if (textIn) {
        textIn.addEventListener('input', function () { textDraft = textIn.value; });
        textIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') doSendText(); });
      }

      if (activeKey) {
        var restore = container.querySelector('[data-sd="' + activeKey + '"]');
        if (restore && restore.focus) {
          restore.focus();
          if (activeSel && restore.setSelectionRange) {
            try { restore.setSelectionRange(activeSel.start, activeSel.end); } catch (e) {}
          }
        }
      }

      /* Stage-level drag-and-drop */
      var stage = container.querySelector('[data-sd="stage"]');
      if (stage) {
        stage.addEventListener('dragover', function (e) {
          e.preventDefault();
          stage.classList.add('is-drag');
        });
        stage.addEventListener('dragleave', function (e) {
          if (e.target === stage) stage.classList.remove('is-drag');
        });
        stage.addEventListener('drop', function (e) {
          e.preventDefault();
          stage.classList.remove('is-drag');
          if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
          if (st.peers.length === 1) {
            var res = session.sendFiles(st.peers[0].id, e.dataTransfer.files);
            if (res && res.error) flash(res.error);
          } else if (st.peers.length > 1) {
            flash('กรุณาลากไฟล์ไปวางบนการ์ดอุปกรณ์ที่ต้องการส่ง');
          } else {
            flash('ยังไม่พบอุปกรณ์อื่นในห้องนี้');
          }
        });
      }
    }

    if (initialRoom) session.connect(initialRoom);
    else {
      lastState = {
        selfId: session.getSelfId(), name: opts.name || defaultDisplayName(opts.email, detectDevice()),
        device: detectDevice(), room: '', isTeamRoom: false, allowTeam: allowTeam,
        status: 'idle', errorMsg: '', autoAccept: false, peers: [], incomingOffers: [],
        transfers: [], messages: []
      };
      render();
    }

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
    MAX_BYTES: RTC_MAX_TOTAL,
    RELAY_MAX_BYTES: RELAY_MAX_TOTAL,
    sanitizeRoom: sanitizeRoom,
    generateRoomCode: generateRoomCode,
    channelTopic: channelTopic,
    formatBytes: formatBytes,
    formatEta: formatEta,
    detectDevice: detectDevice,
    bytesToBase64: bytesToBase64,
    base64ToBytes: base64ToBytes,
    normalizePeers: normalizePeers,
    buildDropUrl: buildDropUrl,
    createChunkAssembler: createChunkAssembler,
    createSession: createSession,
    mount: mount
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCDrop = api;
})(typeof window !== 'undefined' ? window : globalThis);
