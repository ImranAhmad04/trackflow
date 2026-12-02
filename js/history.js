/* ============================================================
   TrackFlow — Phase 4: history and stops
   - Admin picks a writer + date range
   - Sessions from sessions/{uid}; stops recomputed from
     locations/{uid}/{sessionId} on demand
   - Stop = within 30 m of an anchor for >= 3 min (max 2-min gap)
   ============================================================ */
(function () {
  'use strict';

  var logoutBtn   = document.getElementById('logout');
  var writerSel   = document.getElementById('writer-select');
  var fromInput   = document.getElementById('from-date');
  var toInput     = document.getElementById('to-date');
  var loadBtn     = document.getElementById('load-btn');
  var statusEl    = document.getElementById('history-status');
  var summaryEl   = document.getElementById('history-summary');
  var sessionsEl  = document.getElementById('sessions');
  var statSess    = document.getElementById('stat-sessions');
  var statDur     = document.getElementById('stat-duration');
  var statDist    = document.getElementById('stat-distance');
  var statSpeed   = document.getElementById('stat-avg-speed');
  var statStops   = document.getElementById('stat-stops');
  var statMax     = document.getElementById('stat-max-speed');
  var presetBtns  = document.querySelectorAll('.preset-btn');

  var cfg = window.firebaseConfig;
  if (!cfg || !cfg.apiKey || String(cfg.apiKey).indexOf('PASTE') === 0) {
    showStatus('Firebase is not configured. Edit js/config.js.', 'err');
    return;
  }
  if (typeof L === 'undefined') {
    showStatus('Map library failed to load. Check your internet and reload.', 'err');
    return;
  }

  firebase.initializeApp(cfg);
  var auth = firebase.auth();
  var db   = firebase.database();

  var adminUid  = null;
  var usersMap  = {};
  var sessionMaps = {};
  var cardsById = {};
  var pointsCache = {};

  var STOP_RADIUS_M       = 30;
  var STOP_MIN_DURATION_MS = 3 * 60 * 1000;
  var STOP_MAX_GAP_MS     = 2 * 60 * 1000;

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtTime(ms) {
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function fmtDate(ms) {
    var d = new Date(ms);
    return pad2(d.getDate()) + '/' + pad2(d.getMonth() + 1) + '/' + d.getFullYear();
  }
  function fmtDuration(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm';
    return sec + 's';
  }
  function fmtDistance(m) {
    return ((m || 0) / 1000).toFixed(2) + ' km';
  }
  function fmtSpeed(mps) {
    if (!mps || !isFinite(mps)) return '—';
    return (mps * 3.6).toFixed(1) + ' km/h';
  }
  function haversine(lat1, lon1, lat2, lon2) {
    var R = 6371000, r = Math.PI / 180;
    var dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * r) * Math.cos(lat2 * r) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  function localDateStr(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function startOfDayMs(str) {
    var p = str.split('-');
    return new Date(+p[0], +p[1] - 1, +p[2], 0, 0, 0, 0).getTime();
  }
  function endOfDayMs(str) {
    var p = str.split('-');
    return new Date(+p[0], +p[1] - 1, +p[2], 23, 59, 59, 999).getTime();
  }

  function showStatus(msg, kind) {
    statusEl.hidden = false;
    statusEl.className = 'history-status status-' + (kind || 'info');
    statusEl.textContent = msg;
  }
  function hideStatus() { statusEl.hidden = true; }

  function detectStops(points) {
    if (!points || points.length < 2) return [];
    var sorted = points.slice().sort(function (a, b) { return a.t - b.t; });
    var stops = [];
    var i = 0;
    while (i < sorted.length) {
      var anchor = sorted[i];
      var j = i + 1;
      while (
        j < sorted.length &&
        haversine(anchor.lat, anchor.lon, sorted[j].lat, sorted[j].lon) <= STOP_RADIUS_M &&
        (sorted[j].t - sorted[j - 1].t) <= STOP_MAX_GAP_MS
      ) { j++; }
      var first = sorted[i];
      var last  = sorted[j - 1];
      var dur   = last.t - first.t;
      if (dur >= STOP_MIN_DURATION_MS && (j - i) >= 2) {
        var latSum = 0, lonSum = 0, n = 0;
        for (var k = i; k < j; k++) { latSum += sorted[k].lat; lonSum += sorted[k].lon; n++; }
        stops.push({
          startT: first.t, endT: last.t, durationMs: dur,
          lat: latSum / n, lon: lonSum / n, pointCount: n
        });
      }
      i = (j === i + 1) ? i + 1 : j;
    }
    return stops;
  }

  function getPoints(writerUid, sessionId) {
    if (pointsCache[sessionId]) return Promise.resolve(pointsCache[sessionId]);
    return db.ref('locations/' + writerUid + '/' + sessionId).once('value').then(function (snap) {
      var data = snap.val() || {};
      var pts = Object.keys(data).map(function (k) {
        var p = data[k];
        return { t: p.t, lat: p.lat, lon: p.lon, acc: p.acc, spd: p.spd };
      }).filter(function (p) { return p.t && p.lat && p.lon; })
        .sort(function (a, b) { return a.t - b.t; });
      pointsCache[sessionId] = pts;
      return pts;
    });
  }

  function renderSessions(sessions) {
    sessionsEl.innerHTML = '';
    cardsById = {};
    if (sessions.length === 0) {
      sessionsEl.innerHTML = '<p class="session-empty">No sessions in this date range.</p>';
      return;
    }
    var frag = document.createDocumentFragment();
    sessions.forEach(function (sess) {
      var startMs = sess.startTime || 0;
      var endMs   = sess.endTime || null;
      var durMs   = endMs ? (endMs - startMs) : (Date.now() - startMs);
      var distM   = sess.totalDistance || 0;
      var avgMps  = durMs > 0 ? (distM / (durMs / 1000)) : 0;

      var el = document.createElement('div');
      el.className = 'session-card';
      el.dataset.sessionId = sess.id;
      cardsById[sess.id] = el;

      var header = document.createElement('button');
      header.type = 'button';
      header.className = 'session-header';
      header.innerHTML =
        '<div class="session-when">' +
          '<div class="session-date">' + fmtDate(startMs) + '</div>' +
          '<div class="session-time">' + fmtTime(startMs) + ' – ' +
            (endMs ? fmtTime(endMs) : 'in progress') + '</div>' +
        '</div>' +
        '<div class="session-metrics">' +
          '<span>' + fmtDuration(durMs) + '</span>' +
          '<span>' + fmtDistance(distM) + '</span>' +
          '<span>avg ' + fmtSpeed(avgMps) + '</span>' +
          '<span>max ' + fmtSpeed(sess.maxSpeed) + '</span>' +
          '<span class="session-stop-count">…</span>' +
        '</div>' +
        '<span class="session-chevron">›</span>';
      header.addEventListener('click', function () { toggleSession(el, sess); });

      var body = document.createElement('div');
      body.className = 'session-body';
      body.hidden = true;

      el.appendChild(header);
      el.appendChild(body);
      frag.appendChild(el);
    });
    sessionsEl.appendChild(frag);
  }

  function toggleSession(el, sess) {
    var body = el.querySelector('.session-body');
    var isOpen = !body.hidden;

    if (isOpen) {
      body.hidden = true;
      el.classList.remove('session-card--open');
      destroySessionMap(sess.id);
      return;
    }

    document.querySelectorAll('.session-card--open').forEach(function (other) {
      if (other === el) return;
      var b = other.querySelector('.session-body');
      if (b) b.hidden = true;
      other.classList.remove('session-card--open');
      destroySessionMap(other.dataset.sessionId);
    });

    el.classList.add('session-card--open');
    body.hidden = false;
    loadSessionDetail(sess, body);
  }

  function destroySessionMap(sessionId) {
    var m = sessionMaps[sessionId];
    if (m) { try { m.remove(); } catch (e) {} delete sessionMaps[sessionId]; }
  }

  function loadSessionDetail(sess, container) {
    container.innerHTML = '<p class="session-loading">Loading points…</p>';
    getPoints(writerSel.value, sess.id).then(function (pts) {
      if (pts.length === 0) {
        container.innerHTML = '<p class="session-empty">No points for this session.</p>';
        return;
      }
      var stops = detectStops(pts);
      renderSessionDetail(container, sess, pts, stops);
    }).catch(function (err) {
      container.innerHTML = '<p class="session-empty">Could not load points: ' +
        (err && (err.code || err.message) || 'unknown') + '</p>';
    });
  }

  function renderSessionDetail(container, sess, points, stops) {
    container.innerHTML = '';

    var sp = points[0], ep = points[points.length - 1];
    function gmaps(p) {
      var txt = p.lat.toFixed(5) + ', ' + p.lon.toFixed(5);
      return '<a href="https://www.google.com/maps?q=' + p.lat + ',' + p.lon +
             '" target="_blank" rel="noopener">' + txt + '</a>';
    }
    var info = document.createElement('div');
    info.className = 'ride-info';
    info.innerHTML =
      '<div><strong>Start</strong> ' + fmtTime(sess.startTime) + ' \u00B7 ' + gmaps(sp) + '</div>' +
      '<div><strong>' + (sess.endTime ? 'End' : 'Latest') + '</strong> ' +
        (sess.endTime ? fmtTime(sess.endTime) : 'in progress') + ' \u00B7 ' + gmaps(ep) + '</div>' +
      '<div><strong>Distance</strong> ' + fmtDistance(sess.totalDistance) +
        ' \u00B7 <strong>Max speed</strong> ' + fmtSpeed(sess.maxSpeed) + '</div>';
    container.appendChild(info);

    var mapDiv = document.createElement('div');
    mapDiv.className = 'session-map';
    container.appendChild(mapDiv);

    var map = L.map(mapDiv, { zoomControl: false, attributionControl: true });
    sessionMaps[sess.id] = map;

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap contributors'
    }).addTo(map);

    var latlngs = points.map(function (p) { return [p.lat, p.lon]; });
    L.polyline(latlngs, { color: '#38bdf8', weight: 3, opacity: 0.85 }).addTo(map);

    L.circleMarker(latlngs[0], {
      radius: 7, color: '#22c55e', fillColor: '#22c55e', fillOpacity: 1, weight: 2
    }).addTo(map).bindTooltip('Start', { direction: 'top' });

    L.circleMarker(latlngs[latlngs.length - 1], {
      radius: 7, color: '#f87171', fillColor: '#f87171', fillOpacity: 1, weight: 2
    }).addTo(map).bindTooltip('End', { direction: 'top' });

    stops.forEach(function (stop, idx) {
      L.circle([stop.lat, stop.lon], {
        radius: STOP_RADIUS_M,
        color: '#f59e0b', fillColor: '#f59e0b', fillOpacity: 0.25, weight: 2
      }).addTo(map).bindTooltip('Stop ' + (idx + 1) + ' · ' + fmtDuration(stop.durationMs), {
        direction: 'top'
      });
    });

    if (latlngs.length > 1) {
      map.fitBounds(L.latLngBounds(latlngs), { padding: [20, 20], maxZoom: 17 });
    } else {
      map.setView(latlngs[0], 16);
    }
    setTimeout(function () { map.invalidateSize(); }, 50);

    var title = document.createElement('h3');
    title.className = 'stops-title';
    title.textContent = 'Stops (' + stops.length + ')';
    container.appendChild(title);

    if (stops.length === 0) {
      var none = document.createElement('p');
      none.className = 'session-empty';
      none.textContent = 'No stops of 3+ minutes were detected in this session.';
      container.appendChild(none);
      return;
    }

    var list = document.createElement('ul');
    list.className = 'stops-list';
    stops.forEach(function (stop, idx) {
      var li = document.createElement('li');
      li.className = 'stop-item';
      li.innerHTML =
        '<div class="stop-num">' + (idx + 1) + '</div>' +
        '<div class="stop-info">' +
          '<div class="stop-time">' +
            fmtTime(stop.startT) + ' – ' + fmtTime(stop.endT) +
            ' <span class="stop-duration">' + fmtDuration(stop.durationMs) + '</span>' +
          '</div>' +
          '<div class="stop-loc">' +
            stop.lat.toFixed(5) + ', ' + stop.lon.toFixed(5) +
          '</div>' +
        '</div>';
      li.addEventListener('click', function () {
        map.setView([stop.lat, stop.lon], 17);
      });
      list.appendChild(li);
    });
    container.appendChild(list);
  }

  function loadHistory() {
    hideStatus();

    var writerUid = writerSel.value;
    if (!writerUid) { showStatus('Select a writer first.', 'err'); return; }
    var fromStr = fromInput.value;
    var toStr   = toInput.value;
    if (!fromStr || !toStr) { showStatus('Pick both dates.', 'err'); return; }
    var fromMs = startOfDayMs(fromStr);
    var toMs   = endOfDayMs(toStr);
    if (fromMs > toMs) { showStatus('"From" must be before "To".', 'err'); return; }

    summaryEl.hidden = true;
    sessionsEl.innerHTML = '';
    Object.keys(sessionMaps).forEach(destroySessionMap);
    sessionMaps = {};
    pointsCache = {};
    statStops.textContent = '—';

    showStatus('Loading sessions…', 'info');
    loadBtn.disabled = true;

    db.ref('sessions/' + writerUid).once('value').then(function (snap) {
      var data = snap.val() || {};
      var sessions = Object.keys(data).map(function (id) {
        var s = data[id];
        return {
          id: id,
          startTime: s.startTime || 0,
          endTime: s.endTime || null,
          totalDistance: s.totalDistance || 0,
          maxSpeed: s.maxSpeed || 0
        };
      }).filter(function (s) {
        return s.startTime >= fromMs && s.startTime <= toMs;
      }).sort(function (a, b) { return b.startTime - a.startTime; });

      loadBtn.disabled = false;
      hideStatus();

      if (sessions.length === 0) {
        summaryEl.hidden = true;
        renderSessions([]);
        return;
      }

      var totalDur = 0, totalDist = 0;
      sessions.forEach(function (s) {
        var start = s.startTime;
        var end = s.endTime || Date.now();
        totalDur += (end - start);
        totalDist += (s.totalDistance || 0);
      });
      var avgMps = totalDur > 0 ? (totalDist / (totalDur / 1000)) : 0;

      statSess.textContent = String(sessions.length);
      statDur.textContent  = fmtDuration(totalDur);
      statDist.textContent = fmtDistance(totalDist);
      statSpeed.textContent = fmtSpeed(avgMps);
      statMax.textContent = fmtSpeed(Math.max.apply(null, sessions.map(function (s) { return s.maxSpeed || 0; })));
      summaryEl.hidden = false;

      renderSessions(sessions);
      computeStopCounts(writerUid, sessions);
    }).catch(function (err) {
      loadBtn.disabled = false;
      if (err && err.code === 'PERMISSION_DENIED') {
        showStatus('Permission denied reading sessions. Check the database rules.', 'err');
      } else {
        showStatus('Could not load: ' + (err && (err.code || err.message) || 'unknown'), 'err');
      }
    });
  }

  function computeStopCounts(writerUid, sessions) {
    var ended = sessions.filter(function (s) { return s.endTime; });
    if (ended.length === 0) { statStops.textContent = '0'; return; }

    statStops.textContent = '…';
    var totalStops = 0, done = 0, idx = 0;
    var CONCURRENCY = 5;
    var active = 0;

    function next() {
      while (done + active < ended.length && active < CONCURRENCY && idx < ended.length) {
        (function (sess) {
          active++;
          getPoints(writerUid, sess.id).then(function (pts) {
            var count = detectStops(pts).length;
            totalStops += count;
            var card = cardsById[sess.id];
            if (card) {
              var badge = card.querySelector('.session-stop-count');
              if (badge) badge.textContent = count + (count === 1 ? ' stop' : ' stops');
            }
          }).catch(function () {}).then(function () {
            active--;
            done++;
            if (done === ended.length) {
              statStops.textContent = String(totalStops);
            } else {
              next();
            }
          });
        })(ended[idx++]);
      }
    }
    next();
  }

  function populateWriters(users) {
    usersMap = users;
    writerSel.innerHTML = '';
    var entries = Object.keys(users)
      .map(function (uid) { return { uid: uid, u: users[uid] }; })
      .filter(function (x) { return x.u && x.u.role === 'writer'; })
      .sort(function (a, b) { return (a.u.name || '').localeCompare(b.u.name || ''); });

    if (entries.length === 0) {
      var opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No writers';
      writerSel.appendChild(opt);
      return;
    }
    entries.forEach(function (e) {
      var opt = document.createElement('option');
      opt.value = e.uid;
      opt.textContent = (e.u.name || e.uid.substring(0, 6)) + (e.u.active ? '' : ' (inactive)');
      writerSel.appendChild(opt);
    });
  }

  function applyPreset(name) {
    var today = new Date();
    var from = new Date(today);
    var to   = new Date(today);
    if (name === 'yesterday') { from.setDate(from.getDate() - 1); to.setDate(to.getDate() - 1); }
    else if (name === '7d')   { from.setDate(from.getDate() - 6); }
    else if (name === '30d')  { from.setDate(from.getDate() - 29); }
    fromInput.value = localDateStr(from);
    toInput.value   = localDateStr(to);
  }

  presetBtns.forEach(function (b) {
    b.addEventListener('click', function () {
      applyPreset(b.dataset.preset);
      if (writerSel.value) loadHistory();
    });
  });

  loadBtn.addEventListener('click', loadHistory);

  auth.onAuthStateChanged(function (user) {
    if (!user) { window.location.replace('index.html'); return; }
    adminUid = user.uid;

    db.ref('users/' + adminUid).once('value').then(function (snap) {
      var p = snap.val();
      if (!p || p.active !== true || (p.role !== 'admin' && p.role !== 'moderator')) {
        if (p && p.role === 'writer' && p.active === true) { window.location.replace('writer.html'); return; }
        return auth.signOut().then(function () { window.location.replace('index.html'); });
      }

      return db.ref('users').once('value').then(function (uSnap) {
        var users = uSnap.val() || {};
        populateWriters(users);

        applyPreset('today');
        var firstActive = null;
        Object.keys(users).forEach(function (uid) {
          if (firstActive) return;
          var u = users[uid];
          if (u && u.role === 'writer' && u.active === true) firstActive = uid;
        });
        if (firstActive) {
          writerSel.value = firstActive;
          loadHistory();
        }
      });
    }).catch(function (err) {
      showStatus('Could not load admin profile: ' +
        (err && (err.code || err.message) || 'unknown'), 'err');
    });
  });

  logoutBtn.addEventListener('click', function () {
    logoutBtn.disabled = true;
    auth.signOut().then(function () { window.location.replace('index.html'); });
  });
})();
