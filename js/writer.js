/* ============================================================
   TrackFlow — Phase 2: writer duty
   Offline-first: every point saved to localStorage before
   Firebase. Session state survives reload.
   ============================================================ */
(function () {
  'use strict';

  var loadingEl   = document.getElementById('loading');
  var contentEl   = document.getElementById('duty-content');
  var timerEl     = document.getElementById('timer');
  var dutyBtn     = document.getElementById('duty-btn');
  var gpsEl       = document.getElementById('gps-status');
  var netEl       = document.getElementById('net-status');
  var pendingEl   = document.getElementById('pending-count');
  var distanceEl  = document.getElementById('distance');
  var logoutBtn   = document.getElementById('logout');
  var curSpeedEl  = document.getElementById('cur-speed');
  var avgSpeedEl  = document.getElementById('avg-speed');
  var maxSpeedEl  = document.getElementById('max-speed');

  var cfg = window.firebaseConfig;
  if (!cfg || !cfg.apiKey || String(cfg.apiKey).indexOf('PASTE') === 0) {
    loadingEl.textContent = 'Firebase is not configured. Edit js/config.js and reload.';
    return;
  }
  firebase.initializeApp(cfg);
  var auth = firebase.auth();
  var db   = firebase.database();

  var uid = null;
  var session = null;
  var pendingPoints = [];
  var watchId = null;
  var timerInterval = null;
  var wakeLock = null;
  var isOnDuty = false;
  var firebaseConnected = false;
  var uploading = false;
  var lastSavedAt = 0;

  function kSession() { return 'tf_session_' + uid; }
  function kPending() { return 'tf_pending_' + uid; }

  function saveSession() {
    if (session) localStorage.setItem(kSession(), JSON.stringify(session));
    else localStorage.removeItem(kSession());
  }
  function loadSession() {
    try { var r = localStorage.getItem(kSession()); return r ? JSON.parse(r) : null; }
    catch (e) { return null; }
  }
  function savePending() {
    try { localStorage.setItem(kPending(), JSON.stringify(pendingPoints)); }
    catch (e) { console.warn('pending write failed', e); }
  }
  function loadPending() {
    try {
      var r = localStorage.getItem(kPending());
      var a = r ? JSON.parse(r) : [];
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }

  function pad(n) { return String(n).padStart(2, '0'); }
  function formatDuration(ms) {
    var t = Math.max(0, Math.floor(ms / 1000));
    return pad(Math.floor(t / 3600)) + ':' + pad(Math.floor((t % 3600) / 60)) + ':' + pad(t % 60);
  }
  function formatDistance(m) {
    return ((m || 0) / 1000).toFixed(2) + ' km';
  }
  function fmtKmh(mps) { return ((mps || 0) * 3.6).toFixed(1) + ' km/h'; }
  function updateSpeedUI() {
    if (!session) {
      curSpeedEl.textContent = fmtKmh(0); avgSpeedEl.textContent = fmtKmh(0); maxSpeedEl.textContent = fmtKmh(0);
      return;
    }
    var end = session.endTime || Date.now();
    var secs = (end - session.startTime) / 1000;
    var avg = secs > 0 ? (session.totalDistance || 0) / secs : 0;
    curSpeedEl.textContent = fmtKmh(isOnDuty ? (session.curSpeed || 0) : 0);
    avgSpeedEl.textContent = fmtKmh(avg);
    maxSpeedEl.textContent = fmtKmh(session.maxSpeed || 0);
  }
  function haversine(lat1, lon1, lat2, lon2) {
    var R = 6371000, r = Math.PI / 180;
    var dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * r) * Math.cos(lat2 * r) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  function makeId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function setBadge(el, text, cls) {
    el.textContent = text;
    el.className = 'status-badge ' + cls;
  }
  function updateTimerUI() {
    if (session && session.startTime) {
      var end = session.endTime || Date.now();
      timerEl.textContent = formatDuration(end - session.startTime);
    } else {
      timerEl.textContent = '00:00:00';
    }
    updateSpeedUI();
  }
  function updateDistanceUI() {
    distanceEl.textContent = formatDistance(session ? (session.totalDistance || 0) : 0);
  }
  function updatePendingUI() {
    var n = pendingPoints.length;
    setBadge(pendingEl, String(n), n > 0 ? 'status--warn' : 'status--on');
  }
  function updateNetUI() {
    setBadge(netEl, firebaseConnected ? 'online' : 'offline',
             firebaseConnected ? 'status--on' : 'status--off');
  }
  function updateDutyUI() {
    if (isOnDuty) {
      dutyBtn.textContent = 'END DUTY';
      dutyBtn.className = 'duty-btn duty-btn--stop';
    } else {
      dutyBtn.textContent = 'START DUTY';
      dutyBtn.className = 'duty-btn duty-btn--start';
    }
  }
  function updateGpsUI(state, text) {
    var cls = { on: 'status--on', weak: 'status--warn', off: 'status--off', err: 'status--err' }[state] || 'status--off';
    setBadge(gpsEl, text, cls);
  }

  function startGPS() {
    if (!navigator.geolocation) { updateGpsUI('err', 'unsupported'); return; }
    if (watchId !== null) return;
    updateGpsUI('weak', 'starting…');
    watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, {
      enableHighAccuracy: true,
      maximumAge: 5000,
      timeout: 20000
    });
  }
  function stopGPS() {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    updateGpsUI('off', 'off');
  }
  function onPositionError(err) {
    if (err.code === 1) updateGpsUI('err', 'denied');
    else if (err.code === 2) updateGpsUI('err', 'unavailable');
    else updateGpsUI('weak', 'weak');
  }
  function onPosition(pos) {
    if (!isOnDuty || !session) return;
    var now = Date.now();
    var c = pos.coords;

    if (!isFinite(c.accuracy) || c.accuracy > 50) {
      updateGpsUI('weak', 'weak (' + Math.round(c.accuracy || 0) + 'm)');
      return;
    }
    if (now - lastSavedAt < 8000) return;
    lastSavedAt = now;

    var point = {
      id: makeId(),
      sessionId: session.id,
      t: now,
      lat: c.latitude,
      lon: c.longitude,
      acc: c.accuracy,
      spd: (typeof c.speed === 'number' && isFinite(c.speed)) ? c.speed : 0
    };

    var curSpd = point.spd;
    var okJump = true;
    if (session.lastLat != null && session.lastT != null) {
      var d = haversine(session.lastLat, session.lastLon, point.lat, point.lon);
      var dt = (point.t - session.lastT) / 1000;
      var kmh = dt > 0 ? (d / 1000) / (dt / 3600) : 0;
      if (kmh < 120) {
        session.totalDistance = (session.totalDistance || 0) + d;
        if (!(typeof c.speed === 'number' && isFinite(c.speed))) curSpd = dt > 0 ? d / dt : 0;
      } else {
        okJump = false;
      }
    }
    if (session.startLat == null) { session.startLat = point.lat; session.startLon = point.lon; }
    if (curSpd < 0.5) curSpd = 0;
    session.curSpeed = curSpd;
    if (okJump && curSpd < 55 && curSpd > (session.maxSpeed || 0)) session.maxSpeed = curSpd;
    point.spd = curSpd;
    session.lastLat = point.lat;
    session.lastLon = point.lon;
    session.lastT   = point.t;

    pendingPoints.push(point);
    savePending();
    saveSession();

    updateGpsUI('on', 'on');
    updatePendingUI();
    updateDistanceUI();
    scheduleUpload();
  }

  function sessionSig() {
    if (!session) return '';
    return [session.startTime, session.endTime || 0, Math.round(session.totalDistance || 0),
            Math.round((session.maxSpeed || 0) * 10), session.startLat == null ? 0 : 1].join('|');
  }
  function sessionNeedsSync() {
    return !!session && session.syncSig !== sessionSig();
  }

  var scheduled = false;
  function scheduleUpload() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(function () { scheduled = false; uploadPending(); }, 1000);
  }

  async function uploadPending() {
    if (uploading) return;
    if (!firebaseConnected) return;
    if (!uid) return;
    if (pendingPoints.length === 0 && !sessionNeedsSync()) return;

    uploading = true;
    try {
      var batch = pendingPoints.slice(0, 20);
      var updates = {};
      var sig = sessionSig();

      if (session) {
        var base = 'sessions/' + uid + '/' + session.id + '/';
        updates[base + 'startTime'] = session.startTime;
        updates[base + 'totalDistance'] = session.totalDistance || 0;
        if (session.endTime) updates[base + 'endTime'] = session.endTime;
        updates[base + 'maxSpeed'] = session.maxSpeed || 0;
        if (session.startLat != null) {
          updates[base + 'startLat'] = session.startLat;
          updates[base + 'startLon'] = session.startLon;
        }
        if (session.endTime && session.lastLat != null) {
          updates[base + 'endLat'] = session.lastLat;
          updates[base + 'endLon'] = session.lastLon;
        }
      }

      for (var i = 0; i < batch.length; i++) {
        var p = batch[i];
        updates['locations/' + uid + '/' + p.sessionId + '/' + p.id] = {
          t: p.t, lat: p.lat, lon: p.lon, acc: p.acc, spd: p.spd || 0
        };
      }

      if (batch.length > 0) {
        var latest = batch[batch.length - 1];
        updates['live/' + uid] = {
          lat: latest.lat,
          lon: latest.lon,
          t: latest.t,
          acc: latest.acc,
          sessionId: latest.sessionId,
          active: isOnDuty,
          spd: isOnDuty ? (latest.spd || 0) : 0,
          dist: session ? (session.totalDistance || 0) : 0,
          startLat: (session && session.startLat != null) ? session.startLat : null,
          startLon: (session && session.startLon != null) ? session.startLon : null,
          updatedAt: Date.now()
        };
      } else {
        updates['live/' + uid + '/active'] = isOnDuty;
        updates['live/' + uid + '/spd'] = 0;
        updates['live/' + uid + '/dist'] = session ? (session.totalDistance || 0) : 0;
        updates['live/' + uid + '/updatedAt'] = Date.now();
      }

      await db.ref().update(updates);

      if (session) { session.syncSig = sig; saveSession(); }

      var done = {};
      for (var j = 0; j < batch.length; j++) done[batch[j].id] = true;
      pendingPoints = pendingPoints.filter(function (x) { return !done[x.id]; });
      savePending();
      updatePendingUI();

      if (pendingPoints.length > 0) scheduleUpload();
    } catch (err) {
      console.warn('upload failed', err);
    } finally {
      uploading = false;
    }
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', function () { wakeLock = null; });
    } catch (e) { console.warn('wake lock failed', e); }
  }
  function releaseWakeLock() {
    if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && isOnDuty) requestWakeLock();
  });

  function startDuty() {
    if (isOnDuty) return;
    var now = Date.now();
    session = {
      id: 'sess_' + now.toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      startTime: now,
      endTime: null,
      totalDistance: 0,
      lastLat: null, lastLon: null, lastT: null
    };
    pendingPoints = [];
    lastSavedAt = 0;
    isOnDuty = true;
    saveSession();
    savePending();

    updateDutyUI();
    updateTimerUI();
    updateDistanceUI();
    updatePendingUI();
    updateGpsUI('weak', 'starting…');

    if (timerInterval) clearInterval(timerInterval);
    timerInterval = setInterval(updateTimerUI, 1000);

    startGPS();
    requestWakeLock();
    scheduleUpload();
  }

  function endDuty() {
    if (!isOnDuty) return;
    isOnDuty = false;
    session.endTime = Date.now();
    saveSession();

    stopGPS();
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
    releaseWakeLock();

    updateDutyUI();
    updateTimerUI();

    scheduleUpload();
  }

  function finishAndClear() {
    if (pendingPoints.length > 0) return;
    if (sessionNeedsSync()) return;
    pendingPoints = [];
    savePending();
    session = null;
    saveSession();
    updateTimerUI();
    updateDistanceUI();
    updatePendingUI();
  }

  dutyBtn.addEventListener('click', function () {
    if (isOnDuty) {
      if (confirm('End this duty session?')) endDuty();
      return;
    }
    if (session && session.endTime && pendingPoints.length > 0) {
      if (!confirm('Previous session still has pending uploads. Start a new duty anyway?')) return;
    }
    startDuty();
  });

  logoutBtn.addEventListener('click', function () {
    if (isOnDuty && !confirm('You are on duty. Signing out stops tracking. Continue?')) return;
    if (isOnDuty) endDuty();
    auth.signOut().then(function () { window.location.replace('index.html'); });
  });

  db.ref('.info/connected').on('value', function (snap) {
    firebaseConnected = snap.val() === true;
    updateNetUI();
    if (firebaseConnected) scheduleUpload();
  });
  window.addEventListener('online', function () { firebaseConnected = true; updateNetUI(); scheduleUpload(); });
  window.addEventListener('offline', function () { firebaseConnected = false; updateNetUI(); });

  setInterval(function () {
    if (firebaseConnected && (pendingPoints.length > 0 || sessionNeedsSync())) uploadPending();
    if (session && session.endTime && pendingPoints.length === 0 && !uploading) finishAndClear();
  }, 15000);

  auth.onAuthStateChanged(async function (user) {
    if (!user) { window.location.replace('index.html'); return; }
    uid = user.uid;

    try {
      var snap = await db.ref('users/' + uid + '/active').once('value');
      if (snap.val() !== true) {
        await auth.signOut();
        window.location.replace('index.html');
        return;
      }
    } catch (e) {
      console.warn('active check failed, continuing', e);
    }

    session = loadSession();
    pendingPoints = loadPending();

    loadingEl.hidden = true;
    contentEl.hidden = false;

    updateNetUI();
    updatePendingUI();

    if (session && !session.endTime) {
      isOnDuty = true;
      lastSavedAt = 0;
      updateDutyUI();
      updateTimerUI();
      updateDistanceUI();
      timerInterval = setInterval(updateTimerUI, 1000);
      startGPS();
      requestWakeLock();
      scheduleUpload();
    } else if (session && session.endTime) {
      updateDutyUI();
      updateTimerUI();
      updateDistanceUI();
      scheduleUpload();
    } else {
      updateDutyUI();
      updateTimerUI();
      updateDistanceUI();
    }
  });
})();
