/* KX-Bridge "cockpit" theme.
 * ES5 only (var/function, no arrows, no template literals): OrcaSlicer's
 * device tab renders this page in an old, frozen Chromium.
 * Talks to the same endpoints as the stock theme; screens not rebuilt yet
 * (file browser, settings, console) link to /classic. */
(function () {
  'use strict';

  var POLL_MS = 2000, POLL_HIDDEN_MS = 10000;
  var S = {};               // last /api/state
  var printers = [];        // /kx/printers
  var others = {};          // printer id -> last /api/state of the other printers
  var events = [];          // merged /kx/events, newest first
  var profiles = {};        // slot index -> {vendor, name}
  var spool = null;         // {map: {slot: spoolId}, byId: {id: spool}} when Spoolman is set up
  var step = 1;
  var tick = 0;
  var lastActive = null, filKey = '', histKey = '';
  var cam = {wanted: true, failed: false};
  var lastRead = +(localStorage.getItem('kxLastRead') || 0);

  // ── helpers ──────────────────────────────────────────────────────────────
  function $(id) { return document.getElementById(id); }
  function show(id, on) { var e = $(id); if (e && e.hidden === !!on) e.hidden = !on; }
  function setText(id, t) { var e = $(id); if (e && e.textContent !== t) e.textContent = t; }
  function setHtml(id, h) { var e = $(id); if (e && e._h !== h) { e.innerHTML = h; e._h = h; } }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
    });
  }
  function ic(n) { return '<svg class="i"><use href="#i-' + n + '"/></svg>'; }
  function api(path, body) {
    var opt = body === undefined ? {} :
      {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)};
    return fetch(path, opt).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || j.error) throw new Error((j.error && (j.error.message || j.error)) || ('HTTP ' + r.status));
        return j;
      });
    });
  }
  var toastTimer;
  function toast(msg, isErr) {
    var t = $('toast');
    t.textContent = msg; t.className = 'toast' + (isErr ? ' err' : ''); t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3500);
  }
  function fail(e) { toast(String(e && e.message || e), true); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function dur(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60);
    if (h) return h + 'h' + (m ? ' ' + m + 'm' : '');
    return m ? m + 'm' : '<1m';
  }
  function clock(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function when(ms) {
    var d = new Date(ms), now = new Date();
    var day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ms >= day) return clock(d);
    if (ms >= day - 864e5) return 'Yesterday';
    if (ms >= day - 6 * 864e5) return d.toLocaleDateString('en', {weekday: 'short'});
    return d.toLocaleDateString('en', {day: 'numeric', month: 'short'});
  }
  function hex(rgb) {
    rgb = rgb || [0, 0, 0];
    return '#' + [0, 1, 2].map(function (i) { return ('0' + (+rgb[i] || 0).toString(16)).slice(-2); }).join('');
  }

  // ── state model ──────────────────────────────────────────────────────────
  var PREP = {
    preheating: 'Preheating', auto_leveling: 'Leveling', checking: 'Checking',
    nozzle_heating: 'Heating nozzle', nozzle_cooling: 'Cooling nozzle', nozzle_wiping: 'Wiping nozzle',
    nozzle_purging: 'Purging', hotbed_heating: 'Heating bed', z_offset_calibrating: 'Calibrating Z',
    frequency_sweeping: 'Vibration test', extfilbox_filament_feeding: 'Loading filament',
    hotbed_cooling_off: 'Cooling bed', stopping: 'Stopping', pausing: 'Pausing', resuming: 'Resuming'
  };
  function stateInfo(s) {
    var k = s.kobra_state, p = s.print_state;
    if (s.connection_error || k === 'offline') return {t: 'Offline', c: 'err'};
    if (PREP[k]) return {t: PREP[k], c: k === 'pausing' ? 'warn' : 'ok', active: true};
    if (p === 'paused') return {t: 'Paused', c: 'warn', active: true, paused: true};
    if (p === 'printing') return {t: 'Printing', c: 'ok', active: true};
    if (p === 'complete') return {t: 'Finished', c: 'ok'};
    if (p === 'error') return {t: 'Failed', c: 'err'};
    return {t: 'Idle', c: 'tx3'};
  }

  // ── render ───────────────────────────────────────────────────────────────
  function render() {
    var s = S, si = stateInfo(s), active = !!si.active;
    var cur = currentPrinter();
    setText('psw-name', s.printer_name || (cur && cur.name) || 'Printer');
    setText('psw-ip', cur ? cur.printer_ip : '');
    $('psw-dot').className = 'dot ' + si.c;

    show('conn', !!s.connection_error);
    setText('conn-t', 'Printer not reachable' +
      (typeof s.connection_error === 'string' && s.connection_error ? ': ' + s.connection_error : ''));

    // status
    var pct = $('pct');
    if (active) {
      pct.className = 'pct num';
      setHtml('pct', Math.floor((s.progress || 0) * 100) + '<small>%</small>');
    } else {
      pct.className = 'pct word';
      pct._h = null; pct.textContent = si.t;
    }
    $('status').className = 'status' + (active ? '' : ' idle');
    $('st').className = 'st ' + si.c;
    show('st', active);
    setText('st-t', si.t);
    var fn = s.filename;
    if (!active) fn = s.connection_error ? 'Printer not reachable' :
      si.t === 'Failed' ? (s.pause_msg || 'The last print failed') : 'Ready to print';
    setText('fn', fn || '');
    var left = active ? (s.remain_time || 0) : 0;
    show('eta', left > 0);
    setText('eta-left', dur(left) + ' left');
    setText('eta-at', 'ETA ' + clock(new Date(Date.now() + left * 1000)));
    show('pbar-wrap', active);
    $('pbar').style.width = Math.min(100, (s.progress || 0) * 100) + '%';
    show('marks', active);
    setText('m-layer', s.total_layers ? 'Layer ' + s.curr_layer + ' / ' + s.total_layers : '');
    setText('m-elapsed', s.print_duration ? dur(s.print_duration) + ' elapsed' : '');
    setText('m-z', s.z_mm ? 'Z ' + (+s.z_mm).toFixed(1) + ' mm' : '');

    // actions (inline + mobile sticky bar)
    show('acts', active); show('sticky', active);
    var btns = document.querySelectorAll('[data-act="pause"]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute('data-mode', si.paused ? 'resume' : 'pause');
      btns[i].querySelector('use').setAttribute('href', si.paused ? '#i-play' : '#i-pause');
      btns[i].querySelector('span').textContent = si.paused ? 'Resume' : 'Pause';
    }

    // banners
    var alertOn = !!s.pause_msg && (si.paused || si.t === 'Failed');
    show('alert', alertOn);
    setText('alert-t', s.pause_msg || '');
    setText('alert-d', s.error_code ? 'Code ' + s.error_code : '');
    show('ready', !!s.file_ready && !active);
    setText('ready-name', s.file_ready || '');

    renderFilament(active);
    renderControl(active);
    renderOthers();
    camOnState(active);

    if (lastActive !== null && lastActive !== active) loadHistory();
    lastActive = active;
  }

  function usedTools() {
    // Paint index N prints from slot N (see AmsFilamentMixin._used_loaded_slots).
    var jf = S.job_filaments;
    if (!jf || !jf.length) return null;
    var used = {};
    for (var i = 0; i < jf.length; i++) if (jf[i].is_used) used[jf[i].slot_index] = 'T' + jf[i].slot_index;
    return used;
  }

  function renderFilament(active) {
    var slots = S.ams_slots || [];
    var used = active ? usedTools() : null;
    var key = JSON.stringify([slots, used, profiles, spool && spool.v]);
    show('ft-empty', !slots.length);
    var heads = document.querySelectorAll('.sm-col');
    for (var h = 0; h < heads.length; h++) heads[h].hidden = !spool;
    document.querySelector('.ft').className = 'ft num' + (used ? '' : ' nojob') + (spool ? ' sm' : '');
    var mode = S.filament_mode || '';
    var units = (S.ace_units || []).length;
    setText('fil-src', mode === 'toolhead' ? 'Toolhead' : units > 1 ? units + ' × ACE Pro' : mode ? 'ACE Pro' : '');

    if (key !== filKey) {
      filKey = key;
      var rows = '';
      for (var i = 0; i < slots.length; i++) {
        var sl = slots[i], gi = +(sl.global_index != null ? sl.global_index : i);
        var loaded = sl.status === 5, type = sl.type || '';
        var prof = profiles[gi];
        var sub = !loaded ? 'Empty' : prof && prof.name ? (prof.vendor ? prof.vendor + ' ' : '') + prof.name : 'Generic ' + type;
        var off = used && !used[gi];
        var job = !used ? '' : used[gi] ? '<span class="tool">' + used[gi] + '</span>' : 'Not used';
        rows += '<tr' + (off || !loaded ? ' class="off"' : '') + '><td><div class="slot"><i' +
          (loaded ? ' style="background:' + hex(sl.color) + '"' : ' class="none"') + '></i><div>' +
          (gi + 1) + (loaded ? ' · ' + esc(type) : '') + '<small>' + esc(sub) + '</small></div></div></td><td>' +
          job + '</td>' + (spool ? '<td>' + spoolCell(gi, loaded) + '</td>' : '') + '</tr>';
      }
      setHtml('ft-body', rows);
    }

    // ACE footer
    var d = S.ace_drying || {};
    var hasAce = units > 0 || (mode && mode !== 'toolhead');
    show('ace-hum', d.humidity != null);
    if (d.humidity != null) $('ace-hum').lastChild.textContent = Math.round(d.humidity) + '%' +
      (d.current_temp != null ? '  ' + Math.round(d.current_temp) + ' °C' : '');
    var drying = !!d.status;
    show('ace-dry', drying);
    $('ace-dry').className = 'warn';
    setText('ace-dry', drying ? 'Drying ' + d.target_temp + ' °C · ' + dur((d.remain_time || 0) * 60) + ' left' : '');
    show('drywrap', hasAce);
    setText('dry-btn', drying ? 'Stop drying' : 'Dry');
    show('orca-sync', S.orca_sync_at > 0);
    if (S.orca_sync_at > 0) $('orca-sync').lastChild.textContent = 'OrcaSlicer synced ' + when(S.orca_sync_at * 1000);
  }

  function spoolCell(gi, loaded) {
    var id = spool.map[gi], sp = id != null ? spool.byId[id] : null;
    if (!loaded || !sp) return '<span class="tx3">' + (loaded ? 'No spool' : '') + '</span>';
    var rem = sp.remaining_weight, full = sp.initial_weight || (sp.filament && sp.filament.weight) || 0;
    var pctW = full ? Math.max(0, Math.min(100, rem / full * 100)) : 0, lo = full && rem / full < 0.25;
    return '<div class="g"><div class="bar"><span' + (lo ? ' class="lo"' : '') + ' style="width:' + pctW +
      '%"></span></div><span' + (lo ? ' class="warn"' : '') + '>' + Math.round(rem || 0) + ' g</span></div>';
  }

  function renderControl(active) {
    setHtml('c-noz', (+S.nozzle_temp || 0).toFixed(1) + '<small>/ ' + Math.round(S.nozzle_target || 0) + ' °C</small>');
    setHtml('c-bed', (+S.bed_temp || 0).toFixed(1) + '<small>/ ' + Math.round(S.bed_target || 0) + ' °C</small>');
    setHtml('c-fan', (S.fan_speed || 0) + '<small>%</small>');
    var r = $('c-fan-r');
    if (document.activeElement !== r) r.value = S.fan_speed || 0;
    var seg = $('c-speed').children;
    for (var i = 0; i < seg.length; i++) seg[i].className = +seg[i].getAttribute('data-mode') === S.print_speed_mode ? 'on' : '';
    var lt = $('c-light');
    lt.className = 'tog' + (S.light_on ? ' on' : '');
    lt.setAttribute('aria-checked', S.light_on ? 'true' : 'false');
    $('cam-light').className = 'ib' + (S.light_on ? ' on' : '');
    $('move').className = 'move' + (active ? ' locked' : '');
    show('move-lock', active);
  }

  // ── printers ─────────────────────────────────────────────────────────────
  function currentPrinter() {
    if (printers.length < 2) return printers[0] || null;
    for (var i = 0; i < printers.length; i++) {
      var u = printers[i].bridge_url;
      if (u && u.split(':').pop() === (location.port || '80')) return printers[i];
    }
    return null;
  }
  function loadPrinters() {
    api('/kx/printers').then(function (j) {
      printers = j.result || [];
      renderMenu(); render();
    }).catch(function () {});
  }
  function pollOthers() {
    var cur = currentPrinter();
    printers.forEach(function (p) {
      if (p === cur || !p.bridge_url) return;
      api(p.bridge_url + '/api/state').then(function (s) { others[p.id] = s; renderOthers(); renderMenu(); })
        .catch(function () { others[p.id] = {connection_error: true}; renderOthers(); });
    });
  }
  function renderOthers() {
    var cur = currentPrinter(), h = '';
    printers.forEach(function (p) {
      if (p === cur || !others[p.id]) return;
      var si = stateInfo(others[p.id]);
      h += '<a href="' + esc(p.bridge_url + '/') + '"><span class="dot ' + si.c + '"></span>' + esc(p.name) + ' ' +
        esc(si.t.toLowerCase()) + '</a>';
    });
    setHtml('others', h);
  }
  function renderMenu() {
    var cur = currentPrinter(), h = '';
    printers.forEach(function (p) {
      var st = p === cur ? S : others[p.id];
      var si = st ? stateInfo(st) : {t: '', c: 'tx3'};
      h += '<a href="' + esc((p.bridge_url || '') + '/') + '"><span class="dot ' + si.c + '"></span>' + esc(p.name) +
        '<small>' + esc(p.printer_ip) + '</small></a>';
    });
    h += '<a href="/classic">' + ic('printer') + 'Add or edit printers</a>';
    setHtml('psw-menu', h);
  }

  // ── filament metadata (profiles, Spoolman) ───────────────────────────────
  function loadProfiles() {
    api('/kx/filament/slots').then(function (j) {
      var m = {};
      (j.result || []).forEach(function (r) {
        if (r.filament_name) m[r.slot_index] = {vendor: r.filament_vendor, name: r.filament_name};
      });
      profiles = m; render();
    }).catch(function () {});
  }
  function loadSpoolman() {
    api('/kx/plugin/spoolman/status').then(function (st) {
      if (!st.configured || !st.reachable) { spool = null; return null; }
      return api('/kx/plugin/spoolman/spools').then(function (j) {
        var byId = {};
        (j.spools || []).forEach(function (sp) { byId[sp.id] = sp; });
        spool = {map: st.slot_spools || {}, byId: byId, v: Date.now()};
        render();
      });
    }).catch(function () { spool = null; });
  }

  // ── history ──────────────────────────────────────────────────────────────
  var JOB = {completed: ['Finished', 'ok'], cancelled: ['Cancelled', 'tx2'], failed: ['Failed', 'err'],
             printing: ['Printing', 'ok']};
  var histRows = [];
  function loadHistory() {
    api('/kx/history?limit=5').then(function (j) {
      // the running job is already shown by the status block
      histRows = (j.result || []).filter(function (r) { return r.status !== 'printing'; }).slice(0, 4);
      var key = JSON.stringify(histRows.map(function (r) { return [r.id, r.status, r.duration_sec]; }));
      if (key === histKey) return;
      histKey = key;
      var h = '';
      histRows.forEach(function (r, i) {
        var st = JOB[r.status] || [r.status, 'tx2'];
        var meta = '<span class="' + st[1] + '">' + esc(st[0]) + '</span>' +
          (r.duration_sec ? ' · ' + dur(r.duration_sec) : '') + (r.abort_reason ? ' · ' + esc(r.abort_reason) : '');
        h += '<li><span class="th">' + (r.thumbnail_b64 ?
            '<img alt="" src="data:image/png;base64,' + esc(r.thumbnail_b64) + '">' : ic('layers')) + '</span>' +
          '<div><b>' + esc(r.filename || 'Deleted file') + '</b><p>' + meta + '</p></div>' +
          '<time>' + esc(when(Date.parse(r.started_at))) + '</time>' +
          (r.filename ? '<button class="ib" data-reprint="' + i + '" aria-label="Print again" title="Print again">' +
            ic('sync') + '</button>' : '') + '</li>';
      });
      setHtml('hist-list', h);
      show('hist-empty', !histRows.length);
    }).catch(function () {});
  }

  // ── notifications (bell) ─────────────────────────────────────────────────
  var EV = {start: ['play', 'o'], finish: ['check', 'o'], fail: ['x', 'e'], pause: ['pause', 'w'],
            cancel: ['stop', ''], upload: ['upload', '']};
  function loadEvents() {
    var cur = currentPrinter(), multi = printers.length > 1;
    var srcs = [{url: '', name: cur ? cur.name : ''}];
    if (multi) printers.forEach(function (p) { if (p !== cur && p.bridge_url) srcs.push({url: p.bridge_url, name: p.name}); });
    var all = [], pending = srcs.length;
    srcs.forEach(function (src) {
      api(src.url + '/kx/events').then(function (j) {
        (j.result || []).forEach(function (e) { e.printer = multi ? (j.printer || src.name) : ''; all.push(e); });
      }).catch(function () {}).then(function () {
        if (--pending) return;
        all.sort(function (a, b) { return b.ts - a.ts; });
        events = all.slice(0, 50);
        renderEvents();
      });
    });
  }
  function renderEvents() {
    var unread = 0, h = '';
    events.forEach(function (e) {
      var isNew = e.ts * 1000 > lastRead;
      if (isNew) unread++;
      var k = EV[e.kind] || ['bell', ''];
      var cls = k[1];
      if (e.kind === 'pause' && e.code) { k = ['alert', 'e']; cls = 'e'; }
      var text = esc(e.text || '');
      if (e.code) text += (text ? ' · ' : '') + 'Code ' + esc(e.code);
      if (e.kind === 'upload' && e.colors_total) text += ' · ' + e.colors_used + ' of ' + e.colors_total + ' colors used';
      h += '<li' + (isNew ? ' class="new"' : '') + '><span class="ic ' + cls + '">' + ic(k[0]) + '</span><b>' +
        (e.printer ? esc(e.printer) + ' · ' : '') + esc(e.title) + '</b><time>' + esc(when(e.ts * 1000)) +
        '</time><p>' + text + '</p></li>';
    });
    setHtml('feed', h);
    show('feed-empty', !events.length);
    var b = $('bell-n');
    b.hidden = !unread;
    b.textContent = unread > 9 ? '9+' : String(unread);
  }

  // ── camera ───────────────────────────────────────────────────────────────
  function camShow(on) {
    show('cam-img', on); show('cam-off', !on); show('cam-live', on); show('cam-stop', on);
  }
  function camStart() {
    cam.failed = false; cam.wanted = true;
    $('cam-img').src = '/api/camera/stream?t=' + Date.now();
  }
  function camDrop() { var img = $('cam-img'); img.removeAttribute('src'); camShow(false); }
  function camOnState(active) {
    setText('cam-off-t', S.camera_url ? 'Camera off' : 'No camera stream yet');
    // the printer may start its camera on its own at print start: retry once then
    if (active && !lastActive && cam.failed && cam.wanted) camStart();
  }

  // ── actions ──────────────────────────────────────────────────────────────
  function act(path, body, okMsg) {
    return api(path, body === undefined ? {} : body).then(function () {
      if (okMsg) toast(okMsg);
      setTimeout(poll, 400);
    }).catch(fail);
  }
  function closeMenus(except) {
    [['bellp', 'bell'], ['psw-menu', 'psw'], ['dry-menu', 'dry-btn']].forEach(function (m) {
      if (m[0] === except) return;
      $(m[0]).hidden = true;
      $(m[1]).setAttribute('aria-expanded', 'false');
      if (m[0] === 'bellp') $('bell').className = 'ib';
    });
  }
  function toggleMenu(panelId, btnId) {
    var p = $(panelId), open = p.hidden;
    closeMenus(panelId);
    p.hidden = !open;
    $(btnId).setAttribute('aria-expanded', open ? 'true' : 'false');
    if (panelId === 'bellp') $('bell').className = 'ib' + (open ? ' on' : '');
  }
  var DRY = [['pla', 'PLA'], ['pla_plus', 'PLA+'], ['petg', 'PETG'], ['tpu', 'TPU'], ['abs_asa', 'ABS / ASA'],
             ['pa_pc', 'PA / PC'], ['custom_1'], ['custom_2'], ['custom_3']];
  function openDry() {
    if ((S.ace_drying || {}).status) {
      if (confirm('Stop drying?')) act('/api/ace/dry', {action: 'stop', ace_id: aceId()}, 'Drying stopped');
      return;
    }
    var pr = S.ace_dry_presets || {}, h = '';
    DRY.forEach(function (d) {
      var p = pr[d[0]];
      if (!p) return;
      h += '<button data-dry="' + d[0] + '">' + esc(d[1] || p.name || d[0]) + '<small>' + p.temp + ' °C · ' +
        dur(p.duration_sec) + '</small></button>';
    });
    setHtml('dry-menu', h);
    toggleMenu('dry-menu', 'dry-btn');
  }
  function aceId() { return (S.ace_units && S.ace_units.length) ? S.ace_units[0] : 0; }

  document.addEventListener('click', function (ev) {
    var t = ev.target.closest ? ev.target.closest('button, a') : null;
    var inMenu = ev.target.closest && ev.target.closest('.menu, .bellp');
    if (!t) { if (!inMenu) closeMenus(); return; }
    var id = t.id, a;
    if (id === 'bell') return toggleMenu('bellp', 'bell');
    if (id === 'psw') return toggleMenu('psw-menu', 'psw');
    if (id === 'dry-btn') return openDry();
    if (!inMenu) closeMenus();
    if (id === 'bell-read') {
      lastRead = Date.now(); localStorage.setItem('kxLastRead', String(lastRead)); return renderEvents();
    }
    if ((a = t.getAttribute('data-act'))) {
      if (a === 'stop') {
        if (confirm('Stop the print? This cannot be undone.')) act('/printer/print/cancel', {}, 'Stopping print');
      } else if (t.getAttribute('data-mode') === 'resume') act('/printer/print/resume', {}, 'Resuming');
      else act('/printer/print/pause', {}, 'Pausing');
      return;
    }
    if ((a = t.getAttribute('data-temp'))) {
      var key = a === 'nozzle' ? 'nozzle_target' : 'bed_target';
      var cap = a === 'nozzle' ? 300 : 110;
      var v = Math.max(0, Math.min(cap, Math.round((S[key] || 0) / 5) * 5 + +t.getAttribute('data-d')));
      S[key] = v; renderControl(stateInfo(S).active);
      var body = {}; body[a] = v;
      return act('/api/temperature', body);
    }
    if ((a = t.getAttribute('data-mode')) && t.parentNode.id === 'c-speed') {
      S.print_speed_mode = +a; renderControl(stateInfo(S).active);
      return act('/api/speed', {mode: +a});
    }
    if (id === 'c-light' || id === 'cam-light') {
      S.light_on = !S.light_on; renderControl(stateInfo(S).active);
      return act('/api/light', {on: S.light_on});
    }
    if ((a = t.getAttribute('data-step'))) {
      step = +a;
      var b = $('step').children;
      for (var i = 0; i < b.length; i++) b[i].className = b[i] === t ? 'on' : '';
      return;
    }
    if ((a = t.getAttribute('data-ax'))) {
      return act('/api/axis', {axis: +a, move_type: 1, distance: +t.getAttribute('data-dir') * step});
    }
    if ((a = t.getAttribute('data-home'))) return act('/api/axis', {axis: +a, move_type: 2, distance: 0});
    if (t.hasAttribute('data-reprint')) {
      var r = histRows[+t.getAttribute('data-reprint')];
      if (r && confirm('Print ' + r.filename + ' again?')) act('/kx/print', {file_id: r.gcode_file_id}, 'Print sent');
      return;
    }
    if ((a = t.getAttribute('data-dry'))) {
      var p = (S.ace_dry_presets || {})[a];
      closeMenus();
      if (p) act('/api/ace/dry', {action: 'start', target_temp: p.temp,
        duration: Math.round(p.duration_sec / 60), ace_id: aceId()}, 'Drying started');
      return;
    }
    if (id === 'ready-print') return act('/printer/print/start', {filename: S.file_ready}, 'Print sent');
    if (id === 'ready-dismiss') return act('/api/file_ready/clear');
    if (id === 'cam-start') {
      return api('/api/camera/start', {}).then(camStart).catch(function (e) { cam.failed = true; fail(e); });
    }
    if (id === 'cam-stop') { cam.wanted = false; camDrop(); return act('/api/camera/stop'); }
    if (id === 'cam-snap') return window.open('/api/camera/snapshot?t=' + Date.now(), '_blank');
    if (id === 'cam-full') {
      var c = $('cam'), fs = c.requestFullscreen || c.webkitRequestFullscreen;
      if (fs) fs.call(c);
    }
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeMenus(); });
  $('c-fan-r').addEventListener('change', function () {
    S.fan_speed = +this.value; renderControl(stateInfo(S).active);
    act('/api/fan', {speed: +this.value});
  });
  $('cam-img').addEventListener('load', function () { camShow(true); });
  $('cam-img').addEventListener('error', function () { cam.failed = true; camDrop(); });
  document.addEventListener('visibilitychange', function () {
    // an MJPEG <img> streams forever; drop it while the tab is hidden
    if (document.hidden) camDrop();
    else if (cam.wanted && !cam.failed) camStart();
  });

  // ── polling ──────────────────────────────────────────────────────────────
  var pollTimer;
  function poll() {
    clearTimeout(pollTimer);
    api('/api/state').then(function (s) {
      S = s; render();
    }).catch(function () {
      S.connection_error = 'bridge not reachable'; render();
    }).then(function () {
      tick++;
      if (tick % 3 === 0) loadEvents();
      if (tick % 5 === 0) pollOthers();
      if (tick % 15 === 0) { loadProfiles(); loadHistory(); }
      if (tick % 30 === 0) { loadSpoolman(); loadPrinters(); }
      pollTimer = setTimeout(poll, document.hidden ? POLL_HIDDEN_MS : POLL_MS);
    });
  }

  loadPrinters(); loadProfiles(); loadHistory(); loadSpoolman(); loadEvents();
  poll();
  // an MJPEG stream never finishes loading; starting it before the load event
  // would keep the page (and OrcaSlicer's device tab) in a loading state forever
  window.addEventListener('load', camStart);
  if (location.hash === '#notifications') toggleMenu('bellp', 'bell');
})();
