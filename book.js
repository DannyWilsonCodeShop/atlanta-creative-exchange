/* ACE call booking page. Needs a personal booking link (#t=<token>, created by the info form).
   Without one it asks for the info form first. With one it shows the booked call, or open slots
   with the visitor's details filled in, and reserves one. */
(function () {
  'use strict';
  var API = window.ACE_BOOKING_API || 'https://zuq0ae5dqf.execute-api.us-east-1.amazonaws.com';
  var TZ = 'America/New_York';
  var $ = function (id) { return document.getElementById(id); };
  var dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  var timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
  var longFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  var chipFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' });
  var byDay = {}, dayKeys = [], selectedDay = null, picked = null, token = null;
  function key(iso) { var p = dayFmt.formatToParts(new Date(iso)), o = {}; p.forEach(function (x) { o[x.type] = x.value; }); return o.year + '-' + o.month + '-' + o.day; }
  function label(iso) { return longFmt.format(new Date(iso)) + ' Eastern Time'; }
  function show(id, on) { $(id).hidden = !on; }
  function readToken() {
    var m = /[#&?]t=([A-Za-z0-9_-]{43})(?:&|$)/.exec(location.hash) || /[?&]t=([A-Za-z0-9_-]{43})(?:&|$)/.exec(location.search);
    return m ? m[1] : null;
  }
  function post(path, body) {
    return fetch(API + path, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, body: j }; }); });
  }
  function screen(which) {
    show('checking', which === 'checking'); show('stepGate', which === 'gate'); show('stepBooked', which === 'booked'); show('bookFlow', which === 'flow');
  }
  // Meet links come from our API; still only accept https Google Meet URLs as a link target.
  function whereText(el, meetLink, intro) {
    el.textContent = '';
    if (meetLink && /^https:\/\/meet\.google\.com\/[A-Za-z0-9-]+$/.test(meetLink)) {
      el.appendChild(document.createTextNode(intro));
      var a = document.createElement('a'); a.href = meetLink; a.textContent = meetLink; a.rel = 'noopener'; a.target = '_blank';
      el.appendChild(a);
    } else el.appendChild(document.createTextNode('We will call you at the number you gave.'));
  }
  function gate(badLink, error) {
    show('gateBadLink', !!badLink);
    $('gateError').textContent = error || ''; show('gateError', !!error);
    screen('gate');
  }
  function showBooked(b) {
    $('bookedLabel').textContent = label(b.start);
    whereText($('bookedWhere'), b.meetLink, 'Google Meet: ');
    screen('booked');
  }
  function renderDays() {
    var box = $('days'); box.innerHTML = '';
    dayKeys.forEach(function (k) {
      var first = byDay[k][0].start, parts = chipFmt.format(new Date(first)).split(', ');
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'book-day'; b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(k === selectedDay));
      b.textContent = parts[0]; var st = document.createElement('strong'); st.textContent = parts[1]; b.appendChild(st);
      b.addEventListener('click', function () { selectedDay = k; renderDays(); renderSlots(); });
      box.appendChild(b);
    });
  }
  function renderSlots() {
    var box = $('slots'); box.innerHTML = '';
    (byDay[selectedDay] || []).forEach(function (s) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'book-slot'; b.textContent = timeFmt.format(new Date(s.start));
      b.setAttribute('aria-label', label(s.start));
      b.addEventListener('click', function () { choose(s); });
      box.appendChild(b);
    });
  }
  function choose(s) {
    picked = s; $('pickedLabel').textContent = label(s.start);
    show('stepPick', false); show('stepForm', true); $('formError').hidden = true;
    var f = $('bookForm').elements;
    var empty = ['name', 'email', 'phone'].filter(function (n) { return !f[n].value.trim(); })[0];
    (empty ? f[empty] : $('confirmBtn')).focus();
    window.scrollTo(0, 0);
  }
  function load() {
    show('stepPick', true); show('stepForm', false); show('stepDone', false);
    show('loading', true); show('loadError', false); show('takenNote', false); show('empty', false); show('days', false); $('slots').innerHTML = '';
    fetch(API + '/booking/slots', { cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }).then(function (d) {
      byDay = {}; dayKeys = [];
      d.slots.forEach(function (s) { var k = key(s.start); if (!byDay[k]) { byDay[k] = []; dayKeys.push(k); } byDay[k].push(s); });
      show('loading', false);
      if (!dayKeys.length) { show('empty', true); return; }
      if (!selectedDay || !byDay[selectedDay]) selectedDay = dayKeys[0];
      show('days', true); renderDays(); renderSlots();
    }).catch(function () { show('loading', false); show('loadError', true); });
  }
  function prefill(p) {
    var f = $('bookForm').elements;
    f.name.value = [p.firstName, p.lastName].filter(function (x) { return x && x !== '-'; }).join(' ');
    f.email.value = p.email || ''; f.phone.value = p.phone || '';
  }
  function start() {
    token = readToken();
    if (!token) return gate(false);
    screen('checking');
    post('/booking/link', { token: token }).then(function (r) {
      if (r.status === 200) {
        if (r.body.booking) return showBooked(r.body.booking);
        prefill(r.body); screen('flow'); load(); return;
      }
      if (r.status === 429) return gate(false, 'Too many tries. Please wait an hour or email info@atlantacreativeexchange.com.');
      gate(r.status === 404);
    }).catch(function () { gate(false, 'Network problem. Please refresh and try again.'); });
  }
  $('gateOpenForm').addEventListener('click', function (e) {
    if (typeof window.openQuoteModal === 'function') { e.preventDefault(); window.openQuoteModal(); }
  });
  $('changeSlot').addEventListener('click', function () { load(); });
  $('bookForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var f = e.target.elements, err = $('formError'), btn = $('confirmBtn');
    function fail(m) { err.textContent = m; err.hidden = false; }
    err.hidden = true;
    if (f.name.value.trim().length < 2) return fail('Please enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(f.email.value.trim())) return fail('Please enter a valid email.');
    var digits = f.phone.value.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return fail('Please enter a valid phone number.');
    btn.disabled = true;
    post('/booking/reserve', { token: token, start: picked.start, name: f.name.value, email: f.email.value, phone: f.phone.value, note: f.note.value, honeypot: f.honeypot.value })
      .then(function (r) {
        btn.disabled = false;
        if (r.status === 200) {
          $('doneLabel').textContent = label(picked.start);
          whereText($('doneWhere'), r.body.booking && r.body.booking.meetLink, 'We will meet on Google Meet: ');
          show('stepForm', false); show('stepDone', true); window.scrollTo(0, 0); return;
        }
        if (r.status === 403) return gate(true);
        if (r.status === 409 && r.body.error === 'already_booked') return start();
        if (r.status === 409) { load(); show('takenNote', true); return; }
        if (r.status === 429) return fail('Too many attempts. Please try again in an hour or email info@atlantacreativeexchange.com.');
        fail('Something went wrong. Please check your details and try again.');
      }).catch(function () { btn.disabled = false; fail('Network problem. Please try again.'); });
  });
  window.addEventListener('hashchange', start);
  start();
})();
