/* KX-Bridge web UI.
 * ES5 only (var/function, no arrows, no template literals): OrcaSlicer's
 * device tab renders this page in an old, frozen Chromium.
 * Views are switched by location.hash: "" dashboard, "#files", "#settings[/section]".
 * Plugin widgets talk to window.KX (see PLUGIN_DEVELOPMENT.md section 5). */
(function () {
  'use strict';

  var S = {};               // last /api/state
  var printers = [];        // /kx/printers
  var others = {};          // printer id -> /api/state of the other printers
  var events = [];          // merged /kx/events, newest first
  var profiles = {};        // slot index -> {vendor, name}
  var spool = null;         // {map, byId, v} when Spoolman is set up
  var step = 1;
  var tick = 0;
  var lastActive = null, filKey = '', histKey = '';
  var cam = {wanted: true, failed: false};
  var lastRead = +(localStorage.getItem('kxLastRead') || 0);
  var view = 'dash';
  var power = {};           // printer id -> "on" | "off" | "unknown" (smart plug)
  var watts = {};           // printer id -> live watts from the plug's power sensor, if configured

  // ── helpers ──────────────────────────────────────────────────────────────
  function $(id) { return document.getElementById(id); }
  function show(id, on) { var e = typeof id === 'string' ? $(id) : id; if (e && e.hidden === !!on) e.hidden = !on; }
  function setText(id, t) { var e = $(id); if (e && e.textContent !== t) e.textContent = t; }
  function setHtml(id, h) { var e = typeof id === 'string' ? $(id) : id; if (e && e._h !== h) { e.innerHTML = h; e._h = h; } }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
    });
  }
  function ic(n) { return '<svg class="i"><use href="#i-' + n + '"/></svg>'; }
  function api(path, body, method) {
    var opt = body === undefined ? {method: method || 'GET'} :
      {method: method || 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)};
    return fetch(path, opt).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || j.error) throw new Error((j.error && (j.error.message || j.error)) || ('HTTP ' + r.status));
        return j;
      });
    });
  }
  var toastTimer;
  function toast(msg, isErr, keep) {
    var t = $('toast');
    t.textContent = msg; t.className = 'toast' + (isErr ? ' err' : ''); t.hidden = false;
    clearTimeout(toastTimer);
    if (!keep) toastTimer = setTimeout(function () { t.hidden = true; }, 3500);
  }
  function fail(e) { toast(String(e && e.message || e), true); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function dur(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60);
    if (h) return h + 'h' + (m ? ' ' + m + 'm' : '');
    return m ? m + 'm' : '<1m';
  }
  function bytes(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round((n || 0) / 1024)) + ' KB'; }
  function clock(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function when(ms) {
    if (!ms) return '';
    var d = new Date(ms), now = new Date();
    var day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ms >= day) return clock(d);
    if (ms >= day - 864e5) return 'Yesterday';
    if (ms >= day - 6 * 864e5) return d.toLocaleDateString('en', {weekday: 'short'});
    return d.toLocaleDateString('en', {day: 'numeric', month: 'short'});
  }
  function hex(rgb) {
    rgb = rgb || [0, 0, 0];
    return '#' + [0, 1, 2].map(function (i) { return ('0' + (+rgb[i] || 0).toString(16)).slice(-2); }).join('').toUpperCase();
  }
  function rgb(h) {
    h = String(h || '').replace('#', '');
    if (h.length < 6) h = 'FFFFFF';
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  // perceptual-ish RGB distance ("redmean"); 0 .. ~765
  function cdist(a, b) {
    var r = (a[0] + b[0]) / 2, dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return Math.sqrt((2 + r / 256) * dr * dr + 4 * dg * dg + (2 + (255 - r) / 256) * db * db);
  }
  var FAMS = ['PETG', 'PCTG', 'PLA', 'ABS', 'ASA', 'TPU', 'PVA', 'HIPS', 'PET', 'PA', 'PC'];
  function fam(m) {
    m = String(m || '').toUpperCase().replace(/^\s+/, '');
    for (var i = 0; i < FAMS.length; i++) if (m.indexOf(FAMS[i]) === 0) return FAMS[i];
    return m.split(/[\s+\-]/)[0];
  }
  function jsonList(v) {
    if (!v) return [];
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return []; } }
    return v || [];
  }
  function tsOf(iso) { var t = Date.parse(iso || ''); return isNaN(t) ? 0 : t; }
  function restarting(msg) { toast(msg || 'The bridge is restarting…', false, true); setTimeout(function () { location.reload(); }, 5000); }

  // ══ Plugin runtime (window.KX) ════════════════════════════════════════════
  // Same contract as the previous UI: plugins register render functions for
  // named slots and handlers for events; every call goes through safeCall so a
  // throwing plugin can never stall the poll loop or block a print.
  var KX_SLOTS = ['settings', 'dashboard', 'ams-slot', 'print-dialog', 'header'];
  var kxHandles = {}, kxSlots = {}, kxEvents = {}, kxUnload = {}, kxTimers = {}, kxFails = {}, kxErrors = {};
  var kxCurScript = null, kxCurHtml = null, kxLangs = {};

  function safeCall(pid, what, fn, args, fallback) {
    var key = pid + ':' + what;
    if (kxFails[key] >= 10) return fallback;
    try { var out = fn.apply(null, args || []); kxFails[key] = 0; return out; }
    catch (e) {
      kxFails[key] = (kxFails[key] || 0) + 1;
      kxErrors[pid] = what + ': ' + (e && e.message ? e.message : e);
      console.warn('[KX] plugin "' + pid + '" failed in ' + what, e);
      return fallback;
    }
  }
  function kxDrop(pid, wid) {
    [kxSlots, kxEvents].forEach(function (map) {
      for (var k in map) if (map.hasOwnProperty(k)) {
        map[k] = map[k].filter(function (r) { return !(r.pluginId === pid && (wid == null || r.widgetId === wid)); });
      }
    });
  }
  function kxPost(path, body) {
    return fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body || {})});
  }
  var KX = {
    version: 1,
    slots: KX_SLOTS,
    escHtml: esc,
    apiUrl: function (p) { return p; },
    fetchJSON: function (p, opts) { return fetch(p, opts).then(function (r) { return r.json(); }); },
    post: kxPost,
    t: function (key, fallback) { return fallback; },
    plugin: function (pid) {
      if (kxHandles[pid]) return kxHandles[pid];
      function pp(p) { return (typeof p === 'string' && p.charAt(0) !== '/') ? '/kx/plugin/' + encodeURIComponent(pid) + '/' + p : p; }
      var h = {
        id: pid, values: {}, state: {}, escHtml: esc, _lang: {},
        apiUrl: function (p) { return pp(p); },
        fetchJSON: function (p, o) { return KX.fetchJSON(pp(p), o); },
        post: function (p, b) { return kxPost(pp(p), b); },
        t: function (key, fallback) {
          var v = h._lang[key];
          return typeof v === 'string' && v.length ? v : (fallback !== undefined ? fallback : key);
        },
        log: function () { var a = [].slice.call(arguments); a.unshift('[KX:' + pid + ']'); console.log.apply(console, a); },
        warn: function () { var a = [].slice.call(arguments); a.unshift('[KX:' + pid + ']'); console.warn.apply(console, a); },
        registerSlot: function (slot, wid, fn) {
          if (KX_SLOTS.indexOf(slot) < 0) { console.warn('[KX] plugin "' + pid + '" registered unknown slot "' + slot + '"'); return; }
          kxSlots[slot] = (kxSlots[slot] || []).filter(function (r) { return !(r.pluginId === pid && r.widgetId === wid); });
          kxSlots[slot].push({pluginId: pid, widgetId: wid, fn: fn, html: kxCurHtml || ''});
        },
        on: function (evt, fn) {
          var wid = kxCurScript && kxCurScript.indexOf(':') >= 0 ? kxCurScript.slice(kxCurScript.indexOf(':') + 1) : kxCurScript;
          (kxEvents[evt] = kxEvents[evt] || []).push({pluginId: pid, widgetId: wid, fn: fn});
          return function () { h.off(evt, fn); };
        },
        off: function (evt, fn) { if (kxEvents[evt]) kxEvents[evt] = kxEvents[evt].filter(function (r) { return r.fn !== fn; }); },
        setInterval: function (fn, ms) {
          var id = setInterval(function () { safeCall(pid, 'interval', fn, []); }, ms);
          (kxTimers[pid] = kxTimers[pid] || []).push(id);
          return id;
        },
        onUnload: function (fn) { (kxUnload[pid] = kxUnload[pid] || []).push(fn); },
        saveField: function (key, value) { var b = {}; b[key] = value; return kxPost('/api/settings', b); }
      };
      kxHandles[pid] = h;
      return h;
    },
    _renderRegionSlot: function (slot, host, ctx, only) {
      (kxSlots[slot] || []).forEach(function (r) {
        if (only && !(r.pluginId === only.pluginId && r.widgetId === only.widgetId)) return;
        var box = document.createElement('div');
        box.className = 'kx-plugin-slot';
        box.setAttribute('data-plugin', r.pluginId);
        box.setAttribute('data-widget', r.widgetId);
        if (r.html) box.innerHTML = r.html;
        host.appendChild(box);
        var c = {};
        for (var k in ctx) if (ctx.hasOwnProperty(k)) c[k] = ctx[k];
        c.container = box; c.pluginId = r.pluginId;
        safeCall(r.pluginId, 'slot:' + slot, r.fn, [c]);
      });
    },
    _renderFragmentSlot: function (slot, ctx) {
      var out = '';
      (kxSlots[slot] || []).forEach(function (r) { out += safeCall(r.pluginId, 'slot:' + slot, r.fn, [ctx], '') || ''; });
      return out;
    },
    _emit: function (evt, payload) {
      var res = [];
      (kxEvents[evt] || []).forEach(function (r) {
        var out = safeCall(r.pluginId, 'on:' + evt, r.fn, [payload]);
        if (out && typeof out.then === 'function') res.push(out);
      });
      return res;
    },
    _hasRegistrations: function (slot) { return !!(kxSlots[slot] && kxSlots[slot].length); },
    _errorFor: function (pid) { return kxErrors[pid] || null; },
    _unloadPlugin: function (pid) {
      (kxUnload[pid] || []).forEach(function (fn) { safeCall(pid, 'onUnload', fn, []); });
      (kxTimers[pid] || []).forEach(function (id) { clearInterval(id); });
      delete kxUnload[pid]; delete kxTimers[pid]; kxDrop(pid, null); delete kxHandles[pid];
    }
  };
  window.KX = KX;

  function kxRunScript(pid, wid, js, html) {
    kxCurScript = pid + ':' + wid; kxCurHtml = html || '';
    kxDrop(pid, wid);
    try { new Function('KX', 'plugin', js)(KX, KX.plugin(pid)); }
    catch (e) { kxErrors[pid] = 'load: ' + (e && e.message ? e.message : e); console.error('[KX] plugin "' + pid + '" widget "' + wid + '" failed to load', e); }
    kxCurScript = null; kxCurHtml = null;
  }
  var pluginList = [];
  function loadPlugins() {
    return api('/kx/plugins').then(function (d) {
      pluginList = d.plugins || [];
      var seen = {}, langs = [];
      pluginList.forEach(function (p) {
        if (p.state !== 'ok' || p.id.charAt(0) === '_') return;  // _example plugins: hidden in the list, so no widgets either
        seen[p.id] = true;
        var h = KX.plugin(p.id);
        h.values = p.values || {};
        if (!kxLangs[p.id]) {
          langs.push(fetch('/kx/plugins/' + encodeURIComponent(p.id) + '/lang/en.json')
            .then(function (r) { return r.ok ? r.json() : {}; }).catch(function () { return {}; })
            .then(function (l) { kxLangs[p.id] = true; h._lang = l || {}; }));
        }
      });
      for (var pid in kxHandles) if (kxHandles.hasOwnProperty(pid) && !seen[pid]) KX._unloadPlugin(pid);
      return Promise.all(langs).then(function () {
        pluginList.forEach(function (p) {
          if (!seen[p.id]) return;
          (p.widgets || []).forEach(function (w) {
            if (w.type === 'custom' && !w.error && w.js && w.slot) kxRunScript(p.id, w.id, w.js, w.html);
          });
        });
        var hh = $('kx-header-slots'); hh.innerHTML = ''; KX._renderRegionSlot('header', hh, {});
        var dh = $('kx-dash-slots'); dh.innerHTML = ''; KX._renderRegionSlot('dashboard', dh, {});
        show('dash-plugins', KX._hasRegistrations('dashboard'));
        KX._emit('plugins:reloaded', {plugins: pluginList});
        if (view === 'settings') renderSettings();
      });
    }).catch(function () {});
  }
  function slotsForPlugins() {
    return (S.ams_slots || []).map(function (s, i) {
      var gi = +(s.global_index != null ? s.global_index : i);
      return {slot_index: gi, global_index: gi, status: s.status === 5 ? 'loaded' : 'empty',
              color_hex: hex(s.color), material: s.type || '', box_id: s.box_id};
    });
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
    return {t: 'Idle', c: 'ok'};  // online: the dot is green, gray only while nothing is known yet
  }
  function isActive() { return !!stateInfo(S).active; }
  // mirrors AmsFilamentMixin._slot_usable_for_print
  function usable(s) {
    if (!s || s.status !== 5) return false;
    var box = +(s.box_id != null ? s.box_id : -1), m = S.filament_mode;
    if (m === 'ace_hub') return true;
    if (m === 'ace_direct') return box >= 0;
    return box === -1;
  }
  function giOf(s, i) { return +(s.global_index != null ? s.global_index : i); }
  function slotByGi(gi) {
    var sl = S.ams_slots || [];
    for (var i = 0; i < sl.length; i++) if (giOf(sl[i], i) === +gi) return sl[i];
    return null;
  }

  // ── dashboard render ─────────────────────────────────────────────────────
  function render() {
    var s = S, si = stateInfo(s), active = !!si.active;
    var cur = currentPrinter();
    setText('psw-name', s.printer_name || (cur && cur.name) || 'Printer');
    setText('psw-ip', cur ? cur.printer_ip : '');
    $('psw-dot').className = 'dot ' + si.c;
    show('conn', !!s.connection_error);
    setText('conn-t', 'Printer not reachable' +
      (typeof s.connection_error === 'string' && s.connection_error ? ': ' + s.connection_error : ''));

    var pct = $('pct');
    if (active) { pct.className = 'pct num'; setHtml(pct, Math.floor((s.progress || 0) * 100) + '<small>%</small>'); }
    else { pct.className = 'pct word'; pct._h = null; pct.textContent = si.t; }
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
    setText('m-eta', left > 0 ? 'ETA ' + clock(new Date(Date.now() + left * 1000)) : '');
    jobThumb(active ? s.thumbnail : '');
    show('pbar-wrap', active);
    $('pbar').style.width = Math.min(100, (s.progress || 0) * 100) + '%';
    show('marks', active);
    setText('m-layer', s.total_layers ? 'Layer ' + s.curr_layer + ' / ' + s.total_layers : '');
    setText('m-elapsed', s.print_duration ? dur(s.print_duration) + ' elapsed' : '');
    setText('m-z', s.z_mm ? 'Z ' + (+s.z_mm).toFixed(1) + ' mm' : '');

    show('acts', active); show('sticky', active && view === 'dash');
    var btns = document.querySelectorAll('[data-act="pause"]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute('data-mode', si.paused ? 'resume' : 'pause');
      btns[i].querySelector('use').setAttribute('href', si.paused ? '#i-play' : '#i-pause');
      btns[i].querySelector('span').textContent = si.paused ? 'Resume' : 'Pause';
    }

    show('alert', !!s.pause_msg && (si.paused || si.t === 'Failed'));
    setText('alert-t', s.pause_msg || '');
    setText('alert-d', s.error_code ? 'Code ' + s.error_code : '');
    show('ready', !!s.file_ready && !active);
    setText('ready-name', s.file_ready || '');
    autoOpenReady();

    renderFilament(active);
    renderControl(active);
    renderOthers();
    camOnState(active);
    if (lastActive !== null && lastActive !== active) { loadHistory(); if (F.loaded) loadStore(); }
    lastActive = active;
  }

  function usedTools() {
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
      KX._emit('ams:changed', {slots: slots});
      var rows = '';
      for (var i = 0; i < slots.length; i++) {
        var sl = slots[i], gi = giOf(sl, i);
        var loaded = sl.status === 5, type = sl.type || '';
        var prof = profiles[gi];
        var sub = !loaded ? 'Empty' : prof && prof.name ? (prof.vendor ? prof.vendor + ' ' : '') + prof.name : 'Generic ' + type;
        var off = used && !used[gi];
        var job = !used ? '' : used[gi] ? '<span class="tool">' + used[gi] + '</span>' : 'Not used';
        rows += '<tr data-slot="' + gi + '" title="Edit slot ' + (gi + 1) + '"' + (off || !loaded ? ' class="off"' : '') + '><td><div class="slot"><i' +
          (loaded ? ' style="background:' + hex(sl.color) + '"' : ' class="none"') + '></i><div>' +
          (gi + 1) + (loaded ? ' · ' + esc(type) : '') + '<small>' + esc(sub) + '</small></div></div></td><td>' +
          job + '</td>' + (spool ? '<td>' + spoolCell(gi, loaded) + '</td>' : '') + '</tr>';
      }
      setHtml('ft-body', rows);
    }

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
    var af = (S.ace_auto_feed || {})[aceId()];
    show('ace-af-w', hasAce && af !== undefined);
    $('ace-af').className = 'tog' + (af ? ' on' : '');
    show('orca-sync', S.orca_sync_at > 0);
    if (S.orca_sync_at > 0) $('orca-sync').lastChild.textContent = 'OrcaSlicer synced ' + when(S.orca_sync_at * 1000);
  }

  function spoolCell(gi, loaded) {
    var id = spool.map[gi], sp = id != null ? spool.byId[id] : null;
    if (!loaded || !sp) return '<span class="tx3">' + (loaded ? 'No spool' : '') + '</span>';
    var rem = sp.remaining_weight, full = sp.initial_weight || (sp.filament && sp.filament.weight) || 0;
    var pw = full ? Math.max(0, Math.min(100, rem / full * 100)) : 0, lo = full && rem / full < 0.25;
    return '<div class="g"><div class="bar"><span' + (lo ? ' class="lo"' : '') + ' style="width:' + pw +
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
    var me = currentPrinter() || printers[0], ps = me ? power[me.id] : null;
    show('c-power-row', !!(me && me.has_power_control));
    var w = me ? watts[me.id] : null;
    setHtml('c-power-v', ps === 'on' && w != null ? Math.round(w) + '<small>W</small>' : ps === 'on' ? 'On' : ps === 'off' ? 'Off' : '');
    $('c-power').className = 'tog' + (ps === 'on' ? ' on' : '');
    $('c-power').setAttribute('aria-checked', ps === 'on' ? 'true' : 'false');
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
    return api('/kx/printers').then(function (j) {
      printers = j.result || [];
      printers.forEach(loadPower);
      renderMenu(); render();
      if (view === 'settings') renderPrinters();
    }).catch(function () {});
  }
  function loadPower(p) {
    if (!p || !p.has_power_control) return;
    api((p.bridge_url || '') + '/kx/printers/' + encodeURIComponent(p.id) + '/power-status')
      .then(function (r) { power[p.id] = r.state; watts[p.id] = r.watts; renderControl(isActive()); })
      .catch(function () { power[p.id] = 'unknown'; watts[p.id] = null; });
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
      h += '<a href="' + esc(p.bridge_url + '/') + '"><span class="dot ' + si.c + '"></span>' + esc(p.name) + ' ' + esc(si.t.toLowerCase()) + '</a>';
    });
    setHtml('others', h);
  }
  function renderMenu() {
    var cur = currentPrinter(), h = '';
    printers.forEach(function (p) {
      var st = p === cur ? S : others[p.id];
      var si = st ? stateInfo(st) : {c: 'tx3'};
      h += '<a href="' + esc((p.bridge_url || '') + '/') + '"><span class="dot ' + si.c + '"></span>' + esc(p.name) +
        '<small>' + esc(p.printer_ip) + '</small></a>';
    });
    h += '<a href="#settings/printers">' + ic('printer') + 'Add or edit printers</a>';
    setHtml('psw-menu', h);
  }

  // ── filament metadata (profiles, Spoolman) ───────────────────────────────
  function loadProfiles() {
    return api('/kx/filament/slots').then(function (j) {
      var m = {};
      (j.result || []).forEach(function (r) { if (r.filament_name) m[r.slot_index] = {vendor: r.filament_vendor, name: r.filament_name}; });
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
  var JOB = {completed: ['Finished', 'ok'], cancelled: ['Cancelled', 'tx2'], failed: ['Failed', 'err'], printing: ['Printing', 'ok']};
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
        h += '<li><span class="th">' + (r.thumbnail_b64 ? '<img alt="" src="data:image/png;base64,' + esc(r.thumbnail_b64) + '">' : ic('layers')) + '</span>' +
          '<div><b>' + esc(r.filename || 'Deleted file') + '</b><p>' + meta + '</p></div>' +
          '<time>' + esc(when(tsOf(r.started_at))) + '</time>' +
          (r.filename ? '<button class="ib" data-reprint="' + i + '" aria-label="Print again" title="Print again">' + ic('sync') + '</button>' : '') + '</li>';
      });
      setHtml('hist-list', h);
      show('hist-empty', !histRows.length);
    }).catch(function () {});
  }

  // ── notifications (bell) ─────────────────────────────────────────────────
  var EV = {start: ['play', 'o'], finish: ['check', 'o'], fail: ['x', 'e'], pause: ['pause', 'w'], cancel: ['stop', ''], upload: ['upload', ''], first_layer: ['layers', 'o']};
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
      var k = EV[e.kind] || ['bell', ''], cls = k[1];
      if (e.kind === 'pause' && e.code) { k = ['alert', 'e']; cls = 'e'; }
      var text = esc(e.text || '');
      if (e.code) text += (text ? ' · ' : '') + 'Code ' + esc(e.code);
      if (e.kind === 'upload' && e.colors_total) text += ' · ' + e.colors_used + ' of ' + e.colors_total + ' colors used';
      var sent = '';
      if (e.sent) for (var ch in e.sent) if (e.sent.hasOwnProperty(ch)) {
        sent += '<span class="' + (e.sent[ch] ? 'ok' : 'err') + '">' + ic(e.sent[ch] ? 'check' : 'x') + esc(ch) + '</span>';
      }
      h += '<li' + (isNew ? ' class="new"' : '') + '><span class="ic ' + cls + '">' + ic(k[0]) + '</span><b>' +
        (e.printer ? esc(e.printer) + ' · ' : '') + esc(e.title) + '</b><time>' + esc(when(e.ts * 1000)) +
        '</time><p>' + text + '</p>' + (sent ? '<div class="d">' + sent + '</div>' : '') + '</li>';
    });
    setHtml('feed', h);
    show('feed-empty', !events.length);
    var b = $('bell-n');
    b.hidden = !unread;
    b.textContent = unread > 9 ? '9+' : String(unread);
  }

  // ── camera ───────────────────────────────────────────────────────────────
  function camShow(on) { show('cam-img', on); show('cam-off', !on); show('cam-live', on); show('cam-stop', on); }
  function camStart() { cam.failed = false; cam.wanted = true; $('cam-img').src = '/api/camera/stream?t=' + Date.now(); }
  function camDrop() { $('cam-img').removeAttribute('src'); camShow(false); }
  function camOnState(active) {
    setText('cam-off-t', S.camera_url ? 'Camera off' : 'No camera stream yet');
    // the printer may start its camera on its own at print start: retry once then
    if (active && !lastActive && cam.failed && cam.wanted && view === 'dash') camStart();
  }

  // The running job's slicer thumbnail next to the percentage. The slicer draws
  // the whole plate, so a small part is a speck: crop the transparent margin.
  var jthSrc = '';
  function jobThumb(b64) {
    if (b64 === jthSrc) return;
    jthSrc = b64 || '';
    if (!jthSrc) return show('jth', false);
    var img = new Image();
    img.onload = function () {
      if (jthSrc !== b64) return;
      var w = img.width, h = img.height, c = document.createElement('canvas'), x, y, x0 = w, y0 = h, x1 = -1, y1 = -1;
      c.width = w; c.height = h;
      var g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      var d = g.getImageData(0, 0, w, h).data;
      for (y = 0; y < h; y++) for (x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 16) {
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      var src = img.src;
      if (x1 >= 0 && (x1 - x0 < w - 4 || y1 - y0 < h - 4)) {
        x0 = Math.max(0, x0 - 2); y0 = Math.max(0, y0 - 2);
        var cw = Math.min(w, x1 + 3) - x0, ch = Math.min(h, y1 + 3) - y0, o = document.createElement('canvas');
        o.width = cw; o.height = ch;
        o.getContext('2d').drawImage(c, x0, y0, cw, ch, 0, 0, cw, ch);
        src = o.toDataURL();
      }
      $('jth-img').src = src;
      show('jth', true);
    };
    img.src = 'data:image/png;base64,' + b64;
  }

  // ══ Router ════════════════════════════════════════════════════════════════
  function route() {
    var h = location.hash.replace(/^#/, '');
    if (h === 'notifications') { h = ''; setTimeout(function () { toggleMenu('bellp', 'bell', true); }, 0); }
    var parts = h.split('/'), v = parts[0] === 'files' ? 'files' : parts[0] === 'settings' ? 'settings' : 'dash';
    if (v !== view) {
      if (view === 'settings' && dirty() && !confirm('Discard unsaved settings?')) { location.hash = '#settings'; return; }
      if (view === 'settings') { SET.edit = {}; updSavebar(); }
      view = v;
      show('view-dash', v === 'dash'); show('view-files', v === 'files'); show('view-settings', v === 'settings');
      $('nav-files').className = 'ib' + (v === 'files' ? ' cur' : '');
      $('nav-settings').className = 'ib' + (v === 'settings' ? ' cur' : '');
      if (v === 'dash') { if (cam.wanted && !cam.failed && document.readyState === 'complete') camStart(); } else camDrop();
      if (v === 'files') loadStore();
      if (v === 'settings') loadSettings();
      window.scrollTo(0, 0);
      render();
    }
    if (v === 'settings') {
      // phone: the tabs switch sections, one at a time (CSS shows only .on);
      // desktop: one page, the tab scrolls to its section
      var name = parts[1] || 'printers', sec = $('s-' + name), secs = document.querySelectorAll('#settings-main > section');
      for (var j = 0; j < secs.length; j++) secs[j].className = secs[j].id === 's-' + name ? 'on' : '';
      if ($('snav').offsetHeight < 80) window.scrollTo(0, 0);
      else if (parts[1] && sec) { spyHold = true; setTimeout(function () { sec.scrollIntoView({block: 'start'}); }, 50); }
      var nav = $('snav'), links = nav.children;
      for (var i = 0; i < links.length; i++) {
        links[i].className = links[i].getAttribute('href') === '#settings/' + name ? 'on' : '';
        // phone: a link straight to a later tab scrolls the tab row to it
        if (links[i].className && nav.scrollWidth > nav.clientWidth &&
            (links[i].offsetLeft < nav.scrollLeft || links[i].offsetLeft + links[i].offsetWidth > nav.scrollLeft + nav.clientWidth)) nav.scrollLeft = links[i].offsetLeft - 12;
      }
    }
  }

  // desktop: the settings tab follows the scroll position. A clicked tab stays
  // marked until the user scrolls by hand: its section may sit at the page's
  // bottom, where the scroll position alone would mark the last tab (flicker)
  var spyQ = false, spyHold = false;
  ['wheel', 'touchmove', 'keydown', 'mousedown'].forEach(function (t) {
    window.addEventListener(t, function () { spyHold = false; }, true);
  });
  function settingsSpy() {
    spyQ = false;
    if (view !== 'settings' || spyHold) return;
    var nav = $('snav'), links = nav.children, row = nav.offsetHeight < 80, cur = links[0], i;
    if (row) return;  // phone: one section at a time, the route marks the tab
    var line = Math.max((row ? nav.getBoundingClientRect().bottom : 54) + 40, window.innerHeight * .3);  // a section counts once its heading is in the top third
    for (i = 0; i < links.length; i++) {
      var sec = $('s-' + links[i].getAttribute('href').split('/')[1]);
      if (sec && sec.getBoundingClientRect().top <= line) cur = links[i];
    }
    // the last sections can't scroll up to the line: at the bottom, the last tab
    if (window.innerHeight + window.pageYOffset >= document.documentElement.scrollHeight - 2) cur = links[links.length - 1];
    for (i = 0; i < links.length; i++) links[i].className = links[i] === cur ? 'on' : '';
  }
  window.addEventListener('scroll', function () {
    if (!spyQ && view === 'settings') { spyQ = true; requestAnimationFrame(settingsSpy); }
  });

  // ══ Files ═════════════════════════════════════════════════════════════════
  var F = {tab: 'store', store: [], printer: null, sel: null, q: '', loaded: false, thumbs: {}};
  function loadStore() {
    return api('/kx/files').then(function (j) {
      F.store = (j.result || []).map(function (f) { f.fil = jsonList(f.gcode_filaments); return f; });
      F.loaded = true;
      if (!F.sel || !fileById(F.sel)) F.sel = F.store.length ? F.store[0].id : null;
      if (view === 'files') renderFiles();
    }).catch(fail);
  }
  function loadPrinterFiles() {
    setHtml('files-list', ''); show('files-empty', true); setText('files-empty', 'Asking the printer…');
    return api('/kx/printer-files').then(function (j) { F.printer = j.result || []; renderFiles(); loadPrinterThumbs(); })
      .catch(function (e) { F.printer = []; setText('files-empty', 'The printer did not answer: ' + e.message); });
  }
  function loadPrinterThumbs() {
    var todo = (F.printer || []).filter(function (f) { return !F.thumbs.hasOwnProperty(f.filename); }).slice(0, 30);
    (function next() {
      var f = todo.shift();
      if (!f || F.tab !== 'printer' || view !== 'files') return;
      api('/kx/printer-files/' + encodeURIComponent(f.filename) + '/thumbnail').then(function (j) {
        F.thumbs[f.filename] = (j.result && j.result.thumbnail) || '';
      }).catch(function () { F.thumbs[f.filename] = ''; }).then(function () { renderFiles(); next(); });
    })();
  }
  function fileById(id) { for (var i = 0; i < F.store.length; i++) if (F.store[i].id === id) return F.store[i]; return null; }
  function fileByName(n) { for (var i = 0; i < F.store.length; i++) if (F.store[i].filename === n) return F.store[i]; return null; }
  function usedOf(f) { return (f.fil || []).filter(function (x) { return x.is_used; }); }
  function swatches(list) {
    return '<span class="cols">' + list.map(function (x) { return '<i class="sw" style="background:' + esc(x.color_hex) + '"></i>'; }).join('') + '</span>';
  }
  function thumbImg(b64, fallbackIcon) {
    return b64 ? '<img alt="" src="data:image/png;base64,' + esc(b64) + '">' : ic(fallbackIcon || 'layers');
  }
  function renderFiles() {
    setText('n-store', F.loaded ? String(F.store.length) : '');
    setText('n-printer', F.printer ? String(F.printer.length) : '');
    var tabs = $('files-tab').children;
    for (var t = 0; t < tabs.length; t++) tabs[t].className = tabs[t].getAttribute('data-tab') === F.tab ? 'on' : '';
    var q = F.q.toLowerCase(), h = '', active = isActive();
    if (F.tab === 'store') {
      var list = F.store.filter(function (f) { return !q || f.filename.toLowerCase().indexOf(q) >= 0; });
      list.forEach(function (f) {
        var u = usedOf(f), printing = active && S.filename === f.filename;
        var st = JOB[f.last_print_status];
        var last = printing ? '<div class="last ok">Printing<small>' + Math.floor((S.progress || 0) * 100) + '%</small></div>' :
          st ? '<div class="last ' + st[1] + '">' + st[0] + '<small>' + esc(when(tsOf(f.last_print_at))) + '</small></div>' :
          '<div class="last tx2">Not printed yet<small>Uploaded ' + esc(when(tsOf(f.uploaded_at))) + '</small></div>';
        h += '<li data-file="' + esc(f.id) + '"' + (f.id === F.sel ? ' class="sel"' : '') + '><span class="th">' + thumbImg(f.thumbnail_b64) +
          '</span><div class="c"><b>' + esc(f.filename) + '</b><div class="m">' +
          (f.est_print_time_sec ? '<span>' + dur(f.est_print_time_sec) + '</span>' : '') + '<span>' + bytes(f.size_bytes) + '</span>' +
          (u.length ? swatches(u) : '') + '</div></div>' + last +
          '<button class="btn' + (active ? '' : ' primary') + '" data-fprint="' + esc(f.id) + '"' + (active ? ' disabled' : '') + '>' +
          ic('play') + '<span>Print</span></button></li>';
      });
      setHtml('files-list', h);
      show('files-empty', !list.length);
      setText('files-empty', F.store.length ? 'No file matches.' : 'Files you send from OrcaSlicer or upload here show up in this list.');
      renderFileDetail();
    } else if (F.printer) {
      var pl = F.printer.filter(function (f) { return !q || f.filename.toLowerCase().indexOf(q) >= 0; });
      pl.forEach(function (f) {
        h += '<li><span class="th">' + thumbImg(F.thumbs[f.filename], 'printer') +
          '</span><div class="c"><b>' + esc(f.filename) + '</b><div class="m">' + (f.size ? '<span>' + bytes(f.size) + '</span>' : '') +
          (f.timestamp ? '<span>' + esc(when(+f.timestamp)) + '</span>' : '') + '</div></div>' +
          '<button class="ib" data-pdel="' + esc(f.filename) + '" aria-label="Delete from printer" title="Delete from printer">' + ic('trash') + '</button></li>';
      });
      setHtml('files-list', h);
      show('files-empty', !pl.length);
      setText('files-empty', F.printer.length ? 'No file matches.' : 'The printer\'s own storage is empty.');
      setHtml('file-detail', '');
    }
  }
  function renderFileDetail() {
    var f = fileById(F.sel);
    setHtml('file-detail', f ? fileDetail(f) : '');
  }
  // the side panel on desktop; a sheet on phones, where the panel is hidden
  function fileDetail(f, sheet) {
    var u = usedOf(f), all = f.fil || [], active = isActive();
    var cols = all.map(function (x) {
      return '<div' + (x.is_used ? '' : ' class="off"') + '><i class="sw" style="background:' + esc(x.color_hex) + '"></i>T' +
        x.slot_index + ' · ' + esc(x.material) + '<span>' + (x.is_used ? 'Used' : 'Not used') + '</span></div>';
    }).join('');
    var body = (cols ? '<div class="hd mv"><h2>Colors</h2></div><div class="colrows num">' + cols + '</div>' : '') +
      '<div class="dact"><button class="btn primary" data-fprint="' + esc(f.id) + '"' + (active ? ' disabled' : '') + '>' + ic('play') + 'Print</button>' +
      '<a class="ib" href="/kx/files/' + encodeURIComponent(f.id) + '/download" aria-label="Download" title="Download">' + ic('download') + '</a>' +
      '<button class="ib err" data-fdel="' + esc(f.id) + '" aria-label="Delete" title="Delete">' + ic('trash') + '</button></div>';
    if (sheet) return dlgHead('<span class="th">' + thumbImg(f.thumbnail_b64) + '</span>', f.filename,
      (f.est_print_time_sec ? dur(f.est_print_time_sec) + ' · ' : '') + bytes(f.size_bytes) +
      (all.length ? ' · ' + u.length + ' of ' + all.length + ' colors used' : '')) + body;
    return '<div class="fdet"><div class="pv">' + thumbImg(f.thumbnail_b64) + '</div><div class="dn">' + esc(f.filename) + '</div>' +
      '<dl class="stats num"><div><dt>Time</dt><dd>' + (f.est_print_time_sec ? dur(f.est_print_time_sec) : '–') + '</dd></div>' +
      '<div><dt>Size</dt><dd>' + bytes(f.size_bytes) + '</dd></div><div><dt>Colors</dt><dd>' +
      (all.length ? u.length + ' of ' + all.length : '–') + '</dd></div></dl>' + body + '</div>';
  }
  function uploadFile(file) {
    if (!/\.(gcode|bgcode)$/i.test(file.name)) return toast('Only .gcode and .bgcode files can be printed', true);
    var fd = new FormData();
    fd.append('file', file);
    fd.append('web_upload', 'true');
    var x = new XMLHttpRequest();
    x.open('POST', '/api/files/local');
    x.upload.onprogress = function (e) { if (e.lengthComputable) toast('Uploading ' + file.name + ' ' + Math.round(e.loaded / e.total * 100) + '%', false, true); };
    x.onload = function () {
      if (x.status >= 300) return toast('Upload failed: ' + x.status + ' ' + (x.responseText || '').slice(0, 120), true);
      toast('Uploaded ' + file.name);
      loadStore();
    };
    x.onerror = function () { toast('Upload failed', true); };
    x.send(fd);
  }

  // ══ Dialog host ═══════════════════════════════════════════════════════════
  var dlgClose = null;
  function openDlg(html, cls, onClose) {
    closeDlg();
    var d = $('dlg');
    d.className = 'dlg' + (cls ? ' ' + cls : '');
    d.innerHTML = html;
    d.hidden = false; $('scrim').hidden = false;
    dlgClose = onClose || null;
    d.scrollTop = 0;
  }
  function closeDlg() {
    if ($('dlg').hidden) return;
    var fn = dlgClose; dlgClose = null;
    $('dlg').hidden = true; $('scrim').hidden = true; $('dlg').innerHTML = '';
    if (fn) fn();
  }
  function dlgHead(thumb, title, sub) {
    return '<div class="dh">' + thumb + '<div><b>' + esc(title) + '</b>' + (sub ? '<p class="num">' + sub + '</p>' : '') +
      '</div><button class="ib" data-close aria-label="Close">' + ic('x') + '</button></div>';
  }

  // ══ Print dialog ══════════════════════════════════════════════════════════
  var P = null;
  function openPrintById(id) {
    var f = fileById(id);
    if (f) return openPrint(f);
    loadStore().then(function () { var g = fileById(id); if (g) openPrint(g); else toast('That file is no longer stored', true); });
  }
  function openPrintByName(name) {
    var f = fileByName(name);
    if (f) return openPrint(f);
    loadStore().then(function () { var g = fileByName(name); if (g) openPrint(g); else toast(name + ' is not stored in the bridge', true); });
  }
  function slotLabel(s, gi) {
    var p = profiles[gi];
    return 'Slot ' + (gi + 1) + ' · ' + esc(s.type || '?') + (p && p.name ? '<small>' + esc((p.vendor ? p.vendor + ' ' : '') + p.name) + '</small>' : '');
  }
  // Greedy match of used paints to loaded slots of the same material family:
  // best (paint, slot) pairs first by color distance, a small bonus for the
  // slot with the paint's own index (what OrcaSlicer's filament sync lines
  // up). Each slot serves one paint while free slots remain; only then do
  // paints share a slot.
  function autoMap(paints) {
    var pairs = [], map = {}, taken = {};
    paints.forEach(function (p) {
      if (!p.used) return;
      (S.ams_slots || []).forEach(function (s, i) {
        if (!usable(s) || fam(s.type) !== fam(p.mat)) return;
        var gi = giOf(s, i);
        pairs.push({p: p.i, gi: gi, score: cdist(rgb(hex(s.color)), p.rgb) - (gi === p.i ? 60 : 0)});
      });
    });
    pairs.sort(function (a, b) { return a.score - b.score; });
    [true, false].forEach(function (exclusive) {
      pairs.forEach(function (x) {
        if (map.hasOwnProperty(x.p) || (exclusive && taken[x.gi])) return;
        map[x.p] = x.gi; taken[x.gi] = true;
      });
    });
    return map;
  }
  function openPrint(f) {
    if (isActive()) return toast('A print is running', true);
    var paints = (f.fil || []).map(function (x) {
      return {i: +x.slot_index, hex: x.color_hex || '#FFFFFF', rgb: rgb(x.color_hex), mat: x.material || 'PLA', used: x.is_used !== false};
    });
    P = {f: f, paints: paints, map: autoMap(paints), open: null, al: S.auto_leveling === undefined ? true : !!S.auto_leveling,
         ai: S.ai_detection === undefined ? true : !!S.ai_detection, skip: [], objs: null, skipOpen: false};
    openDlg('<div id="pd"></div>', '', function () { KX._emit('dialog:closed', {dialog: 'filament'}); P = null; });
    renderPrint();
    var ctx = {amsSlots: slotsForPlugins(), channels: f.fil, storeFileId: f.id, storeFilename: f.filename, mode: 'store'};
    KX._renderRegionSlot('print-dialog', $('pd-plug'), ctx);
    ctx.dialog = 'filament';
    KX._emit('dialog:opened', ctx);
  }
  function printStatus(p) {
    var gi = P.map[p.i], s = gi != null ? slotByGi(gi) : null;
    if (!s) return {c: 'err', t: 'No loaded slot can print this. Load ' + p.mat + ' first.'};
    if (fam(s.type) !== fam(p.mat)) return {c: 'err', t: 'Slot ' + (gi + 1) + ' has ' + s.type + ', the file expects ' + p.mat + '.'};
    if (cdist(rgb(hex(s.color)), p.rgb) > 110) return {c: 'warn', t: 'Different color: this part prints in slot ' + (gi + 1) + '\'s color.'};
    return {c: 'ok'};
  }
  function printBlocked() { return P.paints.some(function (p) { return p.used && printStatus(p).c === 'err'; }); }
  function renderPrint() {
    var f = P.f, used = P.paints.filter(function (p) { return p.used; }), unused = P.paints.filter(function (p) { return !p.used; });
    var rows = used.map(function (p) {
      var gi = P.map[p.i], s = gi != null ? slotByGi(gi) : null, st = printStatus(p);
      var r = '<div class="mrow"><div class="src"><i class="sw" style="background:' + esc(p.hex) + '"></i><div>T' + p.i + ' · ' + esc(p.mat) +
        '</div></div><span class="arr">' + ic('arrow-r') + '</span><button class="pick" data-pick="' + p.i + '">' +
        (s ? '<i class="sw" style="background:' + hex(s.color) + '"></i><span>' + slotLabel(s, gi) + '</span>' : '<span class="err">Choose a slot</span>') +
        ic('chev-d') + '</button><span class="st ' + st.c + '">' + ic(st.c === 'ok' ? 'check' : 'alert') + '</span>';
      if (st.t) r += '<div class="warnline ' + st.c + '">' + ic('alert') + esc(st.t) + '</div>';
      if (P.open === p.i) {
        r += '<div class="opts">' + (S.ams_slots || []).map(function (s2, i) {
          var g2 = giOf(s2, i);
          if (!usable(s2)) return '';
          var wrong = fam(s2.type) !== fam(p.mat);
          var inUse = !wrong && used.some(function (o) { return o.i !== p.i && P.map[o.i] === g2; });
          return '<button class="opt' + (g2 === gi ? ' on' : '') + '" data-opt="' + p.i + ':' + g2 + '"' + (wrong ? ' disabled' : '') +
            '><i class="sw" style="background:' + hex(s2.color) + '"></i><b>Slot ' + (g2 + 1) + '</b><small>' + esc(s2.type) +
            (wrong ? ' · wrong material' : inUse ? ' · also used' : '') + '</small></button>';
        }).join('') + '</div>';
      }
      return r + '</div>';
    }).join('');
    if (!used.length) rows = '<div class="note">' + ic('alert') + 'This file has no filament info. The printer uses its loaded filament.</div>';
    var note = unused.length ? '<div class="note"><span class="cols">' + unused.map(function (p) { return '<i class="sw" style="background:' + esc(p.hex) + '"></i>'; }).join('') +
      '</span>' + unused.map(function (p) { return 'T' + p.i; }).join(', ') + (unused.length > 1 ? ' are' : ' is') +
      ' set up in OrcaSlicer but never printed, so no slot is reserved.</div>' : '';
    var skipTxt = P.skip.length ? P.skip.length + ' object' + (P.skip.length > 1 ? 's' : '') : 'None';
    var skipList = '';
    if (P.skipOpen) {
      skipList = P.objs === null ? '<div class="note">Loading objects…</div>' : !P.objs.names.length ?
        '<div class="note">The printer has not reported the objects in this file yet. Try again in a few seconds.</div>' :
        '<div class="objs">' + P.objs.names.map(function (n, i) {
          var on = P.skip.indexOf(n) >= 0;
          return '<button data-pobj="' + i + '"><span class="n">' + (i + 1) + '</span>' + esc(n) + '<i class="box' + (on ? ' on' : '') + '">' + (on ? ic('check') : '') + '</i></button>';
        }).join('') + '</div>';
    }
    var html = dlgHead('<span class="th">' + thumbImg(f.thumbnail_b64) + '</span>', f.filename,
      (f.est_print_time_sec ? dur(f.est_print_time_sec) + ' · ' : '') + bytes(f.size_bytes) +
      (P.paints.length ? ' · ' + used.length + ' of ' + P.paints.length + ' colors used' : '')) +
      '<div class="hd"><h2>Filament</h2><span class="x">Matched by color and material<button data-preset>Reset</button></span></div>' +
      '<div class="map num">' + rows + '</div>' + note +
      '<div class="hd"><h2>Options</h2></div><div class="rows">' +
      '<div><span class="l">Auto-leveling before print</span><button class="tog' + (P.al ? ' on' : '') + '" data-pal role="switch"></button></div>' +
      '<div><span class="l"><span>Spaghetti detection<small>The printer\'s camera pauses the print</small></span></span><button class="tog' + (P.ai ? ' on' : '') + '" data-pai role="switch"></button></div>' +
      '<div><span class="l"><span>Skip objects<small>Parts of the plate not to print</small></span></span><span class="v tx3">' + skipTxt +
      '</span><button class="ib" data-pskip aria-label="Choose objects">' + ic(P.skipOpen ? 'up' : 'chev-r') + '</button></div></div>' + skipList +
      '<div class="plugbox" id="pd-plug"></div>' +
      '<div class="foot"><button class="btn ghost" data-close>Cancel</button><button class="btn primary grow" data-pgo' + (printBlocked() ? ' disabled' : '') + '>' + ic('play') + 'Print</button></div>';
    var pd = $('pd'), plug = $('pd-plug');
    // keep the plugin host (and whatever plugins rendered into it) across re-renders
    if (plug) plug.parentNode.removeChild(plug);
    pd.innerHTML = html;
    if (plug) { var ph = $('pd-plug'); ph.parentNode.replaceChild(plug, ph); }
  }
  function printGo() {
    var d = P, f = d.f;
    if (printBlocked()) return toast('Load a matching material for every color first', true);
    if (f.web_unverified && S.web_upload_warning !== 0 &&
        !confirm(f.filename + ' was uploaded in the browser, not sent by OrcaSlicer. Print it anyway?')) return;
    var assignments = d.paints.map(function (p) {
      var c = p.rgb;
      return {paint_index: p.i, slot_index: p.used && d.map[p.i] != null ? d.map[p.i] : -1, is_used: p.used,
              paint_color: [c[0], c[1], c[2], 255], material: p.mat, color_hex: p.hex};
    });
    var cancelled = null;
    var ctx = {assignments: assignments, excludedObjects: d.skip.slice(), autoLeveling: d.al ? 1 : 0, amsSlots: slotsForPlugins(),
               storeFileId: f.id, storeFilename: f.filename, mode: 'store', extra: {},
               cancel: function (r) { cancelled = r || 'cancelled by plugin'; }};
    var pending = KX._emit('print:before-start', ctx);
    // plugins may veto or add data, but never block the print for long
    var gate = pending.length ? Promise.race([
      Promise.all(pending.map(function (p) { return p.then(null, function (e) { console.warn('[KX] print:before-start failed', e); }); })),
      new Promise(function (res) { setTimeout(res, 3000); })]) : Promise.resolve();
    gate.then(function () {
      if (P !== d) return;  // the dialog was closed while plugins ran
      if (cancelled) return toast('Print not started: ' + cancelled, true);
      var body = {file_id: f.id, filament_assignments: d.paints.length ? assignments : null,
                  excluded_objects: ctx.excludedObjects, auto_leveling: ctx.autoLeveling, ai_detect: d.ai ? 1 : 0};
      for (var k in ctx.extra) if (ctx.extra.hasOwnProperty(k)) body[k] = ctx.extra[k];
      var verify = f.web_unverified ? api('/kx/files/' + encodeURIComponent(f.id) + '/verify', {}) : Promise.resolve();
      verify.then(function () { return api('/kx/print', body); }).then(function () {
        if (S.file_ready === f.filename) api('/api/file_ready/clear', {}).catch(function () {});
        closeDlg(); toast('Print sent'); location.hash = '#'; setTimeout(poll, 600);
      }).catch(fail);
    });
  }
  var readyOpened = sessionStorage.getItem('kxReadyOpened') || '';
  function autoOpenReady() {
    // "Open the print dialog for new uploads": once per file, only on the dashboard
    if (!S.file_ready || !S.print_start_dialog || isActive() || view !== 'dash' || !$('dlg').hidden) return;
    if (readyOpened === S.file_ready) return;
    readyOpened = S.file_ready; sessionStorage.setItem('kxReadyOpened', readyOpened);
    openPrintByName(S.file_ready);
  }

  // ══ Skip objects (running print) ══════════════════════════════════════════
  var K = null;
  function openSkip() {
    K = {sel: [], st: null, names: []};
    openDlg('<div id="sk"></div>', 'narrow', function () { K = null; });
    renderSkip();
    api('/kx/skip/state').then(function (j) { if (K) { K.st = j.result || j; renderSkip(); } }).catch(fail);
  }
  function renderSkip() {
    var st = K.st, names = st ? jsonList(st.objects) : [], done = st ? st.skipped || [] : [];
    names = names.map(function (n) { return typeof n === 'string' ? n : n && n.name; }).filter(Boolean);
    var body = !st ? '<div class="note">Loading…</div>' : !names.length ?
      '<div class="note">The printer has not reported the objects of this print yet.</div>' :
      (st.svg_b64 ? '<div class="plate"><img alt="Plate" src="data:image/svg+xml;base64,' + esc(st.svg_b64) + '"></div>' : '') +
      '<div class="objs">' + names.map(function (n, i) {
        var isDone = done.indexOf(n) >= 0, on = K.sel.indexOf(n) >= 0;
        return '<button data-kobj="' + i + '"' + (isDone ? ' class="done" disabled' : '') + '><span class="n">' + (i + 1) + '</span>' + esc(n) +
          (isDone ? '<span class="tx3" style="margin-left:auto">Skipped</span>' : '<i class="box' + (on ? ' on' : '') + '">' + (on ? ic('check') : '') + '</i>') + '</button>';
      }).join('') + '</div>';
    $('sk').innerHTML = dlgHead('', 'Skip objects', esc(S.filename || '') + (S.curr_layer ? ' · layer ' + esc(S.curr_layer) : '')) + body +
      '<div class="foot"><button class="btn ghost" data-close>Cancel</button><button class="btn dangerfill grow" data-kgo' +
      (K.sel.length ? '' : ' disabled') + '>Skip ' + K.sel.length + ' object' + (K.sel.length === 1 ? '' : 's') + '</button></div>';
    K.names = names;
  }

  // ══ Slot editor ═══════════════════════════════════════════════════════════
  // Brand -> filament -> that filament's colors (official colors from the
  // catalog, a custom color only if needed). The material sent to the printer
  // and the OrcaSlicer profile follow the filament. CAT.brands[brand] =
  // [[filament, type, [[color name, hex], ...]], ...]
  var CAT = null, E = null, PROFS = null, VENDORS = null;
  var GENERIC = ['PLA', 'PLA+', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PC', 'PLA-CF', 'PETG-CF', 'PA-CF', 'PVA', 'HIPS'];
  function loadColors() {
    if (CAT) return Promise.resolve(CAT);
    return api('/kx/filament/colors').catch(function () { return {brands: {}}; }).then(function (j) {
      j.brands.Generic = GENERIC.map(function (t) { return [t, t, []]; });
      CAT = j; return j;
    });
  }
  function catBrand(name) {  // catalog brand for a profile vendor: 'Anycubic' -> 'ANYCUBIC'
    var n = String(name || '').toLowerCase(), b = Object.keys(CAT.brands);
    for (var i = 0; i < b.length; i++) if (b[i].toLowerCase() === n) return b[i];
    return null;
  }
  function fils() { return (CAT && CAT.brands[E.brand]) || []; }
  function filNow() {
    var f = fils();
    for (var i = 0; i < f.length; i++) if (f[i][0] === E.fil) return f[i];
    return f[0] || null;
  }
  function profKey(p) { return p.vendor + '\u0001' + p.name; }
  // words that name a different product line: a profile with one the filament
  // doesn't have (PLA Marble for plain PLA) is a worse match than a plain one
  var LINE_WORDS = /^(matte|silk|marble|glow|translucent|sparkle|wood|metal|metallic|galaxy|tough|aero|cf|gf|lw|rcf|esd|dual|satin|neon|luminous|celestial|starlight|temp|shift|uv|glitter|rainbow|gradient|hf|hs|high|speed|rapid|lite|impact|dynamic|pure)$/;
  function words(s) { return s.toLowerCase().replace(/[-_]/g, ' ').split(/\s+/).filter(function (w) { return w; }); }
  function profFor(brand, f) {
    // -> {key, exact}. The brand's profile with all of the filament's words and
    // no other line words (Bambu Lab "ASA Aero" -> "Bambu ASA-Aero"); else the
    // brand's closest profile of the same material (an Orca without a PLA Lite
    // profile gets Bambu PLA Basic); else Generic.
    if (!PROFS || !f) return {key: '', exact: false};
    var i, p, best = null, bestExact = false, score = 0, b = brand.toLowerCase(), type = String(f[1]).toUpperCase(), fw = words(f[0]);
    for (i = 0; i < PROFS.length; i++) {
      p = PROFS[i];
      var n = p.name.toLowerCase(), same = String(p.type).toUpperCase() === type, sc = 0, exact = false;
      if (p.vendor.toLowerCase() === b || n.indexOf(b) === 0) {
        var pw = words(n.indexOf(b) === 0 ? n.slice(b.length) : n.replace(/^\S+/, ''));
        var missing = fw.filter(function (w) { return pw.indexOf(w) < 0; }).length;
        var extra = pw.filter(function (w) { return fw.indexOf(w) < 0; });
        var otherLine = extra.filter(function (w) { return LINE_WORDS.test(w); }).length;
        var sameLine = fw.filter(function (w) { return LINE_WORDS.test(w) && pw.indexOf(w) >= 0; }).length;
        // shared line words (Silk) count a lot, other shared words (PLA) barely: the type already matches
        var near = .3 * sameLine + .05 * (fw.length - missing - sameLine) - .4 * otherLine - .01 * pw.length;
        if (!missing) { sc = 4 - .1 * extra.length - 1.5 * otherLine; exact = !otherLine; }
        else if (same) sc = 2.5 + near + (pw.indexOf('basic') >= 0 ? .1 : 0);
        else if (fam(p.type) === fam(f[1])) sc = 2 + near;
      } else if (p.vendor === 'Generic' && fam(p.type) === fam(f[1])) sc = same ? 1.5 : 1;
      if (sc > score) { best = p; score = sc; bestExact = exact; }
    }
    return {key: best ? profKey(best) : '', exact: bestExact};
  }

  function pickFil(name) {  // select a filament; keep the color if the filament has it
    E.fil = name;
    var f = filNow();
    if (!f) return;
    E.type = f[1];
    var m = profFor(E.brand, f);
    E.prof = m.key; E.profExact = m.exact; E.profAuto = true; E.profOpen = false;
    E.cname = '';
    for (var i = 0; i < f[2].length; i++) if ('#' + f[2][i][1].split(',')[0] === E.hex.toUpperCase()) E.cname = f[2][i][0];
    E.custom = !f[2].length;
  }
  function openSlot(gi) {
    var s = slotByGi(gi);
    if (!s) return;
    var p = profiles[gi] || {};
    var pk = p.name ? p.vendor + '\u0001' + p.name : '';
    E = {gi: gi, s: s, hex: s.status === 5 ? hex(s.color).toUpperCase() : '#FFFFFF', type: s.type || 'PLA', cname: '',
         brand: '', fil: '', prof: pk, prof0: pk, profAuto: true, profOpen: false, custom: false, ready: false};
    openDlg('<div id="se"></div>', 'narrow', function () { E = null; });
    renderSlot();
    Promise.all([loadColors(), PROFS ? 0 : api('/kx/filament/profiles').then(function (j) { PROFS = j.result || []; }),
                 VENDORS ? 0 : api('/kx/filament/visible_vendors').then(function (j) { VENDORS = j.result || []; })])
      .catch(function () {}).then(function () {
        if (!E || E.gi !== gi) return;
        // start from the slot's profile: its brand and filament, else the last brand used
        var prof = null, i;
        for (i = 0; PROFS && i < PROFS.length; i++) if (profKey(PROFS[i]) === pk) prof = PROFS[i];
        E.brand = (prof && catBrand(prof.vendor)) || catBrand(localStorage.getItem('kxBrand')) || 'Bambu Lab';
        var f = fils(), want = null;
        for (i = 0; prof && !want && i < f.length; i++) {  // the filament whose profile is this one
          var m = profFor(E.brand, f[i]);
          if (m.exact && m.key === pk) want = f[i];
        }
        var T = String(E.type).toUpperCase();
        for (i = 0; !want && i < f.length; i++) if (f[i][1].toUpperCase() === T) want = f[i];
        if (!want) {  // the brand has no filament of the slot's material: keep the material
          E.brand = 'Generic'; f = fils();
          for (i = 0; !want && i < f.length; i++) if (f[i][1].toUpperCase() === T) want = f[i];
          if (!want) f.push(want = [E.type, E.type, []]);
        }
        pickFil(want[0]);
        if (pk && pk !== E.prof) { E.prof = pk; E.profAuto = false; }  // keep a profile the user chose before
        if (!E.cname && f.length) E.custom = true;  // the slot's color isn't one of the filament's colors
        E.ready = true;
        renderSlot();
      });
  }
  function swatch(c) {
    var hx = c.split(',');
    return hx.length > 1 ? 'linear-gradient(135deg,#' + hx.join(',#') + ')' : '#' + hx[0];
  }
  function renderSlot() {
    var s = E.s, gi = E.gi, f = E.ready ? filNow() : null, colors = f ? f[2] : [];
    var unit = +s.box_id >= 0 ? 'ACE ' + (+s.box_id + 1) : 'Toolhead';
    var vis = VENDORS && VENDORS.length ? VENDORS.map(function (v) { return v.toLowerCase(); }) : null;
    var brands = CAT ? Object.keys(CAT.brands).filter(function (b) {
      return !vis || b === 'Generic' || b === E.brand || vis.indexOf(b.toLowerCase()) >= 0;
    }) : [];
    var brandOpts = brands.map(function (b) { return '<option' + (b === E.brand ? ' selected' : '') + '>' + esc(b) + '</option>'; }).join('');
    var filOpts = fils().map(function (x) { return '<option' + (f && x[0] === f[0] ? ' selected' : '') + '>' + esc(x[0]) + '</option>'; }).join('');
    var sw = colors.map(function (c, i) {
      return '<button data-sw="' + i + '" title="' + esc(c[0]) + '" aria-label="' + esc(c[0]) + '"' + (c[0] === E.cname ? ' class="on"' : '') +
        ' style="background:' + esc(swatch(c[1])) + '"></button>';
    }).join('');
    var profName = E.prof ? E.prof.split('\u0001')[1] : 'Default for ' + E.type, prof;
    if (E.profOpen) {
      var b = E.brand.toLowerCase();
      prof = '<label class="fld profsel">OrcaSlicer profile<select class="inp" id="se-prof"><option value="">Default for ' + esc(E.type) + '</option>' +
        (PROFS || []).filter(function (p) {
          return fam(p.type) === fam(E.type) && (p.is_user || p.vendor === 'Generic' || p.vendor.toLowerCase() === b || p.name.toLowerCase().indexOf(b) === 0);
        }).sort(function (x, y) {  // the brand's own first, then Generic, then yours
          var r = function (p) { return p.is_user ? 2 : p.vendor === 'Generic' ? 1 : 0; };
          return r(x) - r(y);
        }).map(function (p) {
          var v = profKey(p);
          return '<option value="' + esc(v) + '"' + (v === E.prof ? ' selected' : '') + '>' + esc((p.is_user ? 'Mine · ' : '') + p.name) + '</option>';
        }).join('') + '</select></label>';
    } else {
      prof = '<div class="pr prof"><div><b>' + esc(profName) + '</b><small>OrcaSlicer profile' +
        (E.profAuto && E.prof ? ' · ' + (E.profExact ? 'matches the filament' : 'closest match') : '') +
        '</small></div><div class="r"><button class="btn" data-sprof>Change</button></div></div>';
    }
    var frag = KX._renderFragmentSlot('ams-slot', {globalIndex: gi, arrayIndex: gi, boxId: s.box_id, empty: s.status !== 5,
      material: s.type || '', materialLabel: s.type || '', colorHex: hex(s.color), active: S.ams_loaded_slot === gi,
      loaded: s.status === 5, percent: null, profile: profiles[gi] || null, slot: s, state: S});
    $('se').innerHTML = dlgHead('<i class="big" style="background:' + esc(E.hex) + '"></i>', 'Slot ' + (gi + 1),
      unit + (s.status === 5 ? ' · loaded' : ' · empty')) +
      '<div class="grid2 sef"><label class="fld">Brand<select class="inp" id="se-brand">' + brandOpts + '</select></label>' +
      '<label class="fld">Filament<select class="inp" id="se-fil">' + filOpts + '</select></label></div>' +
      (!E.ready ? '<p class="tx3 sload">Loading filaments…</p>' : colors.length ?
        '<div class="hd"><h2>Colors</h2><span class="x cn" id="se-cn">' + colorLabel() + '</span></div><div class="sqs">' + sw + '</div>' : '') +
      (E.custom ? '<div class="hexrow"><input class="inp num" id="se-hex" value="' + esc(E.hex) + '" aria-label="Hex color"><input type="color" id="se-pick" value="' +
        esc(E.hex.toLowerCase()) + '" aria-label="Pick any color"></div>' : '<button class="custom" data-scustom>' + ic('plus') + 'Custom color</button>') +
      prof +
      (frag ? '<div class="hd"><h2>Plugins</h2></div><div class="plugbox"><div class="kx-plugin-slot">' + frag + '</div></div>' : '') +
      '<div class="foot"><button class="btn" data-feed="1">Feed</button><button class="btn" data-feed="2">Retract</button>' +
      '<button class="btn primary grow" data-sgo' + (E.ready ? '' : ' disabled') + '>Save</button></div>';
  }
  function colorLabel() { return '<b>' + esc(E.cname || 'Custom') + '</b> ' + esc(E.hex); }
  function slotLive() {  // typing a custom color: update the preview, keep the inputs (and focus) as they are
    var big = document.querySelector('#se .big'), cn = $('se-cn');
    if (big) big.style.background = E.hex;
    if (cn) cn.innerHTML = colorLabel();
  }
  function slotSave() {
    var gi = E.gi, c = rgb(E.hex), prof = E.prof, prof0 = E.prof0;
    api('/api/ams/set_slot', {index: gi, type: E.type, color: c}).then(function () {
      if (prof === prof0) return null;
      var pv = prof ? prof.split('\u0001') : ['', ''];
      return api('/kx/filament/slots/' + gi + '/profile', {vendor: pv[0], name: pv[1]});
    }).then(function () {
      closeDlg(); toast('Slot ' + (gi + 1) + ' saved'); loadProfiles(); setTimeout(poll, 400);
    }).catch(fail);
  }

  // ══ Settings ══════════════════════════════════════════════════════════════
  // Saving rewrites config.ini and restarts the bridge, so edits are batched
  // behind one save bar. The full GET /api/settings object is sent back with
  // the edits merged in: the endpoint resets fields that are missing.
  var SET = {orig: null, edit: {}};
  var NOTIFY_EVENTS = [['notify_on_finish', 'Finished'], ['notify_on_fail', 'Failed'], ['notify_on_pause', 'Paused, runout'],
                       ['notify_on_start', 'Started'], ['notify_on_first_layer', 'First layer done'], ['notify_on_cancel', 'Cancelled'],
                       ['notify_on_upload', 'Upload done']];
  function sv(k) { return SET.edit.hasOwnProperty(k) ? SET.edit[k] : (SET.orig || {})[k]; }
  // /api/settings sends a saved secret as this mask and keeps the stored value when the
  // mask comes back; show it as an empty field, 8 dots look like the secret was replaced
  var MASK = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022';
  function valAttrs(k, ph) {
    var v = sv(k);
    if (v === MASK) return ' value="" placeholder="Saved, type to replace"';
    return ' value="' + esc(v == null ? '' : v) + '"' + (ph ? ' placeholder="' + esc(ph) + '"' : '');
  }
  function dirty() { for (var k in SET.edit) if (SET.edit.hasOwnProperty(k)) return true; return false; }
  function setVal(k, v) {
    if (SET.orig && JSON.stringify(SET.orig[k]) === JSON.stringify(v)) delete SET.edit[k]; else SET.edit[k] = v;
    updSavebar();
  }
  function updSavebar() { show('savebar', view === 'settings' && dirty()); }
  function loadSettings() {
    loadPrinters();
    loadPlugins();
    api('/api/settings').then(function (d) { SET.orig = d; SET.edit = {}; renderSettings(); updSavebar(); }).catch(fail);
    loadProfCount();
    api('/kx/filament/visible_vendors').then(function (j) {
      VENDORS = j.result || [];
      setText('vendors-sum', VENDORS.length ? VENDORS.join(', ') : 'All brands');
    }).catch(function () {});
    setText('ver-t', 'Version ' + (S.version || ''));
    checkUpdate();
  }
  // the parts below refresh on their own so unsaved settings edits survive
  function loadProfCount() {
    api('/kx/filament/profiles/user').then(function (j) {
      var n = (j.result || []).length;
      setText('prof-count', n ? n + ' imported · offered when picking a slot\'s profile' : 'None yet. Import from OrcaSlicer\'s user filament folder.');
    }).catch(function () {});
  }
  function checkUpdate() {
    api('/api/update/check').then(function (u) {
      setText('ver-t', 'Version ' + (u.current || S.version || ''));
      $('ver-s').className = u.update_available ? 'warn' : 'ok';
      setText('ver-s', u.update_available ? 'Version ' + u.latest + ' is available' : 'Up to date');
      $('upd-btn').innerHTML = u.update_available ? ic('download') + 'Install' : ic('refresh') + 'Check';
      $('upd-btn').setAttribute('data-upd', u.update_available ? 'apply' : 'check');
    }).catch(function (e) { setText('ver-s', 'Update check failed: ' + e.message); });
  }
  function renderSettings() {
    if (!SET.orig) return;
    var togs = document.querySelectorAll('#settings-main .tog[data-key]');
    for (var i = 0; i < togs.length; i++) {
      var t = togs[i], v = sv(t.getAttribute('data-key'));
      t.className = 'tog' + (+v ? ' on' : ''); t.setAttribute('aria-checked', +v ? 'true' : 'false');
    }
    var ds = $('s-default-slot'), opts = '<option value="auto">Auto</option>';
    (S.ams_slots || []).forEach(function (s, i) {
      var gi = giOf(s, i);
      var pr = profiles[gi];
      opts += '<option value="' + gi + '"' + (s.status === 5 ? ' data-color="' + hex(s.color) + '"' : '') + '>Slot ' + (gi + 1) +
        (pr && pr.name ? ' · ' + esc(pr.name) : s.type ? ' · ' + esc(s.type) : '') + (s.status === 5 ? '' : ' · empty') + '</option>';
    });
    ds.innerHTML = opts; ds.value = String(sv('default_ams_slot') || 'auto');
    var pr = sv('ace_dry_presets') || {};
    setText('dry-sum', ['pla', 'petg', 'tpu', 'abs_asa', 'pa_pc'].filter(function (k) { return pr[k]; }).map(function (k) {
      return {pla: 'PLA', petg: 'PETG', tpu: 'TPU', abs_asa: 'ABS/ASA', pa_pc: 'PA/PC'}[k] + ' ' + pr[k].temp + ' °C ' + dur(pr[k].duration_sec);
    }).join(' · '));
    renderPrinters(); renderNotify(); renderPluginList();
  }
  function renderPrinters() {
    if (!SET.orig) return;
    var cur = currentPrinter(), h = '';
    (printers.length ? printers : [{id: '1', name: S.printer_name, printer_ip: SET.orig.printer_ip}]).forEach(function (p) {
      var isCur = printers.length < 2 || p === cur;
      var st = isCur ? S : others[p.id], si = st ? stateInfo(st) : {c: 'tx3', t: ''};
      h += '<div class="pr"><span class="dot ' + si.c + '"></span><div><b>' + esc(isCur ? sv('printer_name') || p.name : p.name) + '</b><small>' +
        esc(p.printer_ip) + (si.t ? ' · ' + esc(si.t.toLowerCase()) : '') + (p.has_power_control ? ' · smart plug' : '') + '</small></div><div class="r">' +
        (isCur ? '<button class="btn" data-pedit>Edit</button>' :
          '<a class="btn" href="' + esc(p.bridge_url + '/#settings') + '">Open</a>') +
        (printers.length > 1 ? '<button class="ib" data-prm="' + esc(p.id) + '" aria-label="Remove printer" title="Remove printer">' + ic('trash') + '</button>' : '') +
        '</div></div>';
    });
    h += '<div class="pr padd"><span class="tx3">' + ic('plus') + '</span><div><b>Add printer</b><small>Turn on LAN mode on the printer. Its credentials are read automatically.</small></div>' +
      '<div class="r"><input class="inp" id="add-ip" placeholder="Add a printer by IP"><button class="btn primary" data-padd>Add</button></div></div>';
    var host = $('printers-list'), focused = document.activeElement && document.activeElement.getAttribute('data-skey');
    setHtml(host, h);
    if (focused) { var el = host.querySelector('[data-skey="' + focused + '"]'); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }
  }
  function printerForm() {
    function f(key, label, ph) {
      return '<label class="fld">' + label + '<input class="inp" data-skey="' + key + '"' + valAttrs(key, ph) + '></label>';
    }
    return '<div class="grid2">' + f('printer_name', 'Name') + f('printer_ip', 'IP address') + '</div>' +
      '<b class="sub">Smart plug in Home Assistant</b><div class="grid2">' + f('power_ha_url', 'Home Assistant URL', 'http://homeassistant.local:8123') +
      '<label class="fld">Long-lived access token<input class="inp" type="password" data-skey="power_ha_token"' + valAttrs('power_ha_token', 'Profile → Security') +
      '></label>' + f('power_ha_entity', 'Plug entity', 'switch.kobra_x') +
      f('power_ha_sensor', 'Power sensor (optional)', 'sensor.kobra_x_power') + '</div>' +
      '<b class="sub">Or a plug with plain URLs (Tasmota, Shelly)</b>' +
      f('power_on_url', 'Power-on URL', 'http://plug/cm?cmnd=Power%20on') + f('power_off_url', 'Power-off URL') +
      f('power_status_url', 'Status URL') +
      '<div class="rows"><div><span class="l">Show the plug\'s current state instead of the action</span><button class="tog' +
      (+sv('power_status_inverted') ? ' on' : '') + '" data-key="power_status_inverted" role="switch"></button></div></div>';
  }
  function openPrinterEdit() {
    var cur = currentPrinter() || printers[0] || {};
    openDlg('<div class="dform">' + dlgHead('', sv('printer_name') || cur.name || 'Printer', esc(cur.printer_ip || '')) + printerForm() +
      '<div class="foot"><button class="btn primary grow" data-close>Done</button></div></div>', 'narrow', renderSettings);
  }
  function pluginById(id) { for (var i = 0; i < pluginList.length; i++) if (pluginList[i].id === id) return pluginList[i]; return null; }
  function renderNotify() {
    var p = pluginById('notify'), h;
    if (!p) h = '<div class="note">The notifications plugin is not installed in this bridge version.</div>';
    else if (p.state !== 'ok') h = '<div class="pr"><div><b>Notifications are off</b><small>' + esc(p.error || 'Turn on the plugin to set up push notifications.') +
      '</small></div><div class="r"><button class="btn primary" data-pon="notify">Turn on</button></div></div>';
    else {
      // [key, label, password, placeholder]
      var chans = [['ntfy', 'ntfy', 'Push to your phone with the ntfy app', [['notify_ntfy_server', 'Server', 0, 'https://ntfy.sh'], ['notify_ntfy_topic', 'Topic', 0, 'a hard-to-guess name'], ['notify_ntfy_token', 'Access token (optional)', 1]]],
                   ['telegram', 'Telegram', 'Message from your bot', [['notify_telegram_token', 'Bot token', 1, 'from @BotFather'], ['notify_telegram_chat', 'Chat ID', 0, '123456789']]],
                   ['webhook', 'Webhook', 'POST JSON to any URL (Home Assistant, Discord, n8n)', [['notify_webhook_url', 'URL', 1, 'https://']]]];
      h = '<div class="stack">' + chans.map(function (c) {
        var en = +sv('notify_' + c[0] + '_enabled');
        return '<div class="chan2"><div class="t"><b>' + c[1] + '</b><span class="tx3">' + c[2] + '</span><button class="tog' + (en ? ' on' : '') +
          '" data-key="notify_' + c[0] + '_enabled" role="switch" aria-label="' + c[1] + '"></button></div>' + (en ? '<div class="grid2 cfl">' + c[3].map(function (fl) {
            return '<label class="fld">' + fl[1] + '<input class="inp" data-skey="' + fl[0] + '"' + (fl[2] ? ' type="password"' : '') +
              valAttrs(fl[0], fl[3]) + '></label>';
          }).join('') + '</div>' : '') + '</div>';
      }).join('') + '</div><div class="chk">' + NOTIFY_EVENTS.map(function (e) {
        var on = +sv(e[0]);
        return '<button data-key="' + e[0] + '" data-chk><i class="box' + (on ? ' on' : '') + '">' + (on ? ic('check') : '') + '</i>' + e[1] + '</button>';
      }).join('') + '</div><div style="margin-top:8px"><button class="btn" data-ntest>' + ic('send') + 'Send test notification</button></div>';
    }
    var host = $('notify-body'), focused = document.activeElement && document.activeElement.getAttribute('data-skey');
    setHtml(host, h);
    if (focused) { var el = host.querySelector('[data-skey="' + focused + '"]'); if (el) el.focus(); }
    var conf = p && p.state === 'ok' && p.configured;
    setText('chan-t', conf ? 'Push notifications are on' : 'Get these on your phone');
  }
  function renderPluginList() {
    var h = pluginList.filter(function (p) { return p.id.charAt(0) !== '_'; }).map(function (p) {
      var on = p.state === 'ok', status = p.error ? '<span class="err">' + esc(p.error) + '</span>' :
        on ? (p.configured ? '<span class="ok">' + (p.healthy ? 'Working' : 'Set up') + '</span>' : 'Not set up') : 'Off';
      var hasSettings = on && ((p.fields && p.fields.length) || (p.widgets || []).some(function (w) { return (w.slot || 'settings') === 'settings'; }));
      var set = ic('sliders') + '<span>Settings</span>';  // a phone shows just the icon
      return '<div class="pr"><div><b>' + esc(p.name) + '</b><small><span class="pdesc">' + esc(p.description || '') + ' · </span>' + status + '</small></div><div class="r">' +
        (hasSettings ? (p.id === 'notify' ? '<a class="btn pset" href="#settings/notify" aria-label="Settings">' + set + '</a>' :
          '<button class="btn pset" data-pset="' + esc(p.id) + '" aria-label="Settings">' + set + '</button>') : '') +
        '<button class="tog' + (on ? ' on' : '') + '" data-ptoggle="' + esc(p.id) + '" role="switch" aria-label="Turn ' + esc(p.name) + (on ? ' off' : ' on') + '"></button></div></div>';
    }).join('');
    setHtml('plugins-list', h || '<div class="note">No plugins found.</div>');
  }
  function fieldHtml(f) {
    var v = sv(f.key), label = esc(KX.plugin(f.plugin || '').t(f.label_key, f.label || f.key.replace(/_/g, ' ')));
    if (f.type === 'bool') return '<div class="rows"><div><span class="l">' + label + '</span><button class="tog' + (+v ? ' on' : '') + '" data-key="' + esc(f.key) + '" role="switch"></button></div></div>';
    if (f.type === 'enum') return '<label class="fld">' + label + '<select class="inp" data-skey="' + esc(f.key) + '">' + (f.options || []).map(function (o) {
      return '<option' + (String(o) === String(v) ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') + '</select></label>';
    if (f.type === 'mapping') {
      var m = v || f.default || {};
      return '<div class="fld">' + label + (f.keys || []).map(function (k) {
        return '<div class="rows"><div><span class="l">' + esc(k) + '</span><select class="inp" data-mkey="' + esc(f.key) + '" data-mk="' + esc(k) + '">' +
          (f.value_options || []).map(function (o) { return '<option' + (m[k] === o ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') + '</select></div></div>';
      }).join('') + '</div>';
    }
    var type = f.type === 'password' ? 'password' : (f.type === 'int' || f.type === 'float') ? 'number' : 'text';
    return '<label class="fld">' + label + '<input class="inp" type="' + type + '" data-skey="' + esc(f.key) + '" data-stype="' + esc(f.type) +
      '"' + valAttrs(f.key) + '></label>';
  }
  function openPluginSettings(id) {
    var p = pluginById(id);
    if (!p) return;
    (p.fields || []).forEach(function (f) { f.plugin = id; });
    openDlg('<div class="pgen dform" id="pgen"></div>', 'narrow', renderSettings);
    $('pgen').innerHTML = dlgHead('', p.name, esc(p.description || '')) +
      (p.fields || []).map(fieldHtml).join('') + '<div id="pg-w"></div>' +
      '<div class="foot"><button class="btn primary grow" data-close>Done</button></div>';
    var host = $('pg-w');
    (p.widgets || []).forEach(function (w) {
      if (w.type === 'custom' && (w.slot || 'settings') === 'settings') KX._renderRegionSlot('settings', host, {values: p.values || {}}, {pluginId: id, widgetId: w.id});
      else if (w.type === 'kxgauge_test') host.insertAdjacentHTML('beforeend', '<div style="margin-top:12px"><button class="btn" data-kxg>Test connection</button> <span class="tx3" id="kxg-r"></span></div>');
      else if (w.type === 'obico_info') host.insertAdjacentHTML('beforeend', '<p class="tx3" style="margin-top:12px;font-size:13px">Obico connects through the moonraker-obico container, see docker-compose-KX.yml.</p>');
    });
  }
  function openVendors() {
    var all = {};
    (PROFS || []).forEach(function (p) { all[p.vendor] = true; });
    var names = Object.keys(all).sort(function (a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : 1; });
    var sel = (VENDORS || []).slice();
    function body() {
      return dlgHead('', 'Visible brands', 'Offered when picking a slot\'s OrcaSlicer profile. None selected shows all.') +
        '<div class="hd"></div><div class="vlist">' + names.map(function (n) {
          var on = sel.indexOf(n) >= 0;
          return '<button data-vend="' + esc(n) + '"><i class="box' + (on ? ' on' : '') + '">' + (on ? ic('check') : '') + '</i>' + esc(n) + '</button>';
        }).join('') + '</div><div class="foot"><button class="btn ghost" data-close>Cancel</button><button class="btn primary grow" data-vsave>Save</button></div>';
    }
    openDlg('<div id="vd">' + body() + '</div>', 'narrow');
    openVendors.toggle = function (n, btn) {  // in place: re-rendering the list scrolled it back to the top
      var i = sel.indexOf(n), box = btn.querySelector('.box');
      if (i >= 0) sel.splice(i, 1); else sel.push(n);
      box.className = 'box' + (i < 0 ? ' on' : ''); box.innerHTML = i < 0 ? ic('check') : '';
    };
    openVendors.save = function () {
      api('/kx/filament/visible_vendors', {vendors: sel}).then(function (j) {
        VENDORS = j.result || sel; setText('vendors-sum', VENDORS.length ? VENDORS.join(', ') : 'All brands'); closeDlg(); toast('Saved');
      }).catch(fail);
    };
  }
  function openDryPresets() {
    var pr = JSON.parse(JSON.stringify(sv('ace_dry_presets') || {}));
    var names = {pla: 'PLA', pla_plus: 'PLA+', petg: 'PETG', tpu: 'TPU', abs_asa: 'ABS / ASA', pa_pc: 'PA / PC'};
    openDlg(dlgHead('', 'Dryer presets', 'Temperature 30–80 °C, time in hours') + '<div class="hd"></div><div class="stack">' + Object.keys(pr).map(function (k) {
      var p = pr[k];
      return '<div class="pr dpr"><div><b>' + esc(names[k] || p.name || k) + '</b></div><div class="r"><input class="inp num" type="number" min="30" max="80" data-dp="' + k +
        ':temp" value="' + p.temp + '" aria-label="Temperature"> °C <input class="inp num" type="number" min="0.5" max="24" step="0.5" data-dp="' + k + ':h" value="' +
        (p.duration_sec / 3600) + '" aria-label="Hours"> h</div></div>';
    }).join('') + '</div><div class="foot"><button class="btn ghost" data-close>Cancel</button><button class="btn primary grow" data-dpsave>Apply</button></div>', 'narrow');
    openDryPresets.apply = function () {
      var inputs = document.querySelectorAll('[data-dp]');
      for (var i = 0; i < inputs.length; i++) {
        var kk = inputs[i].getAttribute('data-dp').split(':'), v = +inputs[i].value;
        if (kk[1] === 'temp') pr[kk[0]].temp = Math.max(30, Math.min(80, Math.round(v)));
        else pr[kk[0]].duration_sec = Math.max(600, Math.min(86400, Math.round(v * 3600)));
      }
      setVal('ace_dry_presets', pr); closeDlg(); renderSettings();
    };
  }
  function openProfiles() {
    api('/kx/filament/profiles/user').then(function (j) {
      var list = j.result || [];
      openDlg(dlgHead('', 'Imported profiles', list.length + ' from OrcaSlicer') + '<div class="hd"></div><div class="stack">' + (list.length ? list.map(function (p) {
        return '<div class="pr"><div><b>' + esc(p.name) + '</b><small>' + esc(p.vendor + ' · ' + p.type) + '</small></div><div class="r"><button class="ib" data-pdelprof="' +
          esc(p.vendor + '\u0001' + p.name) + '" aria-label="Delete">' + ic('trash') + '</button></div></div>';
      }).join('') : '<div class="note">Nothing imported yet.</div>') + '</div><div class="foot"><button class="btn primary grow" data-close>Done</button></div>', 'narrow');
    }).catch(fail);
  }
  function importProfiles(files) {
    var list = [].slice.call(files), added = 0;
    (function next() {
      var f = list.shift();
      if (!f) { toast(added + ' profile' + (added === 1 ? '' : 's') + ' imported'); PROFS = null; loadProfCount(); return; }
      var fd = new FormData(); fd.append('file', f);
      fetch('/kx/filament/profiles/user', {method: 'POST', body: fd}).then(function (r) { return r.json(); })
        .then(function (d) { added += d.added || 0; }).catch(fail).then(next);
    })();
  }
  var logES = null, logLvl = 'all';
  function logHidden(cls) { return logLvl !== 'all' && cls !== logLvl && !(logLvl === 'w' && cls === 'e'); }
  function openLogs() {
    logLvl = 'all';
    openDlg(dlgHead('', 'Logs', 'Live bridge log') + '<div class="hd"><span class="seg" id="log-lvl"><button data-lvl="all" class="on">All</button>' +
      '<button data-lvl="w">Warnings</button><button data-lvl="e">Errors</button></span><a class="x more-l" href="/api/log/download">Download</a></div>' +
      '<div class="logbox" id="logbox"></div><div class="foot"><button class="btn primary grow" data-close>Close</button></div>', '',
      function () { if (logES) logES.close(); logES = null; });
    var box = $('logbox');
    if (typeof EventSource === 'undefined') { box.textContent = 'This browser cannot stream logs. Use Download.'; return; }
    logES = new EventSource('/api/log/stream');
    logES.onmessage = function (ev) {
      var t = ev.data, line = document.createElement('div');
      line.className = /ERROR|CRITICAL/.test(t) ? 'e' : /WARN/.test(t) ? 'w' : '';
      line.textContent = t;
      line.hidden = logHidden(line.className);
      var atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
      box.appendChild(line);
      while (box.children.length > 1500) box.removeChild(box.firstChild);
      if (atEnd) box.scrollTop = box.scrollHeight;
    };
  }
  function setLogLevel(l) {
    logLvl = l;
    var b = $('log-lvl').children, lines = $('logbox').children;
    for (var i = 0; i < b.length; i++) b[i].className = b[i].getAttribute('data-lvl') === l ? 'on' : '';
    for (var j = 0; j < lines.length; j++) lines[j].hidden = logHidden(lines[j].className);
  }
  function saveSettings() {
    var body = {}, k;
    for (k in SET.orig) if (SET.orig.hasOwnProperty(k)) body[k] = SET.orig[k];
    for (k in SET.edit) if (SET.edit.hasOwnProperty(k)) body[k] = SET.edit[k];
    api('/api/settings', body).then(function () { SET.edit = {}; updSavebar(); restarting('Saved. The bridge is restarting…'); }).catch(fail);
  }

  // ══ Actions ═══════════════════════════════════════════════════════════════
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
  function toggleMenu(panelId, btnId, force) {
    var p = $(panelId), open = force || p.hidden;
    closeMenus(panelId);
    p.hidden = !open;
    $(btnId).setAttribute('aria-expanded', open ? 'true' : 'false');
    if (panelId === 'bellp') $('bell').className = 'ib' + (open ? ' on' : '');
  }
  var DRY = [['pla', 'PLA'], ['pla_plus', 'PLA+'], ['petg', 'PETG'], ['tpu', 'TPU'], ['abs_asa', 'ABS / ASA'], ['pa_pc', 'PA / PC'], ['custom_1'], ['custom_2'], ['custom_3']];
  function aceId() { return (S.ace_units && S.ace_units.length) ? S.ace_units[0] : 0; }
  function openDry() {
    if ((S.ace_drying || {}).status) {
      if (confirm('Stop drying?')) act('/api/ace/dry', {action: 'stop', ace_id: aceId()}, 'Drying stopped');
      return;
    }
    var pr = S.ace_dry_presets || {}, h = '';
    DRY.forEach(function (d) {
      var p = pr[d[0]];
      if (p) h += '<button data-dry="' + d[0] + '">' + esc(d[1] || p.name || d[0]) + '<small>' + p.temp + ' °C · ' + dur(p.duration_sec) + '</small></button>';
    });
    setHtml('dry-menu', h);
    toggleMenu('dry-menu', 'dry-btn');
  }
  function reloadAfter(promise) { return promise.then(function () { restarting(); }).catch(fail); }

  document.addEventListener('click', function (ev) {
    if (ev.target === $('scrim')) return closeDlg();
    var t = ev.target.closest ? ev.target.closest('button, a, tr[data-slot], li[data-file]') : null;
    var inMenu = ev.target.closest && ev.target.closest('.menu, .bellp');
    if (!t) { if (!inMenu) closeMenus(); return; }
    // plugin markup handles its own clicks
    if (t.closest('.kx-plugin-slot')) return;
    if (t.parentNode && t.parentNode.id === 'snav' && t.getAttribute('href') === location.hash) return route();
    var id = t.id, a;
    if (id === 'bell') return toggleMenu('bellp', 'bell');
    if (id === 'psw') return toggleMenu('psw-menu', 'psw');
    if (id === 'dry-btn') return openDry();
    if (!inMenu) closeMenus();
    if (t.hasAttribute('data-close')) return closeDlg();
    if (id === 'bell-read') { lastRead = Date.now(); localStorage.setItem('kxLastRead', String(lastRead)); return renderEvents(); }

    // dashboard
    if ((a = t.getAttribute('data-act'))) {
      if (a === 'stop') { if (confirm('Stop the print? This cannot be undone.')) act('/printer/print/cancel', {}, 'Stopping print'); }
      else if (t.getAttribute('data-mode') === 'resume') act('/printer/print/resume', {}, 'Resuming');
      else act('/printer/print/pause', {}, 'Pausing');
      return;
    }
    if ((a = t.getAttribute('data-temp'))) {
      var key = a === 'nozzle' ? 'nozzle_target' : 'bed_target', cap = a === 'nozzle' ? 300 : 110;
      var v = Math.max(0, Math.min(cap, Math.round((S[key] || 0) / 5) * 5 + +t.getAttribute('data-d')));
      S[key] = v; renderControl(isActive());
      var tb = {}; tb[a] = v;
      return act('/api/temperature', tb);
    }
    if ((a = t.getAttribute('data-mode')) && t.parentNode.id === 'c-speed') { S.print_speed_mode = +a; renderControl(isActive()); return act('/api/speed', {mode: +a}); }
    if (id === 'c-light' || id === 'cam-light') { S.light_on = !S.light_on; renderControl(isActive()); return act('/api/light', {on: S.light_on}); }
    if ((a = t.getAttribute('data-step'))) {
      step = +a;
      var sb = $('step').children;
      for (var i = 0; i < sb.length; i++) sb[i].className = sb[i] === t ? 'on' : '';
      return;
    }
    if ((a = t.getAttribute('data-ax'))) return act('/api/axis', {axis: +a, move_type: 1, distance: +t.getAttribute('data-dir') * step});
    if ((a = t.getAttribute('data-home'))) return act('/api/axis', {axis: +a, move_type: 2, distance: 0});
    if (t.hasAttribute('data-reprint')) { var hr = histRows[+t.getAttribute('data-reprint')]; if (hr) openPrintById(hr.gcode_file_id); return; }
    if ((a = t.getAttribute('data-dry'))) {
      var dp = (S.ace_dry_presets || {})[a];
      closeMenus();
      if (dp) act('/api/ace/dry', {action: 'start', target_temp: dp.temp, duration: Math.round(dp.duration_sec / 60), ace_id: aceId()}, 'Drying started');
      return;
    }
    if (t.hasAttribute('data-slot')) return openSlot(+t.getAttribute('data-slot'));
    if (id === 'ready-print') return openPrintByName(S.file_ready);
    if (id === 'ready-dismiss') return act('/api/file_ready/clear');
    if (id === 'skip-btn' || id === 'skip-btn-m') return openSkip();
    // reset clears the bridge's backoff after the printer rate-limited the stream
    if (id === 'cam-start') return api('/api/camera/start', {}).then(function () { return api('/api/camera/reset', {}); })
      .then(camStart).catch(function (e) { cam.failed = true; fail(e); });
    if (id === 'motors-off') return act('/api/axis', {action: 'turnOff'}, 'Motors off');
    if (id === 'ace-af') {
      var on = !(S.ace_auto_feed || {})[aceId()];
      return act('/api/ace/auto_feed', {ace_id: aceId(), on: on}, on ? 'Auto refill on' : 'Auto refill off');
    }
    if (id === 'c-power') {
      var me = currentPrinter() || printers[0], pa = power[me.id] === 'on' ? 'off' : 'on';
      if (pa === 'off' && !confirm(isActive() ? 'A print is running. Cut the printer\'s power anyway? The print will be lost.' :
          'Turn the printer off?')) return;
      return api((me.bridge_url || '') + '/kx/printers/' + encodeURIComponent(me.id) + '/power', {action: pa}).then(function () {
        power[me.id] = pa; watts[me.id] = null; renderControl(isActive()); toast('Printer turning ' + pa);
        setTimeout(function () { loadPower(me); }, 2000);
      }).catch(fail);
    }
    if (id === 'cam-stop') { cam.wanted = false; camDrop(); return act('/api/camera/stop'); }
    if (id === 'cam-snap') return window.open('/api/camera/snapshot?t=' + Date.now(), '_blank');
    if (id === 'cam-full') { var c = $('cam'), fs = c.requestFullscreen || c.webkitRequestFullscreen; if (fs) fs.call(c); return; }

    // files
    if ((a = t.getAttribute('data-tab'))) {
      F.tab = a; renderFiles();
      if (a === 'printer') { if (!F.printer) loadPrinterFiles(); else loadPrinterThumbs(); }
      return;
    }
    if ((a = t.getAttribute('data-fprint'))) return openPrintById(a);
    if ((a = t.getAttribute('data-fdel'))) {
      var df = fileById(a);
      if (df && confirm('Delete ' + df.filename + ' from the bridge?')) api('/kx/files/' + encodeURIComponent(a), undefined, 'DELETE').then(function () { F.sel = null; closeDlg(); loadStore(); }).catch(fail);
      return;
    }
    if ((a = t.getAttribute('data-pdel'))) {
      if (confirm('Delete ' + a + ' from the printer\'s storage?')) api('/kx/printer-files/delete', {filenames: [a]}).then(function () { toast('Deleted'); loadPrinterFiles(); }).catch(fail);
      return;
    }
    if ((a = t.getAttribute('data-file'))) {
      if (window.innerWidth <= 1100) { var sf = fileById(a); if (sf) openDlg(fileDetail(sf, true), 'narrow'); return; }
      F.sel = a; return renderFiles();
    }

    // print dialog
    if ((a = t.getAttribute('data-pick'))) { P.open = P.open === +a ? null : +a; return renderPrint(); }
    if ((a = t.getAttribute('data-opt'))) { var o = a.split(':'); P.map[+o[0]] = +o[1]; P.open = null; return renderPrint(); }
    if (t.hasAttribute('data-preset')) { P.map = autoMap(P.paints); P.open = null; return renderPrint(); }
    if (t.hasAttribute('data-pal')) { P.al = !P.al; return renderPrint(); }
    if (t.hasAttribute('data-pai')) { P.ai = !P.ai; return renderPrint(); }
    if (t.hasAttribute('data-pskip')) {
      P.skipOpen = !P.skipOpen; renderPrint();
      if (P.skipOpen && P.objs === null) {
        var pf = P.f;
        api('/kx/files/' + encodeURIComponent(pf.id) + '/objects').then(function (j) {
          if (P && P.f === pf) { P.objs = j.result || {names: []}; P.objs.names = P.objs.names || []; renderPrint(); }
        }).catch(function () { if (P) { P.objs = {names: []}; renderPrint(); } });
      }
      return;
    }
    if ((a = t.getAttribute('data-pobj'))) {
      var n = P.objs.names[+a], pi = P.skip.indexOf(n);
      if (pi >= 0) P.skip.splice(pi, 1); else P.skip.push(n);
      return renderPrint();
    }
    if (t.hasAttribute('data-pgo')) return printGo();

    // skip objects
    if ((a = t.getAttribute('data-kobj'))) {
      var kn = K.names[+a], ki = K.sel.indexOf(kn);
      if (ki >= 0) K.sel.splice(ki, 1); else K.sel.push(kn);
      return renderSkip();
    }
    if (t.hasAttribute('data-kgo')) {
      if (!confirm('Skipped objects stop printing for the rest of this job. Continue?')) return;
      return api('/kx/skip', {names: K.sel}).then(function () { closeDlg(); toast('Objects skipped'); }).catch(fail);
    }

    // slot editor
    if ((a = t.getAttribute('data-sw'))) {
      var sc = filNow()[2][+a];
      E.hex = '#' + sc[1].split(',')[0]; E.cname = sc[0]; E.custom = false;
      return renderSlot();
    }
    if (t.hasAttribute('data-scustom')) { E.custom = true; E.cname = ''; return renderSlot(); }
    if (t.hasAttribute('data-sprof')) { E.profOpen = true; return renderSlot(); }
    if ((a = t.getAttribute('data-feed'))) return act('/api/ams/feed', {slot_index: E.gi, type: +a}, a === '1' ? 'Feeding' : 'Retracting');
    if (t.hasAttribute('data-sgo')) return slotSave();

    // settings
    if (t.hasAttribute('data-key') && (t.className.indexOf('tog') >= 0 || t.hasAttribute('data-chk'))) {
      var sk = t.getAttribute('data-key');
      setVal(sk, +sv(sk) ? 0 : 1);
      if (t.closest('#dlg')) { if (t.className.indexOf('tog') >= 0) t.className = 'tog' + (+sv(sk) ? ' on' : ''); return; }
      return renderSettings();
    }
    if (t.hasAttribute('data-pedit')) return openPrinterEdit();
    if (t.hasAttribute('data-padd')) {
      var ip = $('add-ip').value.trim();
      if (!ip) return toast('Enter the printer\'s IP address', true);
      toast('Reading credentials from ' + ip + '…', false, true);
      return reloadAfter(api('/kx/printers/add', {printer_ip: ip}));
    }
    if ((a = t.getAttribute('data-prm'))) {
      if (confirm('Remove this printer from the bridge?')) reloadAfter(api('/kx/printers/' + encodeURIComponent(a), undefined, 'DELETE'));
      return;
    }
    if ((a = t.getAttribute('data-ptoggle'))) {
      var pl = pluginById(a), turnOn = !pl || pl.state !== 'ok';
      if (confirm((turnOn ? 'Turn on ' : 'Turn off ') + (pl ? pl.name : a) + '? The bridge restarts.'))
        reloadAfter(api('/kx/plugins/' + encodeURIComponent(a) + (turnOn ? '/enable' : '/disable'), {}));
      return;
    }
    if ((a = t.getAttribute('data-pon'))) return reloadAfter(api('/kx/plugins/' + encodeURIComponent(a) + '/enable', {}));
    if ((a = t.getAttribute('data-pset'))) return openPluginSettings(a);
    if (t.hasAttribute('data-ntest')) {
      if (dirty()) return toast('Save first, then send a test', true);
      return api('/kx/plugin/notify/test', {}).then(function (j) {
        var r = j.result || {}, parts = [], bad = false;
        for (var ch in r) if (r.hasOwnProperty(ch)) { parts.push(ch + (r[ch] ? ' sent' : ' failed')); if (!r[ch]) bad = true; }
        toast(parts.join(', ') || 'Sent', bad);
      }).catch(fail);
    }
    if (t.hasAttribute('data-kxg')) {
      return api('/api/kxgauge/test', {url: sv('kxgauge_url')}).then(function (d) { setText('kxg-r', 'Connected' + (d.emotion ? ' (' + d.emotion + ')' : '')); })
        .catch(function (e) { setText('kxg-r', e.message); });
    }
    if (id === 'vendors-btn') {
      if (PROFS) return openVendors();
      return api('/kx/filament/profiles').then(function (j) { PROFS = j.result || []; openVendors(); }).catch(fail);
    }
    if ((a = t.getAttribute('data-vend'))) return openVendors.toggle(a, t);
    if (t.hasAttribute('data-vsave')) return openVendors.save();
    if (id === 'drypre-btn') return openDryPresets();
    if (t.hasAttribute('data-dpsave')) return openDryPresets.apply();
    if (id === 'prof-list-btn') return openProfiles();
    if ((a = t.getAttribute('data-pdelprof'))) {
      var pp = a.split('\u0001');
      if (!pp[0] || !pp[1]) return;  // without both the endpoint deletes every imported profile
      return api('/kx/filament/profiles/user?vendor=' + encodeURIComponent(pp[0]) + '&name=' + encodeURIComponent(pp[1]), undefined, 'DELETE')
        .then(function () { PROFS = null; openProfiles(); loadProfCount(); }).catch(fail);
    }
    if (id === 'logs-btn') return openLogs();
    if ((a = t.getAttribute('data-lvl'))) return setLogLevel(a);
    if (id === 'restart-btn') { if (confirm('Restart the bridge?')) reloadAfter(api('/api/restart', {})); return; }
    if (id === 'upd-btn') {
      if (t.getAttribute('data-upd') === 'apply') {
        if (confirm('Install the update and restart the bridge?')) api('/api/update/apply', {}).then(function () {
          toast('Updating…', false, true); setTimeout(function () { location.reload(); }, 15000);
        }).catch(fail);
      } else checkUpdate();
      return;
    }
    if (id === 'save-go') return saveSettings();
    if (id === 'save-discard') { SET.edit = {}; updSavebar(); return renderSettings(); }
  });

  document.addEventListener('input', function (ev) {
    var t = ev.target, k;
    if (t.closest && t.closest('.kx-plugin-slot')) return;
    if (t.id === 'files-q') { F.q = t.value; return renderFiles(); }
    if (t.id === 'se-hex') { if (/^#?[0-9a-f]{6}$/i.test(t.value)) { E.hex = ('#' + t.value.replace('#', '')).toUpperCase(); E.cname = ''; $('se-pick').value = E.hex.toLowerCase(); slotLive(); } return; }
    if (t.id === 'se-pick') { E.hex = t.value.toUpperCase(); E.cname = ''; $('se-hex').value = E.hex; slotLive(); return; }
    if ((k = t.getAttribute('data-skey')) && t.tagName === 'INPUT') {
      var st = t.getAttribute('data-stype'), v = t.value;
      if (st === 'int') v = parseInt(v || '0', 10); else if (st === 'float') v = parseFloat(v || '0');
      return setVal(k, v);
    }
  });
  document.addEventListener('change', function (ev) {
    var t = ev.target, k;
    if (t.closest && t.closest('.kx-plugin-slot')) return;
    if (t.id === 'c-fan-r') { S.fan_speed = +t.value; renderControl(isActive()); return act('/api/fan', {speed: +t.value}); }
    if (t.id === 'upload-in') { if (t.files[0]) uploadFile(t.files[0]); t.value = ''; return; }
    if (t.id === 'prof-in') { if (t.files.length) importProfiles(t.files); t.value = ''; return; }
    if (t.id === 'se-brand') {
      E.brand = t.value; localStorage.setItem('kxBrand', t.value);
      var bf = fils(), keep = null;
      for (var bi = 0; !keep && bi < bf.length; bi++) if (fam(bf[bi][1]) === fam(E.type)) keep = bf[bi];
      pickFil((keep || bf[0] || [''])[0]);
      return renderSlot();
    }
    if (t.id === 'se-fil') { pickFil(t.value); return renderSlot(); }
    if (t.id === 'se-prof') { E.prof = t.value; E.profAuto = false; return; }
    if (t.id === 's-default-slot') return setVal('default_ams_slot', t.value);
    if ((k = t.getAttribute('data-skey')) && t.tagName === 'SELECT') return setVal(k, t.value);
    if ((k = t.getAttribute('data-mkey'))) {
      var m = JSON.parse(JSON.stringify(sv(k) || {})); m[t.getAttribute('data-mk')] = t.value;
      return setVal(k, m);
    }
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closeMenus(); closeDlg(); } });
  $('cam-img').addEventListener('load', function () { camShow(true); });
  $('cam-img').addEventListener('error', function () { cam.failed = true; camDrop(); });
  document.addEventListener('visibilitychange', function () {
    // an MJPEG <img> streams forever; drop it while the tab is hidden
    if (document.hidden) camDrop();
    else if (view === 'dash' && cam.wanted && !cam.failed) camStart();
  });
  // drop a G-code anywhere on the files view to upload it
  document.addEventListener('dragover', function (e) { if (view === 'files') e.preventDefault(); });
  document.addEventListener('drop', function (e) {
    if (view !== 'files' || !e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault(); uploadFile(e.dataTransfer.files[0]);
  });
  window.addEventListener('hashchange', route);
  window.addEventListener('beforeunload', function (e) { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });

  // ── dropdowns ────────────────────────────────────────────────────────────
  // Every <select>, ours and plugin widgets', stays in the page hidden and
  // keeps its value and change events, so no handler has to know. A button
  // shows the value and opens a menu in the app's style instead of the
  // system list. <option data-color="#RRGGBB"> adds a swatch.
  var dd = null;  // trigger button of the open dropdown
  var ddm = document.createElement('div');
  ddm.className = 'menu ddm'; ddm.id = 'ddm'; ddm.setAttribute('role', 'listbox'); ddm.hidden = true;
  document.body.appendChild(ddm);
  function ddScan() {
    var sels = document.getElementsByTagName('select');
    for (var i = 0; i < sels.length; i++) {
      var sel = sels[i], b = sel._dd, o = sel.options[sel.selectedIndex], txt = o ? o.text : '';
      if (!b) {
        b = sel._dd = document.createElement('button');
        b.type = 'button'; b.className = 'inp dd'; b._sel = sel;
        b.setAttribute('aria-haspopup', 'listbox'); b.setAttribute('aria-expanded', 'false');
        if (sel.getAttribute('aria-label')) b.setAttribute('aria-label', sel.getAttribute('aria-label'));
        b.style.flex = sel.style.flex; b.style.width = sel.style.width; b.style.minWidth = sel.style.minWidth;
        b._sw = document.createElement('i'); b._sw.className = 'ddc'; b._sw.hidden = true;
        b._lbl = document.createElement('span');
        b.appendChild(b._sw); b.appendChild(b._lbl);
        sel.parentNode.insertBefore(b, sel);  // before: a wrapping <label> then opens it
        sel.hidden = true;
      }
      if (b._lbl.textContent !== txt) b._lbl.textContent = txt;  // unchanged text must not mutate, or the observer loops
      var col = (o && o.getAttribute('data-color')) || '';
      if (b._sw.hidden !== !col) b._sw.hidden = !col;
      if (col && b._sw.getAttribute('data-c') !== col) { b._sw.setAttribute('data-c', col); b._sw.style.background = col; }
      if (b.disabled !== sel.disabled) b.disabled = sel.disabled;
    }
  }
  function ddOpen(b) {
    var sel = b._sel, h = '', grp = null;
    for (var i = 0; i < sel.options.length; i++) {
      var o = sel.options[i], g = o.parentNode.tagName === 'OPTGROUP' ? o.parentNode.label : null, on = i === sel.selectedIndex;
      if (g && g !== grp) h += '<div class="ddg">' + esc(g) + '</div>';
      grp = g;
      var col = o.getAttribute('data-color');
      h += '<button type="button" role="option" data-ddi="' + i + '" aria-selected="' + on + '"' + (on ? ' class="on"' : '') +
        (o.disabled ? ' disabled' : '') + '>' + (col ? '<i class="ddc" style="background:' + esc(col) + '"></i>' : '') +
        '<span>' + esc(o.text) + '</span>' + (on ? ic('check') : '') + '</button>';
    }
    ddm.innerHTML = h; ddm.hidden = false;
    var r = b.getBoundingClientRect(), vh = window.innerHeight, below = vh - r.bottom - 14, up = below < 220 && r.top - 14 > below;
    ddm.style.minWidth = r.width + 'px';
    ddm.style.maxHeight = Math.min(360, up ? r.top - 14 : below) + 'px';
    ddm.style.top = up ? 'auto' : r.bottom + 6 + 'px';
    ddm.style.bottom = up ? vh - r.top + 6 + 'px' : 'auto';
    ddm.style.left = Math.max(8, Math.min(r.left, window.innerWidth - ddm.offsetWidth - 8)) + 'px';
    b.setAttribute('aria-expanded', 'true'); dd = b;
    var cur = ddm.querySelector('.on') || ddm.querySelector('button:not([disabled])');
    if (cur) { ddm.scrollTop = cur.offsetTop - ddm.clientHeight / 2; cur.focus(); }  // scroll first so focus can't scroll the page
  }
  function ddClose(refocus) {
    if (!dd) return;
    ddm.hidden = true; dd.setAttribute('aria-expanded', 'false');
    if (refocus) dd.focus();
    dd = null;
  }
  function ddPick(i) {
    var sel = dd._sel;
    ddClose(true);
    if (sel.selectedIndex === i) return;
    sel.selectedIndex = i;
    var ev = document.createEvent('HTMLEvents'); ev.initEvent('change', true, false);
    sel.dispatchEvent(ev);
    ddScan();
  }
  // capture phase: before the app's click handler, and also inside plugin widgets
  document.addEventListener('click', function (ev) {
    var t = ev.target.closest ? ev.target.closest('.dd, #ddm button') : null;
    if (!t) {
      // like the system list, a click outside only closes it (so it can't also close a dialog)
      if (dd && !ddm.contains(ev.target)) { ddClose(); ev.stopPropagation(); ev.preventDefault(); }
      return;
    }
    ev.stopPropagation();
    if (t.hasAttribute('data-ddi')) return ddPick(+t.getAttribute('data-ddi'));
    var was = dd === t;
    ddClose();
    if (!was) ddOpen(t);
  }, true);
  document.addEventListener('keydown', function (e) {
    if (!dd) {
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && e.target._sel) { e.preventDefault(); ddOpen(e.target); }
      return;
    }
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); return ddClose(true); }
    if (e.key === 'Tab') return ddClose();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      var bs = [].slice.call(ddm.querySelectorAll('button:not([disabled])')), i = bs.indexOf(document.activeElement);
      var n = bs[Math.max(0, Math.min(bs.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (n) n.focus();
    }
  }, true);
  window.addEventListener('resize', function () { ddClose(); });
  document.addEventListener('scroll', function (e) { if (dd && e.target !== ddm) ddClose(); }, true);
  new MutationObserver(ddScan).observe(document.body, {childList: true, subtree: true});
  ddScan();

  // ── live state ───────────────────────────────────────────────────────────
  // The bridge pushes the state on every printer report (/api/state/stream).
  // poll() is only a one-shot refresh right after an action.
  function onState(s) {
    var seq = S.event_seq;
    S = s; render();
    KX._emit('status:updated', {state: s});
    if (seq != null && s.event_seq !== seq) { loadEvents(); loadHistory(); }
  }
  function poll() { api('/api/state').then(onState).catch(function () {}); }
  function connect() {
    var es = new EventSource('/api/state/stream');
    es.onmessage = function (e) { onState(JSON.parse(e.data)); };
    es.onerror = function () {
      S.connection_error = 'bridge not reachable'; render();
      // EventSource retries by itself unless the bridge answered with an error
      if (es.readyState === 2) setTimeout(connect, 3000);
    };
  }
  // what the stream doesn't carry: plug power, other printers, notification results
  setInterval(function () {
    if (document.hidden) return;
    tick++;
    loadPower(currentPrinter() || printers[0]);
    if (tick % 2 === 0) pollOthers();
    if (tick % 3 === 0) loadEvents();
    if (tick % 6 === 0) loadProfiles();
    if (tick % 12 === 0) { loadSpoolman(); loadPrinters(); }
  }, 5000);

  loadPrinters(); loadProfiles(); loadHistory(); loadSpoolman(); loadEvents(); loadPlugins();
  route();
  connect();
  // an MJPEG stream never finishes loading; starting it before the load event
  // would keep the page (and OrcaSlicer's device tab) in a loading state forever
  window.addEventListener('load', function () { if (view === 'dash') camStart(); });
})();
