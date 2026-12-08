(function () {
  'use strict';

  var BUNDLE_SRC = '/assets/ace-auth.js';
  var FALLBACK_URL = 'https://admin.atlantacreativeexchange.com/?local=1';
  var MESSAGES = {
    bad_credentials: "That email and password don't match.",
    throttled: 'Too many tries. Please wait a few minutes.',
    network: "Couldn't reach the sign-in service. Check your connection.",
    other: 'Something went wrong. Please try again.'
  };
  var EYE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  var EYE_OFF = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.9 10.9 0 0 1 12 19C5 19 1 12 1 12a18.5 18.5 0 0 1 5.06-5.94M9.9 4.24A10.9 10.9 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/></svg>';

  var root = null;
  var el = {};
  var opener = null;
  var nextParam = null;
  var bundlePromise = null;
  var busy = false;
  var step = 'signin';

  function nextFocusIndex(current, count, shift) {
    if (count <= 0) return 0;
    return shift ? (current - 1 + count) % count : (current + 1) % count;
  }

  function pwField(id, label, autocomplete) {
    return '<div class="si-group"><label for="' + id + '">' + label + '</label>' +
      '<div class="si-pw"><input type="password" id="' + id + '" autocomplete="' + autocomplete + '" required>' +
      '<button type="button" class="si-eye" aria-label="Show password" aria-pressed="false">' + EYE + '</button></div></div>';
  }

  function build() {
    if (root) return;
    root = document.createElement('div');
    root.className = 'si-root';
    root.hidden = true;
    root.innerHTML =
      '<div class="si-overlay" data-si-backdrop></div>' +
      '<div class="si-dialog" role="dialog" aria-modal="true" aria-labelledby="siTitle">' +
      '<button type="button" class="si-close" aria-label="Close sign in">&times;</button>' +
      '<div class="si-inner">' +
      '<div class="si-loading" id="siLoading" role="status"><span class="si-spinner" aria-hidden="true"></span><span class="si-sr">Loading sign in</span></div>' +
      '<div class="si-cookies" id="siCookies" hidden><h2 id="siTitleCookies">Sign in</h2>' +
      '<p class="si-error" role="alert">Your browser blocked sign-in cookies.</p>' +
      '<p><a class="si-link" href="' + FALLBACK_URL + '">Use the portal\'s own sign-in page</a></p></div>' +
      '<form class="si-step" id="siSignin" novalidate hidden>' +
      '<h2 id="siTitle">Sign in</h2><p class="si-sub">Team members and clients, sign in to open your portal.</p>' +
      '<div class="si-group"><label for="siEmail">Email</label><input type="email" id="siEmail" autocomplete="username" inputmode="email" required></div>' +
      pwField('siPassword', 'Password', 'current-password') +
      '<p class="si-forgot si-forgot-top" id="siForgotWrap"><a href="#" class="si-link" id="siForgot">Forgot password?</a></p>' +
      '<p class="si-notice" id="siNotice" role="status" hidden></p>' +
      '<p class="si-error" id="siError" role="alert" hidden></p>' +
      '<button type="submit" class="si-btn" id="siSubmit">Sign in</button>' +
      '</form>' +
      '<form class="si-step" id="siNew" novalidate hidden>' +
      '<h2 id="siNewTitle">Choose a new password</h2>' +
      '<p class="si-sub">Use at least 8 characters, with upper-case, lower-case, a number and a symbol.</p>' +
      pwField('siNewPassword', 'New password', 'new-password') +
      '<p class="si-error" id="siNewError" role="alert" hidden></p>' +
      '<button type="submit" class="si-btn" id="siNewSubmit">Set password</button>' +
      '</form>' +
      '<div class="si-step" id="siReset" hidden>' +
      '<form id="siForgotForm" novalidate hidden>' +
      '<h2 id="siForgotTitle">Reset your password</h2><p class="si-sub">Enter your email and we\'ll send you a link to choose a new password.</p>' +
      '<div class="si-group"><label for="siForgotEmail">Email</label><input type="email" id="siForgotEmail" autocomplete="username" inputmode="email" required></div>' +
      '<p class="si-error" id="siForgotError" role="alert" hidden></p>' +
      '<p class="si-notice" id="siForgotDone" role="status" hidden></p>' +
      '<button type="submit" class="si-btn" id="siForgotSubmit">Send reset link</button>' +
      '<p class="si-forgot"><a href="#" class="si-link" id="siBack">Back to sign in</a></p>' +
      '</form>' +
      '<form id="siResetForm" novalidate hidden>' +
      '<h2 id="siResetTitle">Choose a new password</h2>' +
      pwField('siResetPw', 'New password', 'new-password') +
      pwField('siResetPw2', 'Confirm password', 'new-password') +
      '<ul class="si-rules" id="siRules" aria-label="Password rules">' +
      '<li data-rule="len">At least 8 characters</li><li data-rule="upper">An upper-case letter</li><li data-rule="lower">A lower-case letter</li><li data-rule="num">A number</li><li data-rule="sym">A symbol</li></ul>' +
      '<p class="si-sub si-hint">At least 8 characters, with an upper-case letter, a lower-case letter, a number and a symbol.</p>' +
      '<p class="si-error" id="siResetError" role="alert" hidden></p>' +
      '<button type="button" class="si-btn" id="siNewLink" hidden>Send a new link</button>' +
      '<button type="submit" class="si-btn" id="siResetSubmit">Set password</button>' +
      '</form>' +
      '</div>' +
      '</div></div>';
    document.body.appendChild(root);

    el.dialog = root.querySelector('.si-dialog');
    el.loading = root.querySelector('#siLoading');
    el.cookies = root.querySelector('#siCookies');
    el.signin = root.querySelector('#siSignin');
    el.newpw = root.querySelector('#siNew');
    el.email = root.querySelector('#siEmail');
    el.password = root.querySelector('#siPassword');
    el.newPassword = root.querySelector('#siNewPassword');
    el.error = root.querySelector('#siError');
    el.newError = root.querySelector('#siNewError');
    el.submit = root.querySelector('#siSubmit');
    el.newSubmit = root.querySelector('#siNewSubmit');
    el.notice = root.querySelector('#siNotice');
    el.reset = root.querySelector('#siReset');
    el.forgotForm = root.querySelector('#siForgotForm');
    el.forgotEmail = root.querySelector('#siForgotEmail');
    el.forgotError = root.querySelector('#siForgotError');
    el.forgotDone = root.querySelector('#siForgotDone');
    el.forgotSubmit = root.querySelector('#siForgotSubmit');
    el.resetForm = root.querySelector('#siResetForm');
    el.resetPw = root.querySelector('#siResetPw');
    el.resetPw2 = root.querySelector('#siResetPw2');
    el.resetError = root.querySelector('#siResetError');
    el.resetSubmit = root.querySelector('#siResetSubmit');
    el.newLink = root.querySelector('#siNewLink');
    el.rules = root.querySelector('#siRules');

    root.querySelector('#siForgot').addEventListener('click', function (ev) {
      ev.preventDefault();
      showForgot();
    });
    root.querySelector('#siBack').addEventListener('click', function (ev) {
      ev.preventDefault();
      showSignin();
    });
    el.forgotForm.addEventListener('submit', onForgot);
    el.resetForm.addEventListener('submit', onReset);
    el.resetPw.addEventListener('input', updateRules);
    el.newLink.addEventListener('click', function () { showForgot(); });

    root.querySelector('.si-close').addEventListener('click', close);
    root.querySelector('[data-si-backdrop]').addEventListener('click', close);
    root.querySelectorAll('.si-eye').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var input = btn.parentNode.querySelector('input');
        setVisible(input, btn, input.type === 'password');
      });
    });
    el.signin.addEventListener('submit', onSignin);
    el.newpw.addEventListener('submit', onNewPassword);
    root.addEventListener('keydown', onKeydown);
  }

  function setVisible(input, btn, visible) {
    input.type = visible ? 'text' : 'password';
    btn.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
    btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
    btn.innerHTML = visible ? EYE_OFF : EYE;
  }

  function hidePasswords() {
    root.querySelectorAll('.si-eye').forEach(function (btn) {
      setVisible(btn.parentNode.querySelector('input'), btn, false);
    });
  }

  function loadBundle() {
    if (window.AceAuth) return Promise.resolve();
    if (bundlePromise) return bundlePromise;
    bundlePromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = BUNDLE_SRC;
      s.onload = function () { window.AceAuth ? resolve() : reject(new Error('missing')); };
      s.onerror = function () { reject(new Error('load')); };
      document.head.appendChild(s);
    });
    bundlePromise.catch(function () { bundlePromise = null; });
    return bundlePromise;
  }

  function show(which) {
    step = which;
    el.loading.hidden = which !== 'loading';
    el.cookies.hidden = which !== 'cookies';
    el.signin.hidden = which !== 'signin';
    el.newpw.hidden = which !== 'new';
    el.reset.hidden = which !== 'forgot' && which !== 'reset';
    el.forgotForm.hidden = which !== 'forgot';
    el.resetForm.hidden = which !== 'reset';
  }

  var API = 'https://zuq0ae5dqf.execute-api.us-east-1.amazonaws.com';
  var resetToken = null;
  var RESET_MESSAGES = {
    sent: "If an account exists for that email, we've sent a reset link. It expires in 60 minutes.",
    rate_limited: 'Too many reset requests. Try again in an hour.',
    dead: 'This reset link has expired or was already used.',
    weak_password: 'That password doesn\'t meet the rules. Use at least 8 characters, with an upper-case letter, a lower-case letter, a number and a symbol.',
    too_many_attempts: 'Too many tries on this link. Request a new one.',
    mismatch: "The two passwords don't match."
  };

  function postJson(path, body) {
    return fetch(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { status: res.status, data: data || {} };
      });
    });
  }

  function showSignin(notice) {
    show('signin');
    el.error.hidden = true;
    el.notice.hidden = !notice;
    el.notice.textContent = notice || '';
    (notice ? el.password : el.email).focus();
  }

  function showForgot() {
    show('forgot');
    el.forgotError.hidden = true;
    el.forgotDone.hidden = true;
    if (!el.forgotEmail.value) el.forgotEmail.value = el.email.value.trim();
    el.forgotEmail.focus();
  }

  function onForgot(e) {
    e.preventDefault();
    if (busy) return;
    el.forgotError.hidden = true;
    el.forgotDone.hidden = true;
    var email = el.forgotEmail.value.trim();
    if (!email || email.indexOf('@') < 1) {
      el.forgotError.textContent = 'Enter the email address for your account.';
      el.forgotError.hidden = false;
      el.forgotEmail.focus();
      return;
    }
    setBusy(el.forgotSubmit, true, 'Send reset link', 'Sending…');
    postJson('/auth/forgot', { email: email }).then(function (r) {
      setBusy(el.forgotSubmit, false, 'Send reset link', '');
      if (r.status === 200) {
        el.forgotDone.textContent = RESET_MESSAGES.sent;
        el.forgotDone.hidden = false;
      } else if (r.status === 429) {
        el.forgotError.textContent = RESET_MESSAGES.rate_limited;
        el.forgotError.hidden = false;
      } else {
        el.forgotError.textContent = r.status === 400 ? 'Enter the email address for your account.' : MESSAGES.other;
        el.forgotError.hidden = false;
      }
    }).catch(function () {
      setBusy(el.forgotSubmit, false, 'Send reset link', '');
      el.forgotError.textContent = MESSAGES.network;
      el.forgotError.hidden = false;
    });
  }

  function ruleState(pw) {
    return {
      len: pw.length >= 8,
      upper: /[A-Z]/.test(pw),
      lower: /[a-z]/.test(pw),
      num: /[0-9]/.test(pw),
      sym: /[^A-Za-z0-9]/.test(pw)
    };
  }

  function updateRules() {
    var st = ruleState(el.resetPw.value);
    el.rules.querySelectorAll('li').forEach(function (li) {
      var ok = st[li.getAttribute('data-rule')];
      li.classList.toggle('ok', ok);
      li.setAttribute('data-state', ok ? 'met' : 'unmet');
    });
  }

  function showResetStep() {
    show('reset');
    el.resetError.hidden = true;
    el.newLink.hidden = true;
    el.resetSubmit.hidden = false;
    el.resetPw.value = '';
    el.resetPw2.value = '';
    updateRules();
    el.resetPw.focus();
  }

  function resetFail(msg, dead) {
    el.resetError.textContent = msg;
    el.resetError.hidden = false;
    el.newLink.hidden = !dead;
    if (dead) {
      el.resetSubmit.hidden = true;
      el.newLink.focus();
    } else {
      el.resetPw.focus();
    }
  }

  function onReset(e) {
    e.preventDefault();
    if (busy) return;
    el.resetError.hidden = true;
    var pw = el.resetPw.value;
    var st = ruleState(pw);
    if (!(st.len && st.upper && st.lower && st.num && st.sym)) { resetFail(RESET_MESSAGES.weak_password, false); return; }
    if (pw !== el.resetPw2.value) { resetFail(RESET_MESSAGES.mismatch, false); el.resetPw2.focus(); return; }
    setBusy(el.resetSubmit, true, 'Set password', 'Saving…');
    postJson('/auth/reset', { token: resetToken, password: pw }).then(function (r) {
      setBusy(el.resetSubmit, false, 'Set password', '');
      var code = r.data && r.data.error;
      if (r.status === 200) {
        resetToken = null;
        el.resetPw.value = '';
        el.resetPw2.value = '';
        hidePasswords();
        showSignin('Your password is updated. Sign in with your new password.');
      } else if (r.status === 429) {
        resetFail(RESET_MESSAGES.too_many_attempts, true);
      } else if (code === 'weak_password') {
        resetFail(RESET_MESSAGES.weak_password, false);
      } else if (code === 'invalid' || code === 'expired' || code === 'used') {
        resetFail(RESET_MESSAGES.dead, true);
      } else {
        resetFail(MESSAGES.other, false);
      }
    }).catch(function () {
      setBusy(el.resetSubmit, false, 'Set password', '');
      resetFail(MESSAGES.network, false);
    });
  }

  function openReset(token) {
    build();
    resetToken = token;
    opener = null;
    root.hidden = false;
    document.documentElement.classList.add('si-lock');
    requestAnimationFrame(function () { root.classList.add('si-open'); });
    el.dialog.setAttribute('tabindex', '-1');
    showResetStep();
  }

  function focusables() {
    var list = el.dialog.querySelectorAll('button, a[href], input, select, textarea, [tabindex]');
    return Array.prototype.filter.call(list, function (n) {
      return !n.disabled && n.tabIndex >= 0 && !n.closest('[hidden]') && n.getClientRects().length > 0;
    });
  }

  function onKeydown(e) {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key !== 'Tab') return;
    var list = focusables();
    if (!list.length) { e.preventDefault(); el.dialog.focus(); return; }
    var idx = list.indexOf(document.activeElement);
    if (idx === -1) { e.preventDefault(); list[e.shiftKey ? list.length - 1 : 0].focus(); return; }
    var next = nextFocusIndex(idx, list.length, e.shiftKey);
    var wraps = e.shiftKey ? idx === 0 : idx === list.length - 1;
    if (wraps) { e.preventDefault(); list[next].focus(); }
  }

  function showError(node, code) {
    node.textContent = MESSAGES[code] || MESSAGES.other;
    node.hidden = false;
  }

  function setBusy(btn, working, idle, label) {
    busy = working;
    btn.disabled = working;
    btn.textContent = working ? label : idle;
    btn.setAttribute('aria-busy', working ? 'true' : 'false');
  }

  function isAceHost() {
    return /(^|\.)atlantacreativeexchange\.com$/.test(location.hostname);
  }

  function open(from) {
    build();
    opener = from || document.activeElement;
    root.hidden = false;
    document.documentElement.classList.add('si-lock');
    requestAnimationFrame(function () { root.classList.add('si-open'); });
    el.error.hidden = true;
    el.newError.hidden = true;
    el.notice.hidden = true;
    show('loading');
    el.dialog.setAttribute('tabindex', '-1');
    el.dialog.focus();
    loadBundle().then(function () {
      if (root.hidden) return;
      if (isAceHost() && !window.AceAuth.cookiesWork()) {
        show('cookies');
        var a = el.cookies.querySelector('a');
        a.focus();
        return;
      }
      show('signin');
      el.email.focus();
    }).catch(function () {
      if (root.hidden) return;
      show('signin');
      showError(el.error, 'network');
      el.email.focus();
    });
  }

  function close() {
    if (!root || root.hidden) return;
    root.classList.remove('si-open');
    root.hidden = true;
    document.documentElement.classList.remove('si-lock');
    hidePasswords();
    el.password.value = '';
    el.newPassword.value = '';
    el.resetPw.value = '';
    el.resetPw2.value = '';
    resetToken = null;
    setBusy(el.submit, false, 'Sign in', '');
    setBusy(el.newSubmit, false, 'Set password', '');
    setBusy(el.forgotSubmit, false, 'Send reset link', '');
    setBusy(el.resetSubmit, false, 'Set password', '');
    restoreFocus(opener);
    opener = null;
  }

  function toggleButton() {
    return document.getElementById('navToggle') || document.querySelector('.nav-toggle');
  }

  /* The opener may sit in a mobile menu that is closing. Its visibility only
     flips after the menu's CSS transition, so a visibility check right after
     close is racy. Decide from the menu's open state instead. */
  function openerUsable(node) {
    if (!node || typeof node.focus !== 'function' || !document.contains(node)) return false;
    var menu = node.closest('#navMenu');
    if (menu) {
      var nav = menu.closest('.nav');
      var toggle = toggleButton();
      var collapsible = toggle && toggle.getClientRects().length > 0; /* toggle shown = mobile layout */
      if (collapsible && !(nav && nav.classList.contains('open'))) return false;
    }
    return node.getClientRects().length > 0;
  }

  function restoreFocus(node) {
    if (!node) return;
    var target = openerUsable(node) ? node : toggleButton();
    if (!target) return;
    target.focus();
    if (target === node) {
      /* belt and braces: if the opener still lost focus, use the menu button */
      requestAnimationFrame(function () {
        if (document.activeElement === node) return;
        if (document.activeElement && document.activeElement !== document.body) return;
        var t = toggleButton();
        if (t && t.getClientRects().length > 0) t.focus();
      });
    }
  }

  function finish() {
    return Promise.resolve(window.AceAuth.getDestination(nextParam || undefined)).then(function (url) {
      hidePasswords();
      el.password.value = '';
      el.newPassword.value = '';
      location.assign(url);
    });
  }

  function onSignin(e) {
    e.preventDefault();
    if (busy) return;
    el.error.hidden = true;
    var email = el.email.value.trim();
    var password = el.password.value;
    if (!email || !password) { showError(el.error, 'bad_credentials'); return; }
    setBusy(el.submit, true, 'Sign in', 'Signing in…');
    el.notice.hidden = true;
    loadBundle().then(function () {
      return window.AceAuth.signIn(email, password);
    }).then(function (res) {
      if (res && res.next === 'newPassword') {
        setBusy(el.submit, false, 'Sign in', '');
        el.password.value = '';
        hidePasswords();
        show('new');
        el.newPassword.focus();
        return;
      }
      return finish();
    }).catch(function (err) {
      setBusy(el.submit, false, 'Sign in', '');
      el.password.value = '';
      showError(el.error, err && err.code ? err.code : (err && err.message === 'load' ? 'network' : undefined));
      el.password.focus();
    });
  }

  function onNewPassword(e) {
    e.preventDefault();
    if (busy) return;
    el.newError.hidden = true;
    var pw = el.newPassword.value;
    if (!pw) { el.newPassword.focus(); return; }
    setBusy(el.newSubmit, true, 'Set password', 'Saving…');
    window.AceAuth.confirmNewPassword(pw).then(finish).catch(function (err) {
      setBusy(el.newSubmit, false, 'Set password', '');
      el.newPassword.value = '';
      showError(el.newError, err && err.code);
      el.newPassword.focus();
    });
  }

  document.addEventListener('click', function (e) {
    var t = e.target.closest && e.target.closest('[data-signin]');
    if (!t) return;
    e.preventDefault();
    open(t);
  });

  function readParams() {
    var params;
    try { params = new URLSearchParams(location.search); } catch (err) { return; }
    var token = params.get('reset');
    if (token) {
      params.delete('reset');
      var q = params.toString();
      history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
      openReset(token);
      return;
    }
    if (params.get('signin') !== '1') return;
    nextParam = params.get('next');
    params.delete('signin');
    params.delete('next');
    var qs = params.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
    open(null);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', readParams);
  else readParams();
})();
