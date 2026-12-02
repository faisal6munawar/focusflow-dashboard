/* FocusFlow dashboard
 * ---------------------------------------------------------------------------
 * A static page. It holds no data of its own: everything comes from the
 * Apps Script endpoint, and only after the server has accepted the password.
 *
 * The role (admin or viewer) is decided on the server too. Hiding buttons
 * here is a courtesy, not the security — every write is re-checked by the
 * script before it touches the sheet.
 *
 *   admin  — everything: add/edit/remove people, secret codes, schedules, tasks
 *   viewer — tasks only: assign, approve, send back, delete. Sees everything
 *            else but cannot change it.
 * ------------------------------------------------------------------------- */
(function () {
  'use strict';

  var CFG = window.FOCUSFLOW_CONFIG || {};
  var state = {
    password: null,
    role: 'viewer',
    timezone: 'Asia/Karachi',
    employees: [],
    tasks: [],
    view: 'team',
    openEmployee: null,
    detail: null,
    lastLoad: null,
    timer: null,
    calMonth: null // which month the calendar is showing; null = this month
  };

  // ---------------------------------------------------------------- helpers
  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
  }

  function hoursLabel(h) {
    var n = Number(h) || 0;
    if (n <= 0) return '0h';
    var whole = Math.floor(n);
    var mins = Math.round((n - whole) * 60);
    if (whole === 0) return mins + 'm';
    if (mins === 0) return whole + 'h';
    return whole + 'h ' + mins + 'm';
  }

  function clock12(hhmm) {
    var m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
    if (!m) return '—';
    var h = Number(m[1]);
    return (h % 12 === 0 ? 12 : h % 12) + ':' + m[2] + ' ' + (h >= 12 ? 'PM' : 'AM');
  }

  function timeFromMs(ms) {
    if (!ms) return '—';
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: state.timezone, hour: 'numeric', minute: '2-digit', hour12: true
      }).format(new Date(ms));
    } catch (e) { return '—'; }
  }

  function ago(ms) {
    if (!ms) return 'never';
    var diff = Date.now() - ms;
    if (diff < 60000) return 'just now';
    var mins = Math.round(diff / 60000);
    if (mins < 60) return mins + 'm ago';
    var hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    return Math.round(hrs / 24) + 'd ago';
  }

  function dayLabel(dateStr) {
    if (!dateStr) return '';
    var d = new Date(dateStr + 'T00:00:00');
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  }

  function dowLabel(dateStr) {
    if (!dateStr) return '';
    return new Date(dateStr + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short' });
  }

  function initials(name) {
    return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2)
      .map(function (w) { return w[0].toUpperCase(); }).join('');
  }

  function toMinutes(hhmm) {
    var m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
  }

  // ------------------------------------------------------------------- api
  function call(what, extra) {
    var body = Object.assign({
      action: 'dashboard',
      what: what,
      password: state.password
    }, extra || {});

    return fetch(CFG.ENDPOINT, {
      method: 'POST',
      // text/plain keeps this a "simple" request, so the browser does not
      // send a preflight that Apps Script cannot answer.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow'
    }).then(function (res) {
      return res.text();
    }).then(function (text) {
      var data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        throw new Error('The server did not answer properly. Check the web app URL in config.js and that it is deployed with access set to "Anyone".');
      }
      if (!data.ok) throw new Error(data.error || 'Something went wrong.');
      return data;
    });
  }

  // ----------------------------------------------------------------- login
  function showLoginError(message) {
    var box = $('loginError');
    box.textContent = message;
    box.classList.remove('hidden');
  }

  $('loginForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('loginBtn');
    var pw = $('password').value;
    if (!pw) return;

    btn.disabled = true;
    btn.textContent = 'Checking…';
    $('loginError').classList.add('hidden');
    state.password = pw;

    call('login').then(function (data) {
      state.role = data.role;
      try { sessionStorage.setItem('ff-pw', pw); } catch (e) { /* private mode */ }
      $('companyName').textContent = data.company || 'FocusFlow';
      startApp();
    }).catch(function (err) {
      state.password = null;
      showLoginError(err.message);
      btn.disabled = false;
      btn.textContent = 'Open dashboard';
    });
  });

  $('signOut').addEventListener('click', function () {
    try { sessionStorage.removeItem('ff-pw'); } catch (e) { /* ignore */ }
    if (state.timer) clearInterval(state.timer);
    location.reload();
  });

  /* Who may do what. Both tiers are re-checked by the server; this only
   * decides which buttons are worth drawing.
   *   admin  — everything: people, secret codes, schedules, tasks
   *   viewer — tasks only: assign, approve, send back, delete            */
  function isAdmin() { return state.role === 'admin'; }

  /* Minutes past midnight, right now, in the company's timezone. */
  function nowMinutes() {
    try {
      var p = new Intl.DateTimeFormat('en-GB', {
        timeZone: state.timezone, hour: '2-digit', minute: '2-digit', hour12: false
      }).format(new Date()).split(':');
      return Number(p[0]) * 60 + Number(p[1]);
    } catch (e) { return 0; }
  }

  /* Still clocked on after their shift was due to end. */
  function workingLate(e) {
    if (!e || !e.live) return false;
    var end = toMinutes(e.shiftEnd);
    if (!end) return false;
    return nowMinutes() > end;
  }

  /* Hours past target today. The app counts straight through shift end. */
  function overtimeToday(e) {
    return (e && e.today && Number(e.today.overtime)) || 0;
  }
  function canManageTasks() { return state.role === 'admin' || state.role === 'viewer'; }

  function startApp() {
    $('login').classList.add('hidden');
    $('app').classList.remove('hidden');

    var chip = $('roleChip');
    chip.textContent = isAdmin() ? 'full control' : 'tasks only';
    chip.classList.toggle('admin', isAdmin());

    load();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(load, (CFG.REFRESH_SECONDS || 45) * 1000);
  }

  // ------------------------------------------------------------------ load
  function load() {
    return call('overview').then(function (data) {
      state.employees = data.employees || [];
      state.tasks = data.tasks || [];
      state.timezone = data.timezone || state.timezone;
      state.role = data.role || state.role;
      state.lastLoad = Date.now();
      $('refreshNote').textContent = 'updated ' + timeFromMs(Date.now());
      render();
      if (state.view === 'employee' && state.openEmployee) loadEmployee(state.openEmployee, true);
    }).catch(function (err) {
      $('refreshNote').textContent = 'could not refresh';
      console.error(err);
    });
  }

  function loadEmployee(id, quiet) {
    if (state.openEmployee !== id) state.calMonth = null; // start on this month
    state.openEmployee = id;
    if (!quiet) {
      $('viewEmployee').innerHTML = '<p class="muted">Loading…</p>';
      switchView('employee');
    }
    return call('employee', { employeeId: id, days: 35 }).then(function (data) {
      state.detail = data.detail;
      if (state.view === 'employee') renderEmployee();
    }).catch(function (err) {
      $('viewEmployee').innerHTML = '<div class="alert">' + esc(err.message) + '</div>';
    });
  }

  // ----------------------------------------------------------------- views
  function switchView(view) {
    state.view = view;
    ['Team', 'Tasks', 'Employee'].forEach(function (v) {
      $('view' + v).classList.toggle('hidden', view !== v.toLowerCase());
    });
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.classList.toggle('active', t.dataset.view === view);
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (tab) {
    tab.addEventListener('click', function () {
      switchView(tab.dataset.view);
      render();
    });
  });

  function render() {
    if (state.view === 'team') renderTeam();
    if (state.view === 'tasks') renderTasks();
    if (state.view === 'employee' && state.detail) renderEmployee();
  }

  // ------------------------------------------------------------------ team
  function renderTeam() {
    var emps = state.employees;
    var liveCount = emps.filter(function (e) { return e.live; }).length;
    var totalToday = emps.reduce(function (a, e) { return a + (e.today.worked || 0); }, 0);
    var lateToday = emps.filter(function (e) { return e.today.late === 'YES'; }).length;
    var awaiting = state.tasks.filter(function (t) { return t.status === 'Waiting for Review'; }).length;
    var workingLateCount = emps.filter(workingLate).length;

    var html = ''
      + '<div class="page-head">'
      + '<div><h2>Team</h2><p class="sub">' + emps.length + ' ' + (emps.length === 1 ? 'person' : 'people')
      + ' · ' + liveCount + ' working right now</p></div>'
      + '<div class="spacer"></div>'
      + (isAdmin()
        ? '<button class="btn btn-primary" id="addEmpBtn">+ Add employee</button>' : '')
      + '</div>'

      + '<div class="grid grid-stats" style="margin-bottom:22px">'
      + statTile('Working now', liveCount + ' / ' + emps.length, 'moss', '')
      + statTile('Hours logged today', hoursLabel(totalToday), 'ember', '')
      + statTile('Late today', String(lateToday), lateToday ? 'alert' : '', '')
      + statTile('Working late now', String(workingLateCount), workingLateCount ? 'violet' : '', '')
      + statTile('Waiting for review', String(awaiting), awaiting ? 'sky' : '', '')
      + '</div>';

    if (!emps.length) {
      html += '<div class="card empty-state"><h3>Nobody here yet</h3>'
        + '<p>' + (isAdmin()
          ? 'Add your first employee and give them the secret code it generates.'
          : 'Your manager has not added anyone yet.') + '</p></div>';
    } else {
      html += '<div class="grid grid-employees">'
        + emps.map(employeeCard).join('') + '</div>';
    }

    $('viewTeam').innerHTML = html;

    if ($('addEmpBtn')) $('addEmpBtn').addEventListener('click', openAddEmployee);
    Array.prototype.forEach.call(document.querySelectorAll('[data-emp]'), function (el) {
      el.addEventListener('click', function () { loadEmployee(el.dataset.emp); });
    });
  }

  function statTile(label, value, tone, foot) {
    return '<div class="card stat"><div class="label">' + esc(label) + '</div>'
      + '<div class="value ' + (tone ? 't-' + tone : '') + '">' + esc(value) + '</div>'
      + (foot ? '<div class="foot">' + esc(foot) + '</div>' : '') + '</div>';
  }

  function employeeCard(e) {
    var target = e.targetHours || 8;
    var pct = Math.min(100, Math.round(((e.today.worked || 0) / target) * 100));
    var barColor = pct >= 100 ? 'var(--moss)' : 'var(--ember)';
    var statusPill = e.status === 'Revoked'
      ? '<span class="pill pill-revoked">paused</span>'
      : (e.status === 'Invited' ? '<span class="pill pill-invited">not set up</span>' : '');

    return ''
      + '<button class="emp-card" data-emp="' + esc(e.id) + '">'
      + '<div class="emp-top">'
      + '<div class="avatar">' + esc(initials(e.name)) + '</div>'
      + '<div style="flex:1;min-width:0">'
      + '<div class="emp-name" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'
      + esc(e.name) + '</div>'
      + '<div class="emp-id">' + esc(e.id) + (e.role ? ' · ' + esc(e.role) : '') + '</div>'
      + '</div>'
      + '<div style="display:flex;align-items:center;gap:7px">'
      + statusPill
      + (workingLate(e) ? '<span class="pill pill-ot">working late</span>' : '')
      + '<span class="live-dot ' + (e.live ? 'on' : '') + '"></span>'
      + '</div></div>'

      + '<div class="kv" style="margin-bottom:6px">'
      + '<span class="k">' + (e.live ? 'Working now' : 'Last seen ' + esc(ago(e.lastSeen))) + '</span>'
      + '<span class="v">' + esc(hoursLabel(e.today.worked)) + ' / ' + esc(hoursLabel(target)) + '</span>'
      + '</div>'
      + '<div class="meter"><div class="meter-fill" style="width:' + pct + '%;background:' + barColor + '"></div></div>'

      + '<div style="display:flex;gap:14px;margin-top:12px;font-size:12px" class="muted">'
      + '<span>In ' + esc(timeFromMs(e.today.started)) + '</span>'
      + '<span>Idle ' + esc(hoursLabel(e.today.idle)) + '</span>'
      + (e.today.late === 'YES' ? '<span class="pill pill-late">late</span>' : '')
      + (overtimeToday(e) > 0
        ? '<span class="pill pill-ot">+' + esc(hoursLabel(overtimeToday(e))) + ' OT</span>' : '')
      + '</div>'
      + '</button>';
  }

  // -------------------------------------------------------------- employee
  function renderEmployee() {
    var d = state.detail;
    if (!d) return;
    var e = d.employee;
    var today = (d.history || []).find(function (h) { return h.date === todayKey(); }) || {};
    var target = e.targetHours || 8;
    var todayOt = Number(today.overtime) || 0;
    var monthOt = monthOvertime(d.history);
    var lateNow = workingLate({ live: isLive(e.id), shiftEnd: e.shiftEnd });

    var html = ''
      + '<button class="back-link" id="backBtn">&larr; All employees</button>'
      + '<div class="page-head">'
      + '<div><h2>' + esc(e.name) + '</h2>'
      + '<p class="sub">' + esc(e.id) + (e.role ? ' · ' + esc(e.role) : '') + ' · ' + esc(e.email) + '</p></div>'
      + '<div class="spacer"></div>'
      + (isAdmin()
        ? '<button class="btn btn-ghost btn-sm" id="editEmpBtn">Edit settings</button>'
          + '<button class="btn btn-ghost btn-sm" id="codeBtn">Secret code</button>'
        : '')
      + '</div>'

      + '<div class="grid grid-stats" style="margin-bottom:22px">'
      + statTile('Today', hoursLabel(today.worked || 0),
          (today.worked || 0) >= target ? 'moss' : 'ember',
          (today.worked || 0) >= target
            ? 'target ' + hoursLabel(target) + ' — met'
            : 'target ' + hoursLabel(target))
      + statTile('Overtime today', hoursLabel(todayOt),
          todayOt > 0 ? 'violet' : '',
          monthOt > 0 ? hoursLabel(monthOt) + ' this month' : 'none this month')
      + statTile('Idle today', hoursLabel(today.idle || 0), (today.idle || 0) > 0.5 ? 'alert' : '', '')
      + statTile('This month', hoursLabel(monthTotal(d.history)), 'moss',
          monthDays(d.history) + (monthDays(d.history) === 1 ? ' day worked' : ' days worked'))
      + statTile('Status',
          e.status === 'Revoked' ? 'Paused'
            : (isLive(e.id) ? (lateNow ? 'Working late' : 'Working') : 'Away'),
          e.status === 'Revoked' ? 'alert' : (lateNow ? 'violet' : (isLive(e.id) ? 'moss' : '')),
          lateNow ? 'past ' + clock12(e.shiftEnd) : '')
      + '</div>'

      + '<div class="card" style="padding:18px;margin-bottom:22px">'
      + '<div class="row" style="gap:22px">'
      + infoBit('Shift', clock12(e.shiftStart) + ' – ' + clock12(e.shiftEnd))
      + infoBit('Break', e.breakStart ? clock12(e.breakStart) + ' – ' + clock12(e.breakEnd) : 'none')
      + infoBit('Working days', e.workdays || '—')
      + infoBit('Target', hoursLabel(e.targetHours || 8) + ' a day')
      + infoBit('Stops after', (e.trackingWindowHours || 12) + ' hrs')
      + '</div></div>'

      + '<h3 class="section-title">Last 14 days</h3>'
      + timelineBlock(d.history, e)

      + '<h3 class="section-title">This month</h3>'
      + calendarBlock(d.history, target)

      + '<h3 class="section-title">Day by day</h3>'
      + historyTable(d.history);

    $('viewEmployee').innerHTML = html;
    switchView('employee');

    $('backBtn').addEventListener('click', function () {
      state.openEmployee = null;
      state.detail = null;
      switchView('team');
      renderTeam();
    });
    if ($('calPrev')) $('calPrev').addEventListener('click', function () { shiftMonth(-1); });
    if ($('calNext')) $('calNext').addEventListener('click', function () { shiftMonth(1); });
    if ($('editEmpBtn')) $('editEmpBtn').addEventListener('click', function () { openEditEmployee(e); });
    if ($('codeBtn')) $('codeBtn').addEventListener('click', function () { openCodeModal(e); });
  }

  function infoBit(label, value) {
    return '<div><div class="label faint" style="font-size:11px;text-transform:uppercase;letter-spacing:.06em">'
      + esc(label) + '</div><div class="mono" style="margin-top:3px">' + esc(value) + '</div></div>';
  }

  function isLive(id) {
    var e = state.employees.find(function (x) { return x.id === id; });
    return e ? e.live : false;
  }

  function todayKey() {
    try {
      var parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: state.timezone, year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(new Date());
      return parts;
    } catch (e) {
      return new Date().toISOString().slice(0, 10);
    }
  }

  function monthTotal(history) {
    var prefix = todayKey().slice(0, 7);
    return (history || []).filter(function (h) { return h.date.indexOf(prefix) === 0; })
      .reduce(function (a, h) { return a + (h.worked || 0); }, 0);
  }

  /* Overtime hours booked so far this calendar month. */
  function monthOvertime(history) {
    var prefix = todayKey().slice(0, 7);
    return (history || []).reduce(function (sum, h) {
      return h.date && h.date.slice(0, 7) === prefix ? sum + (Number(h.overtime) || 0) : sum;
    }, 0);
  }

  function monthDays(history) {
    var prefix = todayKey().slice(0, 7);
    return (history || []).filter(function (h) {
      return h.date.indexOf(prefix) === 0 && (h.worked || 0) > 0;
    }).length;
  }

  /* A day drawn as a bar from 6am to midnight, so the working window fills
     the width instead of being squeezed by empty night hours. */
  var TL_START = 6 * 60;
  var TL_END = 24 * 60;

  function timelineBlock(history, emp) {
    var days = (history || []).slice(0, 14);
    if (!days.length) {
      return '<div class="card empty-state"><p>No days recorded yet.</p></div>';
    }

    var marks = '';
    for (var h = 6; h <= 24; h += 3) {
      marks += '<span>' + (h === 24 ? '12am' : (h % 12 === 0 ? 12 : h % 12) + (h < 12 ? 'am' : 'pm')) + '</span>';
    }

    var timelines = (state.detail && state.detail.timelines) || {};

    var rows = days.map(function (day) {
      var segs = '';
      var real = timelines[day.date];

      var endMin = toMinutes(emp.shiftEnd);

      if (real && real.length) {
        // The genuine shape of the day, replayed from the event log.
        // Working time that runs past the shift end is drawn as overtime.
        segs = real.map(function (s) {
          if (s.state === 'working' && endMin && s.to > endMin && s.from < endMin) {
            return bar('working', s.from, endMin) + bar('overtime', endMin, s.to);
          }
          if (s.state === 'working' && endMin && s.from >= endMin) {
            return bar('overtime', s.from, s.to);
          }
          return bar(s.state, s.from, s.to);
        }).join('');
      } else if (day.started) {
        // Older days we only have the outline for: start to last activity,
        // with the break cut out where we recorded it.
        var from = minutesOf(day.started);
        var to = day.lastActive ? minutesOf(day.lastActive) : from;
        if (endMin && to > endMin && from < endMin) {
          segs = bar('working', from, endMin) + bar('overtime', endMin, to);
        } else if (endMin && from >= endMin) {
          segs = bar('overtime', from, to);
        } else {
          segs = bar('working', from, to);
        }
        if (day.breakFrom && day.breakTo) {
          segs += bar('break', minutesOf(day.breakFrom), minutesOf(day.breakTo));
        }
      }

      var shiftMark = '';
      [emp.shiftStart, emp.shiftEnd].forEach(function (t) {
        var m = toMinutes(t);
        if (m >= TL_START && m <= TL_END) {
          shiftMark += '<span class="tl-shift" style="left:' + pos(m) + '%"></span>';
        }
      });

      return '<div class="tl-row">'
        + '<span class="tl-date"><span class="dow">' + esc(dowLabel(day.date)) + '</span> ' + esc(dayLabel(day.date)) + '</span>'
        + '<span class="tl-track">' + shiftMark + segs + '</span>'
        + '<span class="tl-total">' + esc(hoursLabel(day.worked))
          + (Number(day.overtime) > 0
            ? '<br><span class="tl-ot">+' + esc(hoursLabel(day.overtime)) + '</span>' : '')
          + '</span>'
        + '</div>';
    }).join('');

    return '<div class="card timeline-wrap">'
      + '<div class="tl-hours"><span></span><span class="tl-scale">' + marks + '</span><span></span></div>'
      + rows
      + '<div class="legend">'
      + '<span><i class="swatch" style="background:var(--ember)"></i> Working</span>'
      + '<span><i class="swatch" style="background:var(--moss)"></i> Break</span>'
      + '<span><i class="swatch" style="background:var(--violet)"></i> After shift</span>'
      + '<span><i class="swatch" style="background:var(--alert)"></i> Idle</span>'
      + '<span><i class="swatch" style="background:var(--sky);opacity:.6"></i> Stopped</span>'
      + '<span style="color:var(--faint)">Dashed lines mark their shift start and end. '
      + 'Purple is work done after the shift ended; the +figure on the right is hours past the daily target.</span>'
      + '</div></div>';
  }

  function pos(minutes) {
    var clamped = Math.max(TL_START, Math.min(TL_END, minutes));
    return ((clamped - TL_START) / (TL_END - TL_START)) * 100;
  }

  function bar(kind, fromMin, toMin) {
    var left = pos(fromMin);
    var right = pos(toMin);
    var width = Math.max(0.6, right - left);
    return '<span class="tl-seg ' + kind + '" style="left:' + left + '%;width:' + width + '%"></span>';
  }

  function minutesOf(ms) {
    try {
      var s = new Intl.DateTimeFormat('en-GB', {
        timeZone: state.timezone, hour: '2-digit', minute: '2-digit', hour12: false
      }).format(new Date(ms));
      var p = s.split(':');
      return Number(p[0]) * 60 + Number(p[1]);
    } catch (e) { return 0; }
  }

  function calendarBlock(history, target) {
    var byDate = {};
    (history || []).forEach(function (h) { byDate[h.date] = h; });

    var cursor = state.calMonth ? new Date(state.calMonth) : new Date();
    var year = cursor.getFullYear();
    var month = cursor.getMonth();
    var first = new Date(year, month, 1).getDay();
    var total = new Date(year, month + 1, 0).getDate();

    var cells = '';
    ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].forEach(function (d) {
      cells += '<div class="cal-head">' + d + '</div>';
    });
    for (var i = 0; i < first; i++) cells += '<div class="cal-cell empty"></div>';

    var monthWorked = 0;
    for (var day = 1; day <= total; day++) {
      var key = year + '-' + String(month + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
      var rec = byDate[key];
      var worked = rec ? rec.worked || 0 : 0;
      monthWorked += worked;
      var pct = Math.min(100, (worked / (target || 8)) * 100);
      var color = worked === 0 ? 'transparent' : (pct >= 100 ? 'var(--moss)' : 'var(--ember)');
      var isToday = key === todayKey();
      var lateMark = rec && rec.late === 'YES' ? ' ·' : '';

      cells += '<div class="cal-cell' + (isToday ? ' today' : '') + '" title="' + esc(key)
        + (worked ? ' — ' + esc(hoursLabel(worked)) : '') + '">'
        + '<span class="cal-num">' + day + esc(lateMark) + '</span>'
        + '<span class="cal-hrs" style="color:' + (worked ? 'var(--ink-2)' : 'var(--faint)') + '">'
        + (worked ? hoursLabel(worked) : '·') + '</span>'
        + '<span class="cal-bar" style="width:' + pct + '%;background:' + color + '"></span>'
        + '</div>';
    }

    var label = new Date(year, month, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });

    return '<div class="card" style="padding:18px">'
      + '<div class="cal-nav">'
      + '<button id="calPrev" aria-label="Previous month">&lsaquo;</button>'
      + '<span class="month">' + esc(label) + '</span>'
      + '<button id="calNext" aria-label="Next month">&rsaquo;</button>'
      + '<span class="muted" style="margin-left:auto;font-size:13px">'
      + esc(hoursLabel(monthWorked)) + ' this month</span>'
      + '</div>'
      + '<div class="cal-grid">' + cells + '</div></div>';
  }

  function shiftMonth(delta) {
    var base = state.calMonth ? new Date(state.calMonth) : new Date();
    state.calMonth = new Date(base.getFullYear(), base.getMonth() + delta, 1);
    renderEmployee();
  }

  function historyTable(history) {
    if (!history || !history.length) {
      return '<div class="card empty-state"><p>Nothing recorded yet.</p></div>';
    }
    var rows = history.map(function (h) {
      return '<tr>'
        + '<td class="nowrap"><span class="faint">' + esc(dowLabel(h.date)) + '</span> ' + esc(dayLabel(h.date)) + '</td>'
        + '<td class="mono nowrap">' + esc(timeFromMs(h.started)) + '</td>'
        + '<td class="mono nowrap">' + esc(timeFromMs(h.lastActive)) + '</td>'
        + '<td class="mono">' + esc(hoursLabel(h.worked)) + '</td>'
        + '<td class="mono muted">' + esc(hoursLabel(h.idle)) + '</td>'
        + '<td class="mono muted">' + (h.breakFrom ? esc(timeFromMs(h.breakFrom)) + '–' + esc(timeFromMs(h.breakTo)) : '—') + '</td>'
        + '<td class="mono' + (Number(h.overtime) > 0 ? ' ot-cell' : ' muted') + '">'
          + (Number(h.overtime) > 0 ? '+' + esc(hoursLabel(h.overtime)) : '—') + '</td>'
        + '<td>' + (h.late === 'YES' ? '<span class="pill pill-late">late</span>' : '<span class="faint">on time</span>') + '</td>'
        + '<td class="muted" style="max-width:280px">' + esc(h.report || '—') + '</td>'
        + '</tr>';
    }).join('');

    return '<div class="card table-scroll"><table>'
      + '<thead><tr><th>Date</th><th>In</th><th>Last active</th><th>Worked</th><th>Idle</th>'
      + '<th>Break</th><th>Overtime</th><th>Late</th><th>What they did</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></div>';
  }

  // ----------------------------------------------------------------- tasks
  function renderTasks() {
    var order = { 'Waiting for Review': 0, 'In Progress': 1, Pending: 2, Completed: 3 };
    var tasks = state.tasks.slice().sort(function (a, b) {
      return (order[a.status] === undefined ? 9 : order[a.status])
        - (order[b.status] === undefined ? 9 : order[b.status]);
    });
    var waiting = tasks.filter(function (t) { return t.status === 'Waiting for Review'; }).length;

    var html = ''
      + '<div class="page-head">'
      + '<div><h2>Tasks</h2><p class="sub">'
      + (waiting ? waiting + ' waiting for your review' : 'Nothing waiting for review') + '</p></div>'
      + '<div class="spacer"></div>'
      + (canManageTasks() ? '<button class="btn btn-primary" id="addTaskBtn">+ Add task</button>' : '')
      + '</div>';

    if (!tasks.length) {
      html += '<div class="card empty-state"><h3>No tasks yet</h3><p>'
        + (canManageTasks() ? 'Assign one and it reaches their app within five minutes.' : '')
        + '</p></div>';
    } else {
      html += '<div class="card table-scroll"><table><thead><tr>'
        + '<th>Task</th><th>Who</th><th>Due</th><th>Status</th>'
        + (canManageTasks() ? '<th></th>' : '') + '</tr></thead><tbody>'
        + tasks.map(function (t) {
          var cls = t.status === 'Completed' ? 'pill-done'
            : (t.status === 'Waiting for Review' ? 'pill-review' : 'pill-invited');
          return '<tr>'
            + '<td><strong>' + esc(t.title) + '</strong>'
            + (t.notes ? '<br><span class="faint">' + esc(t.notes) + '</span>' : '') + '</td>'
            + '<td class="nowrap">' + esc(t.assignee) + '</td>'
            + '<td class="mono nowrap muted">' + esc(t.due || '—') + '</td>'
            + '<td><span class="pill ' + cls + '">' + esc(t.status) + '</span></td>'
            + (canManageTasks()
              ? '<td class="nowrap">'
                + (t.status === 'Waiting for Review'
                  ? '<button class="btn btn-primary btn-sm" data-approve="' + esc(t.id) + '">Approve</button> '
                    + '<button class="btn btn-ghost btn-sm" data-back="' + esc(t.id) + '">Send back</button> '
                  : (t.status !== 'Completed'
                    ? '<button class="btn btn-ghost btn-sm" data-approve="' + esc(t.id) + '">Mark done</button> ' : ''))
                + '<button class="btn btn-ghost btn-sm" data-deltask="' + esc(t.id) + '">Delete</button></td>'
              : '')
            + '</tr>';
        }).join('')
        + '</tbody></table></div>';
    }

    $('viewTasks').innerHTML = html;

    if ($('addTaskBtn')) $('addTaskBtn').addEventListener('click', openAddTask);
    wireAction('[data-approve]', 'approve', 'approveTask', function (el) { return { taskId: el.dataset.approve }; });
    wireAction('[data-back]', 'back', 'sendTaskBack', function (el) { return { taskId: el.dataset.back }; });
    wireAction('[data-deltask]', 'deltask', 'deleteTask', function (el) { return { taskId: el.dataset.deltask }; },
      'Delete this task?');
  }

  function wireAction(selector, key, what, payload, confirmText) {
    Array.prototype.forEach.call(document.querySelectorAll(selector), function (el) {
      el.addEventListener('click', function () {
        if (confirmText && !confirm(confirmText)) return;
        el.disabled = true;
        call(what, payload(el)).then(load).catch(function (err) {
          alert(err.message);
          el.disabled = false;
        });
      });
    });
  }

  // ---------------------------------------------------------------- modals
  function modal(html) {
    $('modalRoot').innerHTML = '<div class="overlay"><div class="modal">' + html + '</div></div>';
    var overlay = document.querySelector('.overlay');
    overlay.addEventListener('click', function (ev) { if (ev.target === overlay) closeModal(); });
  }

  function closeModal() { $('modalRoot').innerHTML = ''; }
  window.ffCloseModal = closeModal;

  function daysPicker(selected) {
    var sel = String(selected || '').toLowerCase();
    return '<div class="days-pick">' + ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(function (d) {
      var on = sel.indexOf(d.toLowerCase()) !== -1 ? ' checked' : '';
      return '<label><input type="checkbox" class="dayck" value="' + d + '"' + on + '>' + d + '</label>';
    }).join('') + '</div>';
  }

  function pickedDays() {
    return Array.prototype.filter.call(document.querySelectorAll('.dayck'), function (c) { return c.checked; })
      .map(function (c) { return c.value; }).join(',');
  }

  function scheduleFields(v) {
    v = v || {};
    return ''
      + '<div class="row">'
      + '<div class="field"><label>Shift starts</label><input type="time" id="f_shiftStart" value="' + esc(v.shiftStart || '09:00') + '"></div>'
      + '<div class="field"><label>Shift ends</label><input type="time" id="f_shiftEnd" value="' + esc(v.shiftEnd || '18:00') + '"></div>'
      + '</div>'
      + '<div class="row">'
      + '<div class="field"><label>Break from</label><input type="time" id="f_breakStart" value="' + esc(v.breakStart || '13:00') + '"></div>'
      + '<div class="field"><label>Break to</label><input type="time" id="f_breakEnd" value="' + esc(v.breakEnd || '14:00') + '"></div>'
      + '</div>'
      + '<div class="row">'
      + '<div class="field"><label>Pause after idle<span class="hint">Minutes with no mouse or keyboard</span></label>'
      + '<input type="number" min="1" id="f_idleMinutes" value="' + esc(v.idleMinutes || 5) + '"></div>'
      + '<div class="field"><label>Target hours a day<span class="hint">Green once they hit this. Counting carries on.</span></label>'
      + '<input type="number" step="0.5" min="0" id="f_targetHours" value="' + esc(v.targetHours || '') + '" placeholder="auto"></div>'
      + '</div>'
      + '<div class="row">'
      + '<div class="field"><label>Stop tracking after<span class="hint">Hours from shift start. 8am + 12 = stops at 8pm.</span></label>'
      + '<input type="number" min="1" max="24" id="f_windowHours" value="' + esc(v.trackingWindowHours || 12) + '"></div>'
      + '<div class="field"></div>'
      + '</div>'
      + '<div class="field"><label>Working days</label>' + daysPicker(v.workdays || 'Mon,Tue,Wed,Thu,Fri') + '</div>';
  }

  function readScheduleFields() {
    return {
      shiftStart: $('f_shiftStart').value,
      shiftEnd: $('f_shiftEnd').value,
      breakStart: $('f_breakStart').value,
      breakEnd: $('f_breakEnd').value,
      idleMinutes: $('f_idleMinutes').value,
      targetHours: $('f_targetHours').value,
      trackingWindowHours: $('f_windowHours').value,
      workdays: pickedDays()
    };
  }

  function openAddEmployee() {
    modal('<h3>Add an employee</h3>'
      + '<p class="sub">This creates their secret code. They cannot register without it.</p>'
      + '<div class="row">'
      + '<div class="field"><label>Full name</label><input type="text" id="f_name" placeholder="Faisal Munawar"></div>'
      + '<div class="field"><label>Work email</label><input type="email" id="f_email" placeholder="name@company.com"></div>'
      + '</div>'
      + '<div class="field"><label>What they do</label><input type="text" id="f_role" placeholder="Graphic Designer"></div>'
      + scheduleFields({})
      + '<div class="alert hidden" id="m_err"></div>'
      + '<div class="modal-actions">'
      + '<button class="btn btn-ghost" onclick="ffCloseModal()">Cancel</button>'
      + '<button class="btn btn-primary" id="m_save">Add employee</button>'
      + '</div>');

    $('m_save').addEventListener('click', function () {
      var btn = this;
      btn.disabled = true; btn.textContent = 'Adding…';
      var data = Object.assign({
        name: $('f_name').value, email: $('f_email').value, role: $('f_role').value
      }, readScheduleFields());

      call('addEmployee', { data: data }).then(function (res) {
        var r = res.result;
        modal('<h3>' + esc(r.name) + ' added</h3>'
          + '<p class="sub">Give them the installer and this code. It works on one PC only.</p>'
          + '<div class="code-box">' + esc(r.code) + '</div>'
          + '<div class="modal-actions">'
          + '<button class="btn btn-ghost" id="m_copy">Copy code</button>'
          + '<button class="btn btn-primary" onclick="ffCloseModal()">Done</button></div>');
        $('m_copy').addEventListener('click', function () {
          navigator.clipboard.writeText(r.code).then(function () { $('m_copy').textContent = 'Copied'; });
        });
        load();
      }).catch(function (err) {
        var e = $('m_err'); e.textContent = err.message; e.classList.remove('hidden');
        btn.disabled = false; btn.textContent = 'Add employee';
      });
    });
  }

  function openEditEmployee(emp) {
    modal('<h3>' + esc(emp.name) + '</h3>'
      + '<p class="sub">' + esc(emp.id) + ' · ' + esc(emp.email) + '</p>'
      + '<div class="field"><label>What they do</label><input type="text" id="f_role" value="' + esc(emp.role) + '"></div>'
      + scheduleFields(emp)
      + '<div class="alert hidden" id="m_err"></div>'
      + '<div class="modal-actions" style="justify-content:space-between">'
      + '<div>'
      + (emp.status === 'Revoked'
        ? '<button class="btn btn-ghost btn-sm" id="m_reactivate">Re-enable</button> '
        : '<button class="btn btn-ghost btn-sm" id="m_revoke">Pause access</button> ')
      + '<button class="btn btn-ghost btn-sm" id="m_reset">Move to new PC</button> '
      + '<button class="btn btn-danger btn-sm" id="m_delete">Delete</button>'
      + '</div>'
      + '<div><button class="btn btn-ghost" onclick="ffCloseModal()">Cancel</button> '
      + '<button class="btn btn-primary" id="m_save">Save</button></div>'
      + '</div>');

    function act(what, extra, confirmText) {
      if (confirmText && !confirm(confirmText)) return;
      call(what, extra).then(function () {
        closeModal();
        load();
        if (what === 'deleteEmployee') { switchView('team'); state.openEmployee = null; }
        else loadEmployee(emp.id, true);
      }).catch(function (err) {
        var e = $('m_err'); e.textContent = err.message; e.classList.remove('hidden');
      });
    }

    $('m_save').addEventListener('click', function () {
      var btn = this;
      btn.disabled = true; btn.textContent = 'Saving…';
      var data = Object.assign({ id: emp.id, name: emp.name, role: $('f_role').value }, readScheduleFields());
      call('saveEmployee', { data: data }).then(function () {
        closeModal(); load(); loadEmployee(emp.id, true);
      }).catch(function (err) {
        var e = $('m_err'); e.textContent = err.message; e.classList.remove('hidden');
        btn.disabled = false; btn.textContent = 'Save';
      });
    });

    if ($('m_revoke')) $('m_revoke').addEventListener('click', function () {
      act('revoke', { employeeId: emp.id }, 'Pause ' + emp.name + "? Their app stops counting within a few minutes.");
    });
    if ($('m_reactivate')) $('m_reactivate').addEventListener('click', function () {
      act('reactivate', { employeeId: emp.id });
    });
    $('m_reset').addEventListener('click', function () {
      act('resetDevice', { employeeId: emp.id },
        'Let ' + emp.name + ' register again on a different PC with the same code?');
    });
    $('m_delete').addEventListener('click', function () {
      act('deleteEmployee', { employeeId: emp.id },
        'Remove ' + emp.name + ' completely?\n\nTheir app stops working. Their recorded hours are kept in a tab renamed "LEFT ...".');
    });
  }

  function openCodeModal(emp) {
    modal('<h3>Secret code</h3>'
      + '<p class="sub">' + esc(emp.name) + ' · works on one PC only</p>'
      + '<div class="code-box">' + esc(emp.code) + '</div>'
      + '<p class="sub">' + (emp.device
        ? 'Currently registered on: ' + esc(emp.device)
        : 'Not registered on any PC yet.') + '</p>'
      + '<div class="modal-actions">'
      + '<button class="btn btn-ghost" id="m_copy">Copy</button>'
      + '<button class="btn btn-primary" onclick="ffCloseModal()">Close</button></div>');
    $('m_copy').addEventListener('click', function () {
      navigator.clipboard.writeText(emp.code).then(function () { $('m_copy').textContent = 'Copied'; });
    });
  }

  function openAddTask() {
    var options = state.employees.map(function (e) {
      return '<option value="' + esc(e.name) + '">' + esc(e.name) + ' (' + esc(e.id) + ')</option>';
    }).join('');

    modal('<h3>Add a task</h3>'
      + '<p class="sub">It appears on their dashboard within five minutes.</p>'
      + '<div class="field"><label>Who is it for</label><select id="f_assignee">' + options + '</select></div>'
      + '<div class="field"><label>Title</label><input type="text" id="f_title" placeholder="Fix the checkout bug"></div>'
      + '<div class="field"><label>Details</label><textarea id="f_notes"></textarea></div>'
      + '<div class="row">'
      + '<div class="field"><label>Due date</label><input type="date" id="f_due"></div>'
      + '<div class="field"><label>Priority</label><select id="f_priority">'
      + '<option>Normal</option><option>High</option><option>Low</option></select></div>'
      + '</div>'
      + '<div class="alert hidden" id="m_err"></div>'
      + '<div class="modal-actions">'
      + '<button class="btn btn-ghost" onclick="ffCloseModal()">Cancel</button>'
      + '<button class="btn btn-primary" id="m_save">Add task</button></div>');

    $('m_save').addEventListener('click', function () {
      var btn = this;
      btn.disabled = true; btn.textContent = 'Adding…';
      call('addTask', {
        data: {
          assignee: $('f_assignee').value, title: $('f_title').value,
          notes: $('f_notes').value, due: $('f_due').value, priority: $('f_priority').value
        }
      }).then(function () { closeModal(); load(); })
        .catch(function (err) {
          var e = $('m_err'); e.textContent = err.message; e.classList.remove('hidden');
          btn.disabled = false; btn.textContent = 'Add task';
        });
    });
  }

  // --------------------------------------------------------------- startup
  (function resume() {
    var saved = null;
    try { saved = sessionStorage.getItem('ff-pw'); } catch (e) { /* private mode */ }
    if (!saved) return;
    state.password = saved;
    call('login').then(function (data) {
      state.role = data.role;
      $('companyName').textContent = data.company || 'FocusFlow';
      startApp();
    }).catch(function () {
      state.password = null;
      try { sessionStorage.removeItem('ff-pw'); } catch (e) { /* ignore */ }
    });
  })();
})();
