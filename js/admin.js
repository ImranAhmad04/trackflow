/* ============================================================
   TrackFlow — Phase 3: admin live map
   - One marker per active writer, from live/<uid>
   - LIVE (green) within 2 min, OLD (grey) beyond
   - OFF DUTY if live.active === false
   ============================================================ */
(function () {
  'use strict';

  var logoutBtn     = document.getElementById('logout');
  var mapEl         = document.getElementById('map');
  var offlineBanner = document.getElementById('offline-banner');
  var listEl        = document.getElementById('writer-list');
  var emptyEl       = document.getElementById('writer-empty');
  var countEl       = document.getElementById('writers-count');

  var cfg = window.firebaseConfig;
  if (!cfg || !cfg.apiKey || String(cfg.apiKey).indexOf('PASTE') === 0) {
    if (mapEl) mapEl.innerHTML = '<p style="padding:20px;color:#f87171">Firebase is not configured. Edit js/config.js.</p>';
    return;
  }
  if (typeof L === 'undefined') {
    if (mapEl) mapEl.innerHTML = '<p style="padding:20px;color:#f87171">Map library failed to load. Check your internet connection and reload.</p>';
    return;
  }

  firebase.initializeApp(cfg);
  var auth = firebase.auth();
  var db   = firebase.database();

  var map = L.map('map', { zoomControl: true }).setView([20, 0], 2);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }).addTo(map);

  var state      = {};
  var writerUids = [];
  var liveListeners = {};
  var fitted = false;
  var firebaseConnected = false;
  var authBooted = false;

  var LIVE_THRESHOLD_MS = 2 * 60 * 1000;

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function clockTime(ms) {
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function timeAgo(ms) {
    var s = Math.floor((Date.now() - ms) / 1000);
    if (s < 60) return s + 's ago';
    var m = Math.floor(s / 60);
    if (m < 60) return m + ' min ago';
    var h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    return Math.floor(h / 24) + 'd ago';
  }
  function safeName(uid) {
    var u = state[uid] && state[uid].user;
    return (u && u.name) || uid.substring(0, 6);
  }

  function computeStatus(live) {
    if (!live || typeof live.lat !== 'number' || typeof live.lon !== 'number') return 'no-data';
    if (live.active === false) return 'off-duty';
    var updated = live.updatedAt || live.t || 0;
    return (Date.now() - updated <= LIVE_THRESHOLD_MS) ? 'live' : 'old';
  }

  function buildListItem(uid) {
    var el = document.createElement('div');
    el.className = 'writer-item';
    el.dataset.uid = uid;
    el.innerHTML =
      '<span class="writer-dot writer-dot--no-data"></span>' +
      '<div class="writer-info">' +
        '<div class="writer-name"></div>' +
        '<div class="writer-meta">No data yet</div>' +
      '</div>';
    el.querySelector('.writer-name').textContent = safeName(uid);
    el.addEventListener('click', function () { focusWriter(uid); });
    return el;
  }

  function buildPanel() {
    listEl.innerHTML = '';
    if (writerUids.length === 0) {
      listEl.appendChild(emptyEl);
      emptyEl.hidden = false;
      emptyEl.textContent = 'No active writers yet.';
      countEl.textContent = '0';
      return;
    }
    emptyEl.hidden = true;
    countEl.textContent = String(writerUids.length);
    writerUids.forEach(function (uid) {
      var el = buildListItem(uid);
      state[uid].el = el;
      listEl.appendChild(el);
    });
  }

  function markerStyle(status) {
    var color = status === 'live'    ? '#22c55e'
              : status === 'old'     ? '#64748b'
              : status === 'off-duty'? '#475569'
              : '#334155';
    return { radius: 9, color: color, fillColor: color, fillOpacity: 1, weight: 2 };
  }

  function renderMarker(uid) {
    var st = state[uid];
    var live = st.live;

    if (!live || typeof live.lat !== 'number' || typeof live.lon !== 'number') {
      if (st.marker) { st.marker.remove(); st.marker = null; }
      return;
    }
    var latlng = [live.lat, live.lon];

    if (!st.marker) {
      st.marker = L.circleMarker(latlng, markerStyle(st.status));
      st.marker.addTo(map);
      st.marker.bindTooltip(safeName(uid), {
        permanent: true, direction: 'top', offset: [0, -10], className: 'writer-tooltip'
      });
      st.marker.on('click', function () { focusWriter(uid); });
    } else {
      st.marker.setLatLng(latlng);
      st.marker.setStyle(markerStyle(st.status));
    }
    if (st.marker.getTooltip()) {
      st.marker.setTooltipContent(safeName(uid) + (st.status === 'off-duty' ? ' \u00B7 ended here' : ''));
    }

    if (typeof live.startLat === 'number' && typeof live.startLon === 'number') {
      var sl = [live.startLat, live.startLon];
      if (!st.startMarker) {
        st.startMarker = L.circleMarker(sl, {
          radius: 6, color: '#22c55e', fillColor: '#0f172a', fillOpacity: 1, weight: 3
        }).addTo(map);
        st.startMarker.bindTooltip('Start \u00B7 ' + safeName(uid), { direction: 'bottom' });
      } else {
        st.startMarker.setLatLng(sl);
      }
    } else if (st.startMarker) {
      st.startMarker.remove(); st.startMarker = null;
    }
  }

  function focusWriter(uid) {
    var st = state[uid];
    if (!st || !st.marker) {
      emptyEl.hidden = false;
      emptyEl.textContent = 'No position for ' + safeName(uid) + ' yet.';
      return;
    }
    map.setView(st.marker.getLatLng(), Math.max(map.getZoom(), 15), { animate: true });
    st.marker.openTooltip();
  }

  function maybeFit() {
    if (fitted) return;
    var pts = [];
    writerUids.forEach(function (uid) {
      if (state[uid] && state[uid].marker) pts.push(state[uid].marker.getLatLng());
    });
    if (pts.length === 0) return;
    if (pts.length === 1) map.setView(pts[0], 15);
    else map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 16 });
    fitted = true;
  }

  function liveExtra(live, status) {
    var s = '';
    if (status === 'live' && typeof live.spd === 'number') s += ' \u00B7 ' + (live.spd * 3.6).toFixed(0) + ' km/h';
    if (typeof live.dist === 'number') s += ' \u00B7 ' + (live.dist / 1000).toFixed(2) + ' km';
    return s;
  }

  function updateWriter(uid) {
    var st = state[uid];
    if (!st) return;
    st.status = computeStatus(st.live);
    renderMarker(uid);

    if (!st.el) return;
    var dot = st.el.querySelector('.writer-dot');
    if (dot) dot.className = 'writer-dot writer-dot--' + st.status;

    var meta = st.el.querySelector('.writer-meta');
    if (!meta) return;
    var live = st.live;
    if (st.status === 'live') {
      meta.textContent = 'LIVE \u00B7 ' + timeAgo(live.updatedAt || live.t);
    } else if (st.status === 'old') {
      var t = live.updatedAt || live.t;
      meta.textContent = 'OLD \u00B7 last seen ' + clockTime(t) + ' (' + timeAgo(t) + ')';
    } else if (st.status === 'off-duty') {
      var t2 = live.updatedAt || live.t;
      meta.textContent = 'OFF DUTY \u00B7 last seen ' + clockTime(t2) + ' (' + timeAgo(t2) + ')';
    } else {
      meta.textContent = 'No data yet';
    }
    if (st.status !== 'no-data') meta.textContent += liveExtra(live, st.status);
  }

  function refreshAll() {
    writerUids.forEach(updateWriter);
    maybeFit();
  }

  function subscribeLive(uid) {
    if (liveListeners[uid]) return;
    var ref = db.ref('live/' + uid);
    var cb = function (snap) {
      if (!state[uid]) return;
      state[uid].live = snap.val();
      updateWriter(uid);
      maybeFit();
    };
    ref.on('value', cb, function (err) {
      if (err && err.code === 'PERMISSION_DENIED') {
        console.warn('live/' + uid + ' permission denied');
      }
    });
    liveListeners[uid] = { ref: ref, cb: cb };
  }

  function unsubscribeAll() {
    Object.keys(liveListeners).forEach(function (uid) {
      liveListeners[uid].ref.off('value', liveListeners[uid].cb);
    });
    liveListeners = {};
  }

  function updateOfflineBanner() { offlineBanner.hidden = firebaseConnected; }
  db.ref('.info/connected').on('value', function (snap) {
    firebaseConnected = snap.val() === true;
    updateOfflineBanner();
  });

  function loadUsers() {
    return db.ref('users').once('value').then(function (snap) {
      var all = snap.val() || {};
      writerUids = Object.keys(all)
        .filter(function (uid) {
          var u = all[uid];
          return u && u.role === 'writer' && u.active === true;
        })
        .sort(function (a, b) {
          var na = (all[a] && all[a].name) || '';
          var nb = (all[b] && all[b].name) || '';
          return na.localeCompare(nb);
        });

      writerUids.forEach(function (uid) {
        state[uid] = {
          user: { name: (all[uid] && all[uid].name) || uid.substring(0, 6) },
          live: null, status: 'no-data', marker: null, el: null
        };
      });

      buildPanel();
      refreshAll();
      writerUids.forEach(subscribeLive);
    });
  }

  auth.onAuthStateChanged(function (user) {
    if (!user) { window.location.replace('index.html'); return; }
    if (authBooted) return;
    authBooted = true;

    db.ref('users/' + user.uid).once('value').then(function (snap) {
      var p = snap.val();
      if (!p || p.active !== true || (p.role !== 'admin' && p.role !== 'moderator')) {
        if (p && p.role === 'writer' && p.active === true) { window.location.replace('writer.html'); return; }
        return auth.signOut().then(function () { window.location.replace('index.html'); });
      }
      return loadUsers().catch(function (err) {
        emptyEl.hidden = false;
        if (err && err.code === 'PERMISSION_DENIED') {
          emptyEl.textContent = 'Permission denied reading users. Check the database rules.';
        } else {
          emptyEl.textContent = 'Could not load users: ' + (err && (err.message || err.code) || 'unknown');
        }
      });
    }).catch(function () { window.location.replace('index.html'); });
  });

  logoutBtn.addEventListener('click', function () {
    logoutBtn.disabled = true;
    unsubscribeAll();
    auth.signOut().then(function () { window.location.replace('index.html'); });
  });

  setInterval(function () { writerUids.forEach(updateWriter); }, 30000);

  window.addEventListener('resize', function () { map.invalidateSize(); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      setTimeout(function () { map.invalidateSize(); }, 50);
    }
  });
})();
