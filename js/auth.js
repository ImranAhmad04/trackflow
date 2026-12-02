/* ============================================================
   TrackFlow — Phase 1: authentication + role redirect
   ============================================================ */
(function () {
  'use strict';

  var form     = document.getElementById('login-form');
  var emailEl  = document.getElementById('email');
  var passEl   = document.getElementById('password');
  var btn      = document.getElementById('login-btn');
  var msgEl    = document.getElementById('message');
  var togglePw = document.getElementById('toggle-pw');

  var ROLE_HOME = { admin: 'admin.html', moderator: 'writer.html', writer: 'writer.html' };

  var routing = false;
  var routedFor = null;

  function setMessage(text, type) {
    msgEl.textContent = text || '';
    msgEl.className = 'message' + (type ? ' message--' + type : '');
  }
  function setBusy(state, label) {
    btn.disabled = state;
    btn.textContent = label || (state ? 'Please wait…' : 'Sign in');
  }

  function withTimeout(promise, ms) {
    var timedOut = false;
    var inner = promise.then(
      function (v) { if (timedOut) return; return v; },
      function (e) { if (timedOut) return; throw e; }
    );
    return Promise.race([
      inner,
      new Promise(function (_, reject) {
        setTimeout(function () {
          timedOut = true;
          var e = new Error('timeout');
          e.code = 'app/timeout';
          reject(e);
        }, ms);
      })
    ]);
  }

  function friendlyError(err) {
    var code = (err && err.code) || '';
    switch (code) {
      case 'auth/invalid-email': return 'That email address does not look valid.';
      case 'auth/missing-password': return 'Please enter your password.';
      case 'auth/user-not-found':
      case 'auth/wrong-password':
      case 'auth/invalid-credential':
      case 'auth/invalid-login-credentials': return 'Wrong email or password.';
      case 'auth/user-disabled': return 'This account has been disabled. Contact the admin.';
      case 'auth/too-many-requests': return 'Too many failed attempts. Wait a few minutes.';
      case 'auth/network-request-failed': return 'No internet connection. Check your connection and try again.';
      case 'auth/operation-not-allowed': return 'Email/password sign-in is not enabled on this project.';
      case 'auth/unauthorized-domain': return 'This web address is not authorised in Firebase. Ask the admin to add it.';
      case 'app/timeout': return 'The server did not answer. Check your internet connection and try again.';
      default: return 'Sign-in failed' + (code ? ' (' + code + ')' : '') + '. Please try again.';
    }
  }

  function safeSignOut() { return auth.signOut().catch(function () {}); }

  var cfg = window.firebaseConfig;
  if (!cfg || !cfg.apiKey || String(cfg.apiKey).indexOf('PASTE') === 0) {
    setMessage('Firebase is not configured yet. Open js/config.js and paste your project keys.', 'error');
    setBusy(true, 'Not configured');
    return;
  }

  firebase.initializeApp(cfg);
  var auth = firebase.auth();
  var db   = firebase.database();

  function routeByRole(user) {
    if (routing || routedFor === user.uid) return;
    routing = true;
    routedFor = user.uid;

    setBusy(true, 'Checking access…');
    setMessage('Checking your access…', 'info');

    withTimeout(db.ref('users/' + user.uid).once('value'), 15000)
      .then(function (snap) {
        var profile = snap.val();
        if (!profile) {
          return safeSignOut().then(function () {
            routing = false; routedFor = null;
            setBusy(false);
            setMessage('No profile found for this account. Ask the admin to create one.', 'error');
          });
        }
        if (profile.active !== true) {
          return safeSignOut().then(function () {
            routing = false; routedFor = null;
            setBusy(false);
            setMessage('Your account is inactive. Contact the admin.', 'error');
          });
        }
        var home = ROLE_HOME[profile.role];
        if (!home) {
          return safeSignOut().then(function () {
            routing = false; routedFor = null;
            setBusy(false);
            setMessage('Your account has no valid role. Contact the admin.', 'error');
          });
        }
        setMessage('Welcome, ' + (profile.name || user.email) + '. Opening…', 'ok');
        window.location.replace(home);
      })
      .catch(function (err) {
        routing = false; routedFor = null;
        setBusy(false);
        if (err && err.code === 'PERMISSION_DENIED') {
          setMessage('Permission denied reading your profile. The database rules or your user record are wrong.', 'error');
        } else {
          setMessage(friendlyError(err), 'error');
        }
      });
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (btn.disabled) return;
    var email = emailEl.value.trim();
    var password = passEl.value;
    if (!email || !password) {
      setMessage('Please enter both your email and your password.', 'error');
      return;
    }
    setMessage('');
    setBusy(true, 'Signing in…');
    auth.signInWithEmailAndPassword(email, password)
      .then(function (cred) { routeByRole(cred.user); })
      .catch(function (err) { setBusy(false); setMessage(friendlyError(err), 'error'); });
  });

  auth.onAuthStateChanged(function (user) {
    if (user) routeByRole(user);
  });

  togglePw.addEventListener('click', function () {
    var showing = passEl.type === 'text';
    passEl.type = showing ? 'password' : 'text';
    togglePw.textContent = showing ? 'Show' : 'Hide';
    togglePw.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  });
})();
