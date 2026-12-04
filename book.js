/* ACE call booking page. Lists open slots from the booking API and reserves one. */
(function () {
  'use strict';
  var API = window.ACE_BOOKING_API || 'https://zuq0ae5dqf.execute-api.us-east-1.amazonaws.com';
  var TZ = 'America/New_York';
  var $ = function (id) { return document.getElementById(id); };
  var dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  var timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
  var longFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  var chipFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' });
  var byDay = {}, dayKeys = [], selectedDay = null, picked = null;

  function key(iso) { var p = dayFmt.formatToParts(new Date(iso)), o = {}; p.forEach(function (x) { o[x.type] = x.value; }); return o.year + '-' + o.month + '-' + o.day; }
  function label(iso) { return longFmt.format(new Date(iso)) + ' Eastern Time'; }
  function show(id, on) { $(id).hidden = !on; }

  function renderDays() {
    var box = $('days'); box.innerHTML = '';
    dayKeys.forEach(function (k) {
      var first = byDay[k][0].start, parts = chipFmt.format(new Date(first)).split(', ');
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'book-day'; b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(k === selectedDay));
      b.innerHTML = parts[0] + '<strong></strong>'; b.querySelector('strong').textContent = parts[1];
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
    var f = $('bookForm').elements.name; if (f) f.focus();
    window.scrollTo(0, 0);
  }
  function load() {
    show('loading', true); show('loadError', false); show('empty', false); show('days', false); $('slots').innerHTML = '';
    fetch(API + '/booking/slots', { cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }).then(function (d) {
      byDay = {}; dayKeys = [];
      d.slots.forEach(function (s) { var k = key(s.start); if (!byDay[k]) { byDay[k] = []; dayKeys.push(k); } byDay[k].push(s); });
      show('loading', false);
      if (!dayKeys.length) { show('empty', true); return; }
      if (!selectedDay || !byDay[selectedDay]) selectedDay = dayKeys[0];
      show('days', true); renderDays(); renderSlots();
    }).catch(function () { show('loading', false); show('loadError', true); });
  }

  $('changeSlot').addEventListener('click', function () { show('stepForm', false); show('stepPick', true); load(); });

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
    fetch(API + '/booking/reserve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      start: picked.start, name: f.name.value, email: f.email.value, phone: f.phone.value, note: f.note.value, honeypot: f.honeypot.value }) })
      .then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); })
      .then(function (r) {
        if (r.status === 200) {
          $('doneLabel').textContent = label(picked.start);
          var m = r.body.booking && r.body.booking.meetLink;
          $('doneWhere').innerHTML = ''; $('doneWhere').appendChild(document.createTextNode(m ? 'We will meet on Google Meet. The link is in your confirmation email.' : 'We will call you at the number you gave.'));
          show('stepForm', false); show('stepDone', true); window.scrollTo(0, 0); return;
        }
        btn.disabled = false;
        if (r.status === 409) { show('stepForm', false); show('stepPick', true); load(); var n = $('loadError'); return; }
        if (r.status === 429) return fail('Too many attempts. Please try again in an hour or email info@atlantacreativeexchange.com.');
        fail('Something went wrong. Please check your details and try again.');
      }).catch(function () { btn.disabled = false; fail('Network problem. Please try again.'); });
  });
  load();
})();
