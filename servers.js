/* =========================================================================
   SERVER CONTROL  ·  move the whole site to another server when one fills up
   -------------------------------------------------------------------------
   The site already spreads chat over five message servers and switches the
   chat server when one hits its daily limit. Account data (profiles, coins,
   settings, events, duels) lived on a single project, so when that project
   ran out of reads or writes the whole site stopped working.

   This module gives that data layer a switch:
     - every backend project is listed with a live health probe,
     - one click moves the site's data to another server (accounts and
       settings are copied across first, then the page reloads onto it),
     - the switch can be announced to everyone, and other devices get a
       one-click "follow" banner,
     - if the active server starts rejecting work, an automatic countdown
       offers to move the site before users see a broken page.

   What does NOT move: sign-in. Firebase accounts belong to the account
   project, so a password still authenticates there. Everything else -
   profiles, fishcoins, ranks, settings, events, duels, boot state - follows
   the data switch. Chat keeps its own five servers and its own selector.
   ========================================================================= */
(function () {
    'use strict';
    if (window.Sp1derServers && window.Sp1derServers.installed) return;

    var VERSION = '1.0.0';
    var LS_DATA = 'sp1der_data_server';
    var LS_AUTO = 'sp1der_server_auto';
    var LS_HEALTH = 'sp1der_server_health_v1';
    var LS_OK = 'sp1der_data_server_ok';
    var LS_FOLLOW_SKIP = 'sp1der_server_follow_skip';
    var BROADCAST = ['system', 'serverControl'];
    var COPY_DEFAULT = ['users', 'presence', 'tierRoster', 'tierClaims', 'globalNotifs', 'system', 'eventConfig', 'communityEvents', 'communityBallots', 'apps', 'clips', 'creditRequests', 'creditOrders', 'duels'];
    var MAX_DOCS = 800;
    var MY_MAX = 300;
    /* what travels with a single person: their own records, plus the small shared
       config that makes events and apps still appear on the new server */
    var MY_READS = [
        { name: 'users', build: function (d, uid) { return d.collection('users').doc(uid); } },
        { name: 'presence', build: function (d, uid) { return d.collection('presence').doc(uid); } },
        { name: 'notifications', build: function (d, uid) { return d.collection('notifications').where('uid', '==', uid).limit(MY_MAX); } },
        { name: 'clips', build: function (d, uid) { return d.collection('clips').where('uploaderUid', '==', uid).limit(MY_MAX); } },
        { name: 'creditRequests', build: function (d, uid) { return d.collection('creditRequests').where('uid', '==', uid).limit(MY_MAX); } },
        { name: 'creditOrders', build: function (d, uid) { return d.collection('creditOrders').where('uid', '==', uid).limit(MY_MAX); } },
        { name: 'duels', build: function (d, uid) { return d.collection('duels').where('host.uid', '==', uid).limit(MY_MAX); } },
        { name: 'duels', build: function (d, uid) { return d.collection('duels').where('guest.uid', '==', uid).limit(MY_MAX); } }
    ];
    var MY_CONFIG = ['eventConfig', 'apps'];
    var PROBE_MS = 9000;
    var HEALTH_TTL = 10 * 60 * 1000; /* a stored result is a hint, not a verdict */
    var BEAT_MS = 180000;
    var AUTO_SECONDS = 12;

    function $(id) { return document.getElementById(id); }
    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }
    function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function lsGet(k, d) { try { var v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } }
    function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
    function toast(msg) {
        try { if (typeof window.toast === 'function') window.toast(msg); } catch (e) {}
        try {
            var t = $('toast');
            if (t) { t.textContent = msg; t.classList.add('show'); clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove('show'); }, 3600); }
        } catch (e) {}
    }
    function nowMs() { return Date.now(); }
    function withTimeout(p, ms) {
        return new Promise(function (resolve, reject) {
            var done = false;
            var t = setTimeout(function () { if (!done) { done = true; reject(Object.assign(new Error('timeout'), { code: 'deadline-exceeded' })); } }, ms);
            Promise.resolve(p).then(function (v) { if (!done) { done = true; clearTimeout(t); resolve(v); } },
                function (e) { if (!done) { done = true; clearTimeout(t); reject(e); } });
        });
    }

    /* ---------- who am I allowed to talk to ---------- */
    function appDb() { try { return firebase.firestore(); } catch (e) { return null; } }
    function primaryDb() {
        try { if (window.Sp1derDataServer && window.Sp1derDataServer.primary) return window.Sp1derDataServer.primary; } catch (e) {}
        return appDb();
    }
    function activeId() {
        try { if (window.Sp1derDataServer && window.Sp1derDataServer.id) return window.Sp1derDataServer.id; } catch (e) {}
        return lsGet(LS_DATA, 'main') || 'main';
    }
    function activeDb() {
        try { if (window.Sp1derDataServer && window.Sp1derDataServer.db) return window.Sp1derDataServer.db; } catch (e) {}
        return primaryDb();
    }

    function registry() {
        var out = [];
        function push(id, name, project, kind, note) {
            if (!project) return;
            out.push({ id: id, name: name, project: project, kind: kind, note: note });
        }
        try {
            var cfg = (typeof firebaseConfig !== 'undefined') ? firebaseConfig : null;
            if (cfg) push('main', 'Account server', cfg.projectId, 'data', 'Sign-in and the first copy of every account live here.');
        } catch (e) {}
        try {
            if (typeof REGISTRATION_CONFIG !== 'undefined') push('reg', 'Registration server', REGISTRATION_CONFIG.projectId, 'data', 'Conversation routing and registration.');
        } catch (e) {}
        try {
            if (typeof MSG_DB_CONFIGS !== 'undefined') {
                MSG_DB_CONFIGS.forEach(function (c, i) {
                    push('msg' + (i + 1), 'Message server ' + (i + 1), c.projectId, 'chat', 'Chat messages, typing and receipts.');
                });
            }
        } catch (e) {}
        return out;
    }

    function dbFor(id) {
        if (!id || id === 'main') return primaryDb();
        try {
            if (id === 'reg') return firebase.app('regSnippet').firestore();
            var m = /^msg([1-5])$/.exec(id);
            if (m && typeof msgDbs !== 'undefined' && msgDbs[+m[1] - 1]) return msgDbs[+m[1] - 1];
            var app = firebase.apps.filter(function (a) { return a.name === 'dataServer_' + id; })[0];
            if (app) return app.firestore();
        } catch (e) {}
        return null;
    }

    function entryFor(id) {
        var list = registry();
        for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
        return { id: id, name: id, project: '', kind: 'data', note: '' };
    }
    function labelFor(id) { return entryFor(id).name; }

    /* owner, developer, the Aegis/prime account and the fixed owner emails may move
       the whole site. Everyone else may move only their own data. */
    var STAFF_ROLES = { owner: 1, developer: 1, dev: 1, administrator: 1, admin: 1, aegis: 1, 'aegis-prime': 1, prime: 1 };
    var STAFF_EMAILS = ['sp1der@sp1der.com', 'sp1der-prime@sp1der.com', 'allison.bennett2@outlook.com', 'redfish@arcanestaff.net', 'sbw7711@edmondschools.net'];
    function myEmail() { try { return String((currentUser && currentUser.email) || '').toLowerCase(); } catch (e) { return ''; } }
    function myUid() { try { return String((currentUser && currentUser.uid) || ''); } catch (e) { return ''; } }
    function myRole() {
        var r = '';
        try { r = String((userProfile && (userProfile.role || userProfile.originalRole)) || '').toLowerCase(); } catch (e) { r = ''; }
        if (!r) { try { r = String((window.userProfile && (window.userProfile.role || window.userProfile.originalRole)) || '').toLowerCase(); } catch (e) { r = ''; } }
        if (!r) { try { if (typeof getRole === 'function') r = String(getRole() || '').toLowerCase(); } catch (e) { r = ''; } }
        return r;
    }
    function isStaff() {
        try { if (isPrimeConsole()) return true; } catch (e) {}
        try { if (window.isAegisUser && window.isAegisUser()) return true; } catch (e) {}
        if (STAFF_ROLES[myRole()]) return true;
        try { if (window.isOwnerEmail && currentUser && window.isOwnerEmail(currentUser.email)) return true; } catch (e) {}
        return STAFF_EMAILS.indexOf(myEmail()) !== -1;
    }

    /* ---------- health memory ---------- */
    var health = (function () {
        try { var raw = lsGet(LS_HEALTH, ''); if (raw) return JSON.parse(raw) || {}; } catch (e) {}
        return {};
    })();
    function saveHealth() { try { lsSet(LS_HEALTH, JSON.stringify(health)); } catch (e) {} }
    function classify(err) {
        var code = String((err && err.code) || '').toLowerCase();
        if (/resource-exhausted|quota/.test(code)) return 'full';
        if (/permission-denied/.test(code)) return 'denied';
        if (/unavailable|deadline|network|offline/.test(code)) return 'offline';
        if (/unauthenticated/.test(code)) return 'denied';
        return 'error';
    }
    function mark(id, state, code) {
        health[id] = { state: state, code: code || '', at: nowMs() };
        saveHealth(); paintPill(); paintPanelList();
    }
    function stateOf(id) {
        var h = health[id];
        if (h && h.at && nowMs() - h.at > HEALTH_TTL) { delete health[id]; h = null; saveHealth(); }
        if (!h) return id === activeId() ? 'ok' : 'unknown';
        if (h.state === 'denied') return 'restricted';
        if (h.state === 'ok') return 'ok';
        /* a bad state from yesterday's quota day is not today's problem */
        try {
            var day = function (t) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date(t)); };
            if (day(h.at) !== day(nowMs()) && h.state === 'full') return 'unknown';
        } catch (e) {}
        if (nowMs() - h.at > 30 * 60000 && h.state !== 'denied') return 'unknown';
        return h.state;
    }
    var STATE_TEXT = { ok: 'Ready', slow: 'Answering slowly', full: 'At its daily limit', restricted: 'Signed-in rules needed', denied: 'Signed-in rules needed', offline: 'No answer', error: 'Erroring', unknown: 'Not tested yet' };
    var STATE_CLASS = { ok: 'ok', slow: 'warn', full: 'bad', restricted: 'warn', denied: 'warn', offline: 'warn', error: 'warn', unknown: 'idle' };
    var STATE_BAD = { full: 1 };

    /* ---------- probing ----------
       A server is only "failed" when it really is. The check reads exactly what
       the app reads at boot - this account's profile document - and falls back
       to other reads before calling anything broken. A single refused read on a
       collection this browser may not touch (system state, admin lists) used to
       paint every server red, which was wrong. */
    function probeOnce(d) {
        var t0 = nowMs();
        var uid = '';
        try { uid = (typeof currentUser !== 'undefined' && currentUser && currentUser.uid) || ''; } catch (e) { uid = ''; }
        var steps = [];
        if (uid) steps.push(function () { return withTimeout(d.collection('users').doc(uid).get({ source: 'server' }), 7000); });
        steps.push(function () { return withTimeout(d.collection('users').limit(1).get({ source: 'server' }), 7000); });
        steps.push(function () { return withTimeout(d.collection(BROADCAST[0]).doc(BROADCAST[1]).get({ source: 'server' }), 7000); });
        var result = { state: 'offline', ms: 0, code: '' };
        var chain = Promise.resolve(false);
        steps.forEach(function (step) {
            chain = chain.then(function (done) {
                if (done) return true;
                return step().then(function () {
                    result.state = 'ok';
                    result.ms = nowMs() - t0;
                    return true;
                }, function (e) {
                    var st = classify(e);
                    result.code = String((e && e.code) || (e && e.message) || '');
                    if (st === 'full') { result.state = 'full'; result.ms = nowMs() - t0; return true; }
                    if (st === 'offline') { if (result.state !== 'restricted') result.state = 'offline'; return false; }
                    /* permission-denied or anything else: try the next read */
                    if (result.state !== 'full') result.state = 'restricted';
                    return false;
                });
            });
        });
        return chain.then(function () {
            if (result.state === 'ok') {
                var ms = result.ms;
                if (ms > 2500) result.state = 'slow';
            }
            if (result.state === 'ok' || result.state === 'slow') result.code = '';
            return result;
        });
    }

    var inflight = {};
    function probe(id) {
        /* one probe per server at a time - the panel, the beat and the pill all
           ask for the same health and used to stack up during a slow spell */
        if (inflight[id]) return inflight[id];
        var p = probeReal(id);
        inflight[id] = p;
        p.then(function () { delete inflight[id]; }, function () { delete inflight[id]; });
        return p;
    }
    function probeReal(id) {
        var d = dbFor(id);
        if (!d) return Promise.resolve({ state: 'offline', ms: 0 });
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            health[id] = { state: 'offline', code: 'device offline', at: nowMs(), ms: 0 };
            saveHealth();
            return Promise.resolve({ state: 'offline', ms: 0 });
        }
        return probeOnce(d).then(function (r) {
            /* one retry before we blame the server - a dropped request happens */
            if (r.state !== 'ok' && r.state !== 'full') {
                return new Promise(function (res) { setTimeout(res, 500); })
                    .then(function () { return probeOnce(d); })
                    .then(function (r2) { return r2.state === 'ok' ? r2 : (r.state === 'restricted' ? r : r2); });
            }
            return r;
        }).then(function (r) {
            health[id] = { state: r.state, code: r.code || '', at: nowMs(), ms: r.ms || 0 };
            if (r.state === 'full') health[id].at = nowMs() - (HEALTH_TTL - 60000); /* re-check in a minute */
            saveHealth();
            return r;
        });
    }

    /* one at a time: seven parallel forced reads on seven projects is what made
       the page feel sticky while the panel was open */
    function probeAll() {
        var list = registry().filter(function (s) { return s.kind === 'data'; });
        var i = 0;
        return new Promise(function (resolve) {
            function step() {
                if (i >= list.length) { paintPanelList(); paintPill(); return resolve(); }
                var s = list[i++];
                probe(s.id).then(function () {
                    paintPanelList();
                    setTimeout(step, 120);
                });
            }
            step();
        });
    }

    /* ---------- copying data across ---------- */
    function copyData(fromId, toId, onLog) {
        var from = dbFor(fromId), to = dbFor(toId);
        var log = onLog || function () {};
        if (!from || !to) return Promise.reject(new Error('Those servers are not available.'));
        var done = 0, skipped = [];
        var chain = Promise.resolve();
        COPY_DEFAULT.forEach(function (name) {
            chain = chain.then(function () {
                return withTimeout(from.collection(name).limit(MAX_DOCS).get(), 15000)
                    .then(function (snap) {
                        var docs = snap.docs || [];
                        if (!docs.length) return;
                        log('Copying ' + name + ' (' + docs.length + ')');
                        var chunks = [];
                        for (var i = 0; i < docs.length; i += 400) chunks.push(docs.slice(i, i + 400));
                        return chunks.reduce(function (p, chunk) {
                            return p.then(function () {
                                var batch = to.batch();
                                chunk.forEach(function (doc) { batch.set(to.collection(name).doc(doc.id), doc.data(), { merge: true }); });
                                return withTimeout(batch.commit(), 20000).then(function () { done += chunk.length; }, function (e) {
                                    skipped.push(name + ' (' + String((e && e.code) || 'write failed') + ')');
                                });
                            });
                        }, Promise.resolve());
                    }, function (e) {
                        skipped.push(name + ' (' + String((e && e.code) || 'read failed') + ')');
                    });
            });
        });
        return chain.then(function () {
            if (skipped.length) log('Could not copy: ' + skipped.join(', '));
            return { copied: done, skipped: skipped };
        });
    }

    function codeOf(e) { return String((e && (e.code || e.message)) || 'failed'); }

    /* write one read result into the target project, in batches of 400 */
    function writeDocs(to, name, docs, log) {
        if (!docs.length) return Promise.resolve(0);
        var chunks = [];
        for (var i = 0; i < docs.length; i += 400) chunks.push(docs.slice(i, i + 400));
        return chunks.reduce(function (p, chunk) {
            return p.then(function () {
                var batch = to.batch();
                chunk.forEach(function (doc) { batch.set(to.collection(name).doc(doc.id), doc.data(), { merge: true }); });
                return withTimeout(batch.commit(), 20000).then(function () { return chunk.length; }, function () { return 0; });
            });
        }, Promise.resolve(0));
    }

    /* a personal move: this account's documents only, so a normal user never needs
       permission to touch anybody else's data */
    function copyMine(fromId, toId, onLog) {
        var from = dbFor(fromId), to = dbFor(toId), log = onLog || function () {};
        if (!from || !to) return Promise.reject(new Error('Those servers are not available.'));
        var uid = myUid();
        if (!uid) return Promise.reject(new Error('Sign in before moving your data.'));
        var done = 0, skipped = [];
        var chain = Promise.resolve();
        MY_READS.forEach(function (q) {
            chain = chain.then(function () {
                var ref;
                try { ref = q.build(from, uid); } catch (e) { skipped.push(q.name); return; }
                return withTimeout(ref.get(), 15000).then(function (snap) {
                    var docs = snap.docs || (snap && snap.exists ? [snap] : []);
                    if (!docs.length) return;
                    log('Copying your ' + q.name + ' (' + docs.length + ')');
                    return writeDocs(to, q.name, docs, log).then(function (n) {
                        done += n;
                        if (n < docs.length) skipped.push(q.name + ' (locked)');
                    });
                }, function (e) { skipped.push(q.name + ' (' + codeOf(e) + ')'); });
            });
        });
        MY_CONFIG.forEach(function (name) {
            chain = chain.then(function () {
                return withTimeout(from.collection(name).limit(60).get(), 12000).then(function (snap) {
                    var docs = snap.docs || [];
                    if (!docs.length) return;
                    return writeDocs(to, name, docs, log).then(function (n) { done += n; }, function () {});
                }, function () { /* shared config is optional for a personal move */ });
            });
        });
        return chain.then(function () {
            if (skipped.length) log('Not copied: ' + skipped.join(', '));
            return { copied: done, skipped: skipped };
        });
    }

    /* ---------- switching ---------- */
    var busy = false;
    function switchData(id, opts) {
        opts = opts || {};
        if (busy) { toast('A server move is already running.'); return Promise.resolve(false); }
        if (!dbFor(id)) { toast('That server is not available in this build.'); return Promise.resolve(false); }
        if (id === activeId() && !opts.force) { toast('The site is already on ' + labelFor(id) + '.'); return Promise.resolve(false); }
        busy = true;
        showProgress(true, 'Checking ' + labelFor(id) + '…');
        logLine('Probe ' + labelFor(id));
        return probe(id).then(function (r) {
            if (r.state === 'restricted') logLine('This browser may not read ' + labelFor(id) + ' directly; the copy will show.');
            if (r.state !== 'ok' && r.state !== 'slow' && r.state !== 'restricted' && !opts.force) {
                var go = false;
                try {
                    go = window.confirm(labelFor(id) + ' did not answer its test (' + (STATE_TEXT[r.state] || r.state) + ').\n\nMove the site there anyway? Do this only if you know the server is fine.');
                } catch (e) { go = false; }
                if (!go) {
                    showProgress(false);
                    busy = false;
                    paintPanelList();
                    toast(labelFor(id) + ' cannot take the site right now (' + (STATE_TEXT[r.state] || r.state) + '). Pick another server.');
                    return false;
                }
                opts.force = true;
            }
            if (opts.copy === false) {
                logLine('Skipping the copy — moving without it.');
                return finalize(id, opts);
            }
            if (opts.mine) {
                logLine('Copying your data…');
                /* v5.5.4: read the ACCOUNT SERVER's copy, never a half-populated server that
                   may only hold reset profiles. */
                return copyMine('main', id, logLine).then(function (res) {
                    logLine('Copied ' + res.copied + ' of your document(s).');
                    return confirmTarget(id, opts, res);
                });
            }
            logLine('Copying accounts and settings…');
            /* v5.5.4: a whole-site move reads the account server, the only authoritative
                   copy. Reading the current server could push blank profiles onto a
                   healthy one. */
            return copyData('main', id, logLine).then(function (res) {
                logLine('Copied ' + res.copied + ' document(s).');
                if (res.skipped.length) logLine('Partial: ' + res.skipped.join(', '));
                return confirmTarget(id, opts, res);
            });
        }).catch(function (e) {
            showProgress(false);
            busy = false;
            toast('Move failed: ' + String((e && e.message) || e));
            logLine('Failed: ' + String((e && e.message) || e));
            return false;
        });
    }

    /* Reading the copy back is what keeps a failed move from stranding somebody on
       an empty project. Nothing switches unless the documents are really there. */
    function confirmTarget(id, opts, res) {
        var uid = myUid();
        var target = dbFor(id);
        if (!target) { return abortMove('That server is not available in this build.'); }
        if (!res || !res.copied) {
            return abortMove('Nothing could be copied, so the site stayed on ' + labelFor(activeId()) + '. Check the connection and try again.');
        }
        var check = uid ? target.collection('users').doc(uid).get({ source: 'server' }) : Promise.resolve(null);
        return withTimeout(check, 12000).then(function (snap) {
            if (uid && (!snap || !snap.exists)) {
                return abortMove('Your profile did not arrive on ' + labelFor(id) + ', so the site stayed on ' + labelFor(activeId()) + '. Nothing was lost.');
            }
            return finalize(id, opts);
        }, function () {
            return abortMove('Could not read back the copy on ' + labelFor(id) + ', so the site stayed on ' + labelFor(activeId()) + '. Nothing was lost.');
        });
    }

    function abortMove(message) {
        showProgress(false);
        busy = false;
        logLine(message);
        toast(message);
        paintPanelList();
        paintPill();
        return false;
    }

    function finalize(id, opts) {
        /* remember the choice for this device, and announce it for everyone else */
        lsSet(LS_DATA, id);
        lsSet(LS_OK, id); /* proof for the next load that a move really finished here */
        try { if (window.Sp1derDataServer) { window.Sp1derDataServer.id = id; } } catch (e) {}
        var target = dbFor(id);
        try {
            if (target && !opts.mine) {
                target.collection(BROADCAST[0]).doc(BROADCAST[1]).set({
                    dataServer: id,
                    dataServerName: labelFor(id),
                    by: (function () { try { return (typeof currentUser !== 'undefined' && currentUser && currentUser.email) || 'staff'; } catch (e) { return 'staff'; } })(),
                    at: nowMs()
                }, { merge: true }).catch(function () {});
            }
        } catch (e) {}
        logLine((opts.mine ? 'Your data is now on ' : 'Site data is now on ') + labelFor(id) + '.');
        showProgress(true, 'Reloading onto ' + labelFor(id) + '…');
        busy = false;
        setTimeout(function () { try { location.reload(); } catch (e) {} }, opts && opts.auto ? 600 : 1100);
        return true;
    }

    /* one button that always works: put this device back on the account server */
    function rescue() {
        var from = activeId();
        if (from === 'main') { toast('You are already on the account server.'); return Promise.resolve(false); }
        busy = false;
        lsSet(LS_DATA, 'main');
        lsSet(LS_OK, 'main');
        try { if (window.Sp1derDataServer) { window.Sp1derDataServer.id = 'main'; } } catch (e) {}
        logLine('Back to the account server.');
        showProgress(true, 'Back to the account server…');
        setTimeout(function () { try { location.reload(); } catch (e) {} }, 500);
        return Promise.resolve(true);
    }

    /* If this device was left on a server that never received the profile, come
       home on its own. It only fires when the account server still has the
       profile, so nothing is invented and it cannot loop. */
    function selfHeal() {
        var id = activeId();
        if (id === 'main') return;
        var d = dbFor(id);
        if (!d) { rescue(); return; }
        var key = 'sp1der_healed_' + id;
        try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, '1'); } catch (e) {}
        try {
            firebase.auth().onAuthStateChanged(function (u) {
                if (!u) return;
                withTimeout(d.collection('users').doc(u.uid).get({ source: 'server' }), 9000)
                    .then(function (snap) {
                        if (snap && snap.exists) return;
                        withTimeout(dbFor('main').collection('users').doc(u.uid).get({ source: 'server' }), 9000)
                            .then(function (ms) {
                                if (ms && ms.exists) {
                                    logLine('This device was on ' + labelFor(id) + ' without your profile. Going back to the account server.');
                                    lsSet(LS_DATA, 'main');
                                    setTimeout(function () { try { location.reload(); } catch (e) {} }, 400);
                                }
                            }).catch(function () {});
                    }).catch(function () {});
            });
        } catch (e) {}
    }

    function switchChat(i) {
        try {
            if (typeof window.switchChatDatabase === 'function') { window.switchChatDatabase(i); return; }
            if (typeof switchChatDatabase === 'function') { switchChatDatabase(i); }
        } catch (e) { toast('Could not switch the chat server.'); }
    }

    /* ---------- automatic move when the active server fills up ---------- */
    var autoTimer = null;
    function autoEnabled() { return lsGet(LS_AUTO, '1') !== '0'; }
    function candidates() {
        return registry().filter(function (s) { return s.kind === 'data' && s.id !== activeId(); });
    }
    function pickNext() {
        var list = candidates();
        for (var i = 0; i < list.length; i++) { var st = stateOf(list[i].id); if (st !== 'full' && st !== 'denied' && st !== 'offline') return list[i].id; }
        return null;
    }
    function maybeAutoMove(code) {
        if (!autoEnabled() || busy || autoTimer) return;
        var cur = activeId();
        if (code) mark(cur, classify({ code: code }), code);
        var st = stateOf(cur);
        /* only a real limit moves the site. A dropped connection or a rules
           problem is not fixed by moving, so those just show the banner. */
        if (st !== 'full') {
            if (st === 'offline') banner('The account server is not answering. Server Control can move the site once it does.', { label: 'Open', fn: function () { banner(null); open(); } });
            return;
        }
        var next = pickNext();
        if (!next) { banner('Every server looks maxed out right now. A move starts automatically as soon as one recovers.', null); return; }
        var left = AUTO_SECONDS;
        var paint = function () {
            banner('The server you are on is ' + (STATE_TEXT[stateOf(cur)] || 'failing').toLowerCase() + '. Moving ' + (isStaff() ? 'the whole site' : 'your data') + ' to ' + labelFor(next) + ' in ' + left + 's.', { label: 'Cancel', fn: function () { stopAuto(); banner(null); toast('Staying on ' + labelFor(cur) + '.'); } });
        };
        paint();
        autoTimer = setInterval(function () {
            left--;
            if (left <= 0) { stopAuto(); banner(null); toast('Moving the site to ' + labelFor(next) + '…'); switchData(next, { auto: true }); }
            else paint();
        }, 1000);
    }
    function stopAuto() { if (autoTimer) { clearInterval(autoTimer); autoTimer = null; } }

    /* ---------- banner + pill ---------- */
    function banner(text, action) {
        var b = $('srvBanner');
        if (!text) { if (b) b.style.display = 'none'; return; }
        if (!b) {
            b = el('div', 'srv-banner'); b.id = 'srvBanner';
            b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:22px;z-index:99998;display:flex;gap:12px;align-items:center;' +
                'background:#151024;border:1px solid #5a3fa8;border-radius:12px;padding:12px 16px;color:#f4eeff;font:600 13px/1.4 system-ui,sans-serif;' +
                'box-shadow:0 14px 44px rgba(0,0,0,.55);max-width:min(680px,92vw);';
            document.body.appendChild(b);
        }
        b.textContent = '';
        var span = el('span', '', text); span.style.flex = '1';
        b.appendChild(span);
        if (action && action.label) {
            var btn = el('button', '', action.label);
            btn.style.cssText = 'background:#a020f0;border:none;color:#fff;font:700 12px system-ui,sans-serif;padding:7px 14px;border-radius:8px;cursor:pointer;';
            btn.onclick = action.fn;
            b.appendChild(btn);
        }
        b.style.display = 'flex';
    }

    function pillHost() {
        var bar = document.querySelector('.topbar');
        if (!bar) return null;
        return bar.querySelector('#updateProgressBtn') || bar.querySelector('.topbar-spacer');
    }
    function paintPill() {
        var host = pillHost(); if (!host) return;
        var p = $('srvPill');
        if (!p) {
            p = el('button', 'topbar-btn'); p.id = 'srvPill'; p.type = 'button';
            p.title = 'Server status — open Server Control';
            p.style.cssText = 'gap:6px;font-size:11px;font-weight:700;';
            p.onclick = function () { open(); };
            if (host.id === 'updateProgressBtn') host.parentNode.insertBefore(p, host);
            else host.parentNode.insertBefore(p, host.nextSibling);
        }
        var id = activeId(), st = stateOf(id);
        p.innerHTML = '<span class="srv-dot ' + (STATE_CLASS[st] || 'idle') + '"></span>' +
            '<span>' + esc(labelFor(id).replace('Account server', 'Site data')) + '</span>';
        p.setAttribute('data-state', st);
    }

    /* ---------- panel ---------- */
    function styles() {
        if ($('srvStyles')) return;
        var s = document.createElement('style'); s.id = 'srvStyles';
        s.textContent = [
            '.srv-hero{display:flex;gap:16px;flex-wrap:wrap;align-items:center;justify-content:space-between;background:linear-gradient(135deg,rgba(160,32,240,.16),rgba(0,212,255,.08));border:1px solid var(--border);border-radius:var(--radius-lg);padding:16px 18px;margin-bottom:14px;}',
            '.srv-hero h2{margin:0;font-size:1.2rem;}',
            '.srv-sub{font-size:.78rem;color:var(--text-dim);margin-top:3px;max-width:62ch;line-height:1.5;}',
            '.srv-dot{width:9px;height:9px;border-radius:50%;display:inline-block;flex:none;background:#6f6590;}',
            '.srv-dot.ok{background:#28e0a0;box-shadow:0 0 8px rgba(40,224,160,.7);}',
            '.srv-dot.bad{background:#ff4444;box-shadow:0 0 8px rgba(255,68,68,.7);}',
            '.srv-dot.warn{background:#ffb020;box-shadow:0 0 8px rgba(255,176,32,.6);}',
            '.srv-dot.idle{background:#6f6590;}',
            '.srv-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px;}',
            '.srv-card{background:var(--bg-1);border:1px solid var(--border);border-radius:var(--radius-lg);padding:14px;display:flex;flex-direction:column;gap:8px;}',
            '.srv-card.active{border-color:var(--primary);box-shadow:0 0 0 1px rgba(160,32,240,.35) inset;}',
            '.srv-card-head{display:flex;align-items:center;gap:8px;font-weight:800;font-size:.92rem;}',
            '.srv-proj{font-size:.68rem;color:var(--text-faint);font-family:monospace;overflow-wrap:anywhere;}',
            '.srv-note{font-size:.74rem;color:var(--text-dim);line-height:1.45;}',
            '.srv-tags{display:flex;gap:6px;flex-wrap:wrap;}',
            '.srv-tag{font-size:.6rem;font-weight:800;letter-spacing:.6px;text-transform:uppercase;padding:2px 7px;border-radius:999px;border:1px solid var(--border);color:var(--text-dim);}',
            '.srv-tag.site{color:#c79bff;border-color:rgba(160,32,240,.5);}',
            '.srv-tag.chat{color:#7fe3ff;border-color:rgba(0,212,255,.45);}',
            '.srv-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:2px;}',
            '.srv-btn{background:var(--bg-2);border:1px solid var(--border);color:var(--text);border-radius:var(--radius-sm);padding:7px 11px;font:600 .74rem/1 inherit;cursor:pointer;}',
            '.srv-btn:hover:not(:disabled){border-color:var(--primary);}',
            '.srv-btn.primary{background:linear-gradient(135deg,#7c5cff,var(--primary));border:none;color:#fff;}',
            '.srv-btn:disabled{opacity:.45;cursor:not-allowed;}',
            '.srv-progress{display:none;margin-top:14px;background:var(--bg-1);border:1px solid var(--border);border-radius:var(--radius-lg);padding:12px 14px;}',
            '.srv-bar{height:6px;border-radius:999px;background:var(--bg-2);overflow:hidden;margin:8px 0;}',
            '.srv-bar span{display:block;height:100%;width:35%;background:linear-gradient(90deg,#7c5cff,#00d4ff);animation:srvSlide 1.1s linear infinite;}',
            '@keyframes srvSlide{0%{margin-left:-35%}100%{margin-left:100%}}',
            '.srv-log{font:500 .72rem/1.55 ui-monospace,monospace;color:var(--text-dim);max-height:130px;overflow:auto;white-space:pre-wrap;}',
            '.srv-foot{font-size:.72rem;color:var(--text-faint);line-height:1.6;margin-top:14px;}',
            '.srv-toggle{display:flex;align-items:center;gap:8px;font-size:.78rem;color:var(--text-dim);}',
            '.srv-toggle input{width:auto;flex:none;}',
            '.panel[data-srv-overlay="1"]{display:block!important;position:fixed;inset:0;z-index:9995;background:var(--bg,#0b0d12);overflow:auto;padding:18px 18px 40px;}'
        ].join('\n');
        document.head.appendChild(s);
    }

    function panelHost() {
        var p = $('panel-servers');
        if (p) return p;
        var host = $('contentArea') || document.querySelector('.content-area') || document.body;
        p = el('div', 'panel'); p.id = 'panel-servers';
        p.innerHTML = '<div class="panel-scroll">' +
            '<div class="srv-hero">' +
            '<div><h2>Server Control</h2><div class="srv-sub">' + (isStaff()
                ? 'Move the whole site to another server when one fills up, or move just your own data. Whatever is copied goes across before the page switches, so profiles, fishcoins and ranks come with you.'
                : 'Move your own data to another server when the one you are on fills up. Your profile, fishcoins, clips and duels are copied across before the page switches, so you keep everything. The rest of the site stays where the staff put it.') + '</div></div>' +
            '<div class="srv-actions"><button class="srv-btn" id="srvTestAll">Test every server</button><button class="srv-btn" id="srvRefresh">Refresh</button></div>' +
            '</div>' +
            '<div class="srv-grid" id="srvGrid"></div>' +
            '<div class="srv-progress" id="srvProgress"><div id="srvProgressText" style="font-size:.82rem;font-weight:700;"></div><div class="srv-bar"><span></span></div><div class="srv-log" id="srvLog"></div></div>' +
            '<label class="srv-toggle" style="margin-top:14px;"><input type="checkbox" id="srvAuto"' + (autoEnabled() ? ' checked' : '') + '> Move the site automatically when the active server hits its limit</label>' +
            '<div class="srv-foot">Sign-in stays on the account project — passwords cannot move between Firebase projects. Chat keeps its own five message servers and its own selector, so a data move never touches conversations stored on another server. Copies are capped at ' + MAX_DOCS + ' documents per collection.</div>' +
            '</div>';
        host.appendChild(p);
        $('srvTestAll').onclick = function () { logLine('Testing every server…'); probeAll().then(function () { toast('Server test finished.'); }); };
        $('srvRefresh').onclick = function () { paintPanelList(); };
        $('srvAuto').onchange = function () { lsSet(LS_AUTO, this.checked ? '1' : '0'); if (!this.checked) stopAuto(); };
        return p;
    }

    function ago(t) {
        var secs = Math.max(0, Math.round((nowMs() - t) / 1000));
        if (secs < 60) return secs + 's ago';
        if (secs < 3600) return Math.round(secs / 60) + 'm ago';
        return Math.round(secs / 3600) + 'h ago';
    }

    var paintAt = 0;
    function paintPanelList(force) {
        var grid = $('srvGrid'); if (!grid) return;
        if (!force && nowMs() - paintAt < 500) return;
        paintAt = nowMs();
        var list = registry();
        var act = activeId();
        var chatIdx = 0;
        try { chatIdx = (typeof selectedMsgDbIndex === 'number') ? selectedMsgDbIndex : 0; } catch (e) {}
        grid.replaceChildren();
        list.forEach(function (s) {
            var st = stateOf(s.id);
            var card = el('div', 'srv-card' + (s.id === act ? ' active' : ''));
            var head = el('div', 'srv-card-head');
            head.appendChild(el('span', 'srv-dot ' + (STATE_CLASS[st] || 'idle')));
            head.appendChild(el('span', '', s.name));
            card.appendChild(head);
            var tags = el('div', 'srv-tags');
            if (s.kind === 'data') tags.appendChild(el('span', 'srv-tag site', 'site data'));
            tags.appendChild(el('span', 'srv-tag chat', 'chat'));
            if (s.id === act) tags.appendChild(el('span', 'srv-tag', 'active'));
            if (s.kind === 'chat' && s.id === 'msg' + (chatIdx + 1)) tags.appendChild(el('span', 'srv-tag chat', 'chat active'));
            card.appendChild(tags);
            card.appendChild(el('div', 'srv-proj', s.project || ''));
            var hh = health[s.id] || {};
            var note = STATE_TEXT[st] || st;
            if ((st === 'ok' || st === 'slow') && hh.ms) note += ' · ' + hh.ms + ' ms';
            if (hh.at) note += ' · checked ' + ago(hh.at);
            card.appendChild(el('div', 'srv-note', note));
            var acts = el('div', 'srv-actions');
            var staff = isStaff();
            var mineBtn = el('button', 'srv-btn' + (staff ? '' : ' primary'), s.id === act ? 'You are here' : 'Move my data here');
            mineBtn.disabled = s.id === act;
            mineBtn.title = 'Copies your profile, coins, clips, duels and your own records to ' + s.name + ', then this device uses that server.';
            mineBtn.onclick = function () {
                if (!confirm('Move your data to ' + s.name + '?\n\nYour profile, coins, clips, duels and your own records are copied first, then the page reloads onto that server. Everyone else stays where they are.')) return;
                switchData(s.id, { copy: true, mine: true });
            };
            acts.appendChild(mineBtn);
            if (staff && s.kind === 'data') {
                var moveBtn = el('button', 'srv-btn primary', s.id === act ? 'Site is here' : 'Move whole site here');
                moveBtn.disabled = s.id === act;
                moveBtn.title = 'Copies every account, setting, event and clip to ' + s.name + ', then reloads the page there.';
                moveBtn.onclick = function () {
                    if (!confirm('Move the whole site to ' + s.name + '?\n\nAccounts and settings are copied first, then the page reloads onto that server.')) return;
                    switchData(s.id, { copy: true });
                };
                acts.appendChild(moveBtn);
            }
            if (s.kind === 'chat') {
                var chatBtn = el('button', 'srv-btn', s.id === 'msg' + (chatIdx + 1) ? 'Chat is here' : 'Use for chat');
                chatBtn.disabled = s.id === 'msg' + (chatIdx + 1);
                chatBtn.onclick = function () { switchChat(parseInt(s.id.replace('msg', ''), 10) - 1); paintPanelList(); };
                acts.appendChild(chatBtn);
            }
            var testBtn = el('button', 'srv-btn', 'Test');
            testBtn.onclick = function () {
                testBtn.disabled = true; testBtn.textContent = 'Testing…';
                probe(s.id).then(function (r) {
                    toast(s.name + ': ' + (STATE_TEXT[r.state] || r.state));
                    testBtn.disabled = false; testBtn.textContent = 'Test';
                    paintPanelList(); paintPill();
                });
            };
            acts.appendChild(testBtn);
            card.appendChild(acts);
            grid.appendChild(card);
        });
    }

    function showProgress(on, text) {
        var box = $('srvProgress'); if (!box) return;
        box.style.display = on ? 'block' : 'none';
        if (text) { var t = $('srvProgressText'); if (t) t.textContent = text; }
    }
    function logLine(msg) {
        var box = $('srvLog'); if (!box) return;
        var line = el('div', '', msg);
        box.appendChild(line);
        box.scrollTop = box.scrollHeight;
    }

    /* The site keeps its own list of servers it thinks hit their daily limit. When that
       list is wrong, nothing else can send. This clears it and the stored health. */
    function forgetLimits() {
        try { localStorage.removeItem('sp1der_exhausted_writes'); } catch (e) {}
        try { localStorage.removeItem('sp1der_exhausted_reads'); } catch (e) {}
        try { localStorage.removeItem(LS_HEALTH); } catch (e) {}
        try { if (typeof exhaustedDbs !== 'undefined' && exhaustedDbs && exhaustedDbs.clear) exhaustedDbs.clear(); } catch (e) {}
        try { if (typeof readExhaustedDbs !== 'undefined' && readExhaustedDbs && readExhaustedDbs.clear) readExhaustedDbs.clear(); } catch (e) {}
        health = {};
        saveHealth();
        logLine('Forgot the remembered server limits.');
        toast('Remembered limits cleared. Servers will be tested again.');
        probe(activeId());
        paintPanelList(true);
        setTimeout(function () { try { location.reload(); } catch (e) {} }, 700);
    }

    function rescueButton() {
        var hero = document.querySelector('#panel-servers .srv-hero');
        if (!hero || $('srvRescue')) return;
        var b = el('button', 'srv-btn', 'Back to the account server');
        b.id = 'srvRescue';
        b.title = 'Puts this device back on the account server straight away, with no copying.';
        b.onclick = function () {
            if (!confirm('Put this device back on the account server? Nothing is copied, and nothing is deleted.')) return;
            rescue();
        };
        hero.appendChild(b);
        var f = el('button', 'srv-btn', 'Forget remembered limits');
        f.id = 'srvForget';
        f.title = 'Clears the list of servers the site thinks are full, then reloads. Use this when servers read as maxed but are not.';
        f.onclick = function () {
            if (!confirm('Clear the remembered limit list? This does not change any data — it only makes the site test the servers again.')) return;
            forgetLimits();
        };
        hero.appendChild(f);
    }

    function open() {
        styles();
        var p = panelHost();
        if (isPrimeConsole()) {
            p.style.cssText = 'display:block!important;position:fixed;inset:0;z-index:9995;background:var(--bg,#0b0d12);overflow:auto;padding:18px 18px 40px;';
            p.classList.add('active');
            if (!$('srvConsoleClose')) {
                var close = el('button', 'srv-btn', 'Close');
                close.id = 'srvConsoleClose';
                close.style.cssText = 'position:absolute;top:16px;right:16px;z-index:3;';
                close.onclick = function () {
                    p.style.cssText = ''; p.classList.remove('active');
                    if (p.parentNode) p.parentNode.removeChild(p);
                };
                var hero = p.querySelector('.srv-hero');
                if (hero) { hero.style.position = 'relative'; hero.appendChild(close); }
            }
        } else if (typeof window.showView === 'function') {
            window.showView('servers');
        }
        var t = $('topbarTitle'); if (t) t.textContent = 'Server Control';
        paintPanelList();
        paintPill();
        ensureConsoleEntry();
        if (!open._probed) { open._probed = true; setTimeout(function () { probe(activeId()); }, 300); }
        try { rescueButton(); } catch (e) {}
    }

    function isPrimeConsole() {
        try { return !!(document.body && document.body.classList.contains('prime-console')) || !!document.querySelector('.pp-console'); }
        catch (e) { return false; }
    }

    /* ---------- sidebar entry ---------- */
    function injectNav() {
        var list = $('navList'); if (!list || $('srvNavBtn')) return false;
        var b = el('button', 'nav-item');
        b.id = 'srvNavBtn';
        b.setAttribute('data-view', 'servers');
        b.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 4h16v6H4V4zm0 10h16v6H4v-6zm3-7h2v2H7V7zm0 10h2v2H7v-2z"></path></svg> Servers';
        b.onclick = function () {
            if (isPrimeConsole()) { open(); return; }
            try { window.showView('servers'); } catch (e) {}
            open();
        };
        var anchor = list.querySelector('[data-view="admin"]') || list.querySelector('.nav-divider');
        if (anchor && anchor.parentNode === list) list.insertBefore(b, anchor);
        else list.appendChild(b);
        return true;
    }

    function ensureConsoleEntry() {
        if (!isPrimeConsole() || $('ppServers')) return;
        var host = document.querySelector('.pp-cbar') || $('panel-prime');
        if (!host) return;
        var b = el('button', 'pp-chipbtn', 'Servers');
        b.id = 'ppServers'; b.type = 'button';
        b.addEventListener('click', function () { open(); });
        var anchor = $('ppRefreshBtn') || $('ppArcade') || $('ppBootAI');
        if (anchor && anchor.parentNode === host) host.insertBefore(b, anchor);
        else host.appendChild(b);
    }

    /* ---------- watching the active server ---------- */
    function checkBroadcast(id) {
        var d = dbFor(id); if (!d) return;
        withTimeout(d.collection(BROADCAST[0]).doc(BROADCAST[1]).get({ source: 'server' }), 10000)
            .then(function (snap) {
                var data = snap && snap.exists ? snap.data() : null;
                if (data && data.dataServer && data.dataServer !== id && data.at && nowMs() - data.at < 24 * 3600 * 1000) {
                    offerFollow(data.dataServer);
                }
            }).catch(function () {});
    }

    function watch() {
        /* the site's own limit popups name the server that failed - record it */
        ['openWriteLimitModal', 'openReadLimitModal'].forEach(function (name) {
            var orig = window[name];
            if (typeof orig !== 'function' || orig._srvWrapped) return;
            var wrapped = function (e, dbIndex) {
                try {
                    if (dbIndex == null) maybeAutoMove((e && e.code) || 'resource-exhausted');
                    else if (typeof dbIndex === 'number') mark('msg' + (dbIndex + 1), classify(e || { code: 'resource-exhausted' }), (e && e.code) || '');
                } catch (err) {}
                return orig.apply(this, arguments);
            };
            wrapped._srvWrapped = true;
            window[name] = wrapped;
        });
        window.addEventListener('unhandledrejection', function (ev) {
            var r = ev && ev.reason;
            var code = String((r && r.code) || '').toLowerCase();
            if (/resource-exhausted/.test(code)) maybeAutoMove(r.code);
        });
        /* one quiet check every three minutes, on the server actually in use only */
        setInterval(function () {
            if (document.hidden) return;
            if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
            var id = activeId();
            probe(id).then(function (r) {
                paintPill(); paintPanelList();
                if (r.state === 'full') maybeAutoMove('resource-exhausted');
                else if (r.state === 'ok' || r.state === 'slow') checkBroadcast(id);
            });
        }, BEAT_MS);
    }

    function offerFollow(id) {
        if (!dbFor(id)) return;
        var skip = lsGet(LS_FOLLOW_SKIP, '');
        if (skip === id) return;
        if (busy || autoTimer) return;
        banner('Everyone else is on ' + labelFor(id) + '. Follow them onto the same server?', {
            label: 'Follow',
            fn: function () {
                banner(null);
                switchData(id, { copy: true });
            }
        });
        var b = $('srvBanner');
        if (b) {
            var no = el('button', '', 'Not now');
            no.style.cssText = 'background:transparent;border:1px solid #5a3fa8;color:#cbb6ff;font:600 12px system-ui,sans-serif;padding:7px 12px;border-radius:8px;cursor:pointer;';
            no.onclick = function () { lsSet(LS_FOLLOW_SKIP, id); banner(null); };
            b.appendChild(no);
        }
    }

    /* ---------- boot ---------- */
    function boot() {
        styles();
        /* build the panel up front so showView('servers') always has somewhere to land */
        try { panelHost(); } catch (e) {}
        try { selfHeal(); } catch (e) {}
        try { paintPill(); } catch (e) {}
        var tries = 0;
        var t = setInterval(function () {
            var nav = injectNav();
            try { ensureConsoleEntry(); } catch (e) {}
            if ((nav && $('ppServers')) || ++tries > 80) clearInterval(t);
        }, 250);
        setTimeout(function () { try { paintPill(); } catch (e) {} }, 2500);
        setTimeout(function () {
            try {
                if (activeId() !== 'main') toast('This device is on ' + labelFor(activeId()) + '.');
            } catch (e) {}
            watch();
        }, 3000);
        document.addEventListener('visibilitychange', function () { if (!document.hidden) paintPill(); });
    }

    window.Sp1derServers = {
        installed: true,
        version: VERSION,
        open: open,
        switchData: switchData, copyMine: copyMine, rescue: rescue, forgetLimits: forgetLimits, isStaff: isStaff,
        switchChat: switchChat,
        probe: probe,
        probeAll: probeAll,
        registry: registry,
        activeId: activeId,
        health: function () { return health; },
        stateOf: stateOf,
        banner: banner
    };

    /* leaving the page: stop the countdown and the background probes so a tab
       that is being closed cannot keep firing requests */
    window.addEventListener('pagehide', function () {
        try { stopAuto(); } catch (e) {}
        inflight = {};
    });

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
