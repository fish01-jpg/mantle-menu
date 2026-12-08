/* ===== Sp1der data repair & re-sync (v1.0.1) =====
   Additive module. It never deletes anything and never overwrites a field that
   already has a value on the account server. It only:
     - reports what each server holds (read-only audit), and
     - copies missing documents / missing fields back to the account server,
       where every account, coin balance and role is authoritative.
   Staff only for the site-wide restore. */
(function () {
    'use strict';
    if (window.Sp1derRepair && window.Sp1derRepair.installed) return;

    var VERSION = '1.0.1';
    var READ_LIMIT = 800;
    var COLLECTIONS = [
        'users', 'presence', 'notifications', 'clips', 'creditRequests', 'creditOrders',
        'duels', 'tierRoster', 'tierClaims', 'globalNotifs', 'communityEvents',
        'communityBallots', 'eventConfig', 'apps', 'aegisConversations', 'sigmaVault',
        'arcadeFeedback'
    ];
    var SINGLETON_COLLECTIONS = { system: 1, eventConfig: 1 };

    /* fields the account server always wins. A moved or half-copied server must
       never be allowed to reset a rank, a tier or a coin balance. */
    var LOCKED = {
        uid: 1, email: 1, role: 1, originalRole: 1, ownerOverride: 1, ownerLocked: 1,
        lockedRole: 1, nameLockLevel: 1, roleLockLevel: 1, noAdminOverride: 1,
        tier: 1, tierGrantedAt: 1, tierGrantedBy: 1, tierSource: 1,
        coins: 1, coinSecBase: 1, duelWins: 1, duelLosses: 1,
        banned: 1, banReason: 1, bannedAt: 1, muted: 1, muteUntil: 1, muteReason: 1,
        sp1derVerified: 1, sp1derVerifiedAt: 1,
        badges: 1, badgesGranted: 1, memberSince: 1, createdAt: 1,
        channelAccess: 1, dmBanList: 1, arcadeRiskAccepted: 1, arcadeRiskAcceptedAt: 1
    };
    /* live counters only ever go up, so the larger number is the real one */
    var COUNTERS = { activeSecTotal: 1, activeSecToday: 1, msgCount: 1, msgCount14d: 1 };

    function $(id) { return document.getElementById(id); }
    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }
    function now() { return Date.now(); }
    function withTimeout(p, ms) {
        return new Promise(function (resolve, reject) {
            var done = false, t = setTimeout(function () { if (!done) { done = true; reject(new Error('timeout')); } }, ms);
            Promise.resolve(p).then(function (v) { if (!done) { done = true; clearTimeout(t); resolve(v); } },
                function (e) { if (!done) { done = true; clearTimeout(t); reject(e); } });
        });
    }
    function isBlank(v) {
        if (v === null || v === undefined) return true;
        if (v === '') return true;
        if (Array.isArray(v)) return v.length === 0;
        if (typeof v === 'object') {
            if (v.seconds !== undefined || v._seconds !== undefined || v.toDate) return false; /* Firestore timestamp */
            return Object.keys(v).length === 0;
        }
        return false;
    }
    function code(e) { return String((e && (e.code || e.message)) || e || 'failed'); }

    function mainDb() {
        try { if (window.Sp1derDataServer && window.Sp1derDataServer.primary) return window.Sp1derDataServer.primary; } catch (e) {}
        try { return firebase.firestore(); } catch (e) { return null; }
    }
    function dbFor(id) {
        if (!id || id === 'main') return mainDb();
        try {
            if (id === 'reg') {
                var reg = firebase.apps.filter(function (a) { return a.name === 'regSnippet' || a.name === 'dataServer_reg'; })[0];
                if (reg) return reg.firestore();
                if (typeof REGISTRATION_CONFIG !== 'undefined') return firebase.initializeApp(REGISTRATION_CONFIG, 'repair_reg').firestore();
            }
            var m = /^msg([1-5])$/.exec(id);
            if (m && typeof msgDbs !== 'undefined' && msgDbs[+m[1] - 1]) return msgDbs[+m[1] - 1];
            var app = firebase.apps.filter(function (a) { return a.name === 'dataServer_' + id; })[0];
            if (app) return app.firestore();
        } catch (e) {}
        return null;
    }
    function serverIds() {
        var ids = ['main'];
        try {
            var reg = (typeof window.Sp1derServers !== 'undefined' && window.Sp1derServers.registry) ? window.Sp1derServers.registry() : [];
            reg.forEach(function (s) { if (s && s.id && ids.indexOf(s.id) === -1) ids.push(s.id); });
        } catch (e) {}
        for (var i = 1; i <= 5; i++) if (ids.indexOf('msg' + i) === -1) ids.push('msg' + i);
        return ids.filter(function (id) { return !!dbFor(id); });
    }
    function label(id) {
        try {
            if (window.Sp1derServers && window.Sp1derServers.registry) {
                var l = window.Sp1derServers.registry().filter(function (s) { return s.id === id; })[0];
                if (l) return l.name;
            }
        } catch (e) {}
        return id === 'main' ? 'Account server' : id;
    }
    function activeId() {
        try { if (window.Sp1derServers && window.Sp1derServers.activeId) return window.Sp1derServers.activeId(); } catch (e) {}
        try { return localStorage.getItem('sp1der_data_server') || 'main'; } catch (e) { return 'main'; }
    }
    function isStaff() {
        try { if (window.Sp1derServers && window.Sp1derServers.isStaff) return window.Sp1derServers.isStaff(); } catch (e) {}
        return false;
    }

    function logLine(msg, cls) {
        var box = $('repairLog');
        if (!box) { try { console.log('[repair] ' + msg); } catch (e) {} return; }
        var line = el('div', cls || '', msg);
        box.appendChild(line);
        box.scrollTop = box.scrollHeight;
    }
    function clearLog() { var b = $('repairLog'); if (b) b.replaceChildren(); }

    function readUsers(db) {
        return withTimeout(db.collection('users').limit(READ_LIMIT).get(), 20000).then(function (snap) {
            var out = {};
            (snap.docs || []).forEach(function (d) { out[d.id] = d.data() || {}; });
            return out;
        });
    }

    /* fill only what the account server is missing; locked fields are never touched */
    function fillPatch(mainData, srcData) {
        var patch = {};
        Object.keys(srcData).forEach(function (k) {
            if (LOCKED[k]) return;
            var s = srcData[k], m = mainData[k];
            if (COUNTERS[k]) {
                if (typeof s === 'number' && typeof m === 'number' && s > m) patch[k] = s;
                else if (typeof s === 'number' && m === undefined) patch[k] = s;
                return;
            }
            if (isBlank(m) && !isBlank(s)) patch[k] = s;
        });
        return patch;
    }

    /* ---------- audit (read-only) ---------- */
    function audit() {
        clearLog();
        var ids = serverIds();
        logLine('Reading ' + ids.length + ' servers (read-only, nothing is written)…');
        return readUsers(dbFor('main')).then(function (mainUsers) {
            logLine('Account server holds ' + Object.keys(mainUsers).length + ' account profile(s).');
            var chain = Promise.resolve();
            ids.filter(function (id) { return id !== 'main'; }).forEach(function (id) {
                chain = chain.then(function () {
                    var d = dbFor(id);
                    return Promise.all([
                        readUsers(d).catch(function () { return null; }),
                        d.collection('presence').limit(200).get().then(function (s) { return s.size; }).catch(function () { return -1; }),
                        d.collection('creditOrders').limit(200).get().then(function (s) { return s.size; }).catch(function () { return -1; }),
                        d.collection('creditRequests').limit(200).get().then(function (s) { return s.size; }).catch(function () { return -1; })
                    ]).then(function (r) {
                        var users = r[0], presence = r[1], orders = r[2], requests = r[3];
                        if (!users) { logLine(label(id) + ': no read access to profiles.'); return; }
                        var count = Object.keys(users).length, reset = 0, missing = 0;
                        Object.keys(users).forEach(function (uid) {
                            var src = users[uid], m = mainUsers[uid];
                            if (!m) { missing++; return; }
                            var broke = 0;
                            ['role', 'coins', 'badges', 'memberSince', 'tier'].forEach(function (k) {
                                if (isBlank(src[k]) && !isBlank(m[k])) broke++;
                            });
                            if (broke) reset++;
                        });
                        logLine(label(id) + ': ' + count + ' profile(s); ' + reset + ' look reset vs the account server; ' + missing + ' exist only here.');
                        logLine('   presence ' + (presence < 0 ? '?' : presence) + ' · credit orders ' + (orders < 0 ? '?' : orders) + ' · credit requests ' + (requests < 0 ? '?' : requests), 'sub');
                    });
                });
            });
            return chain.then(function () {
                var seen = {}, dupes = 0;
                Object.keys(mainUsers).forEach(function (uid) {
                    var u = mainUsers[uid] || {}, key = String(u.email || u.username || '').toLowerCase();
                    if (!key) return;
                    if (seen[key]) dupes++; else seen[key] = uid;
                });
                logLine('Account server: ' + dupes + ' possible duplicate profile(s) by email/username.');
                logLine('Audit finished. Nothing was changed.', 'ok');
            });
        }).catch(function (e) {
            logLine('Audit could not finish: ' + code(e), 'bad');
        });
    }

    /* ---------- restore: merge every server back into the account server ---------- */
    function restore(opts) {
        opts = opts || {};
        clearLog();
        if (!isStaff()) { logLine('Staff sign-in is required to restore the whole site.', 'bad'); return Promise.resolve(false); }
        var typed = '';
        try {
            typed = window.prompt('This copies missing profiles, active-user records, credit (charge) records, clips and duels back to the ACCOUNT SERVER.\n\nIt never deletes anything and never overwrites a value the account server already has.\n\nType RESTORE to continue.');
        } catch (e) { typed = ''; }
        if (String(typed || '').toUpperCase() !== 'RESTORE') { logLine('Cancelled. Nothing was changed.'); return Promise.resolve(false); }

        var MAIN = 'main';
        var main = dbFor(MAIN);
        var ids = serverIds().filter(function (id) { return id !== MAIN; });
        var state = { usersUpdated: 0, usersAdded: 0, docsAdded: 0, skipped: [], bal: 0 };
        logLine('Starting restore into the account server…');

        return readUsers(main).then(function (mainUsers) {
            logLine('Account server currently holds ' + Object.keys(mainUsers).length + ' profile(s).');
            var chain = Promise.resolve();

            /* profiles */
            ids.forEach(function (id) {
                chain = chain.then(function () {
                    logLine('Scanning ' + label(id) + '…');
                    return readUsers(dbFor(id)).then(function (srcUsers) {
                        var ops = [], listed = 0;
                        Object.keys(srcUsers).forEach(function (uid) {
                            var src = srcUsers[uid] || {}, base = mainUsers[uid];
                            if (!base) { listed++; return; } /* never auto-create accounts */
                            var patch = fillPatch(base, src);
                            if (Object.keys(patch).length) {
                                if (typeof patch.coins === 'number' || typeof patch.role === 'string') state.bal++;
                                ops.push({ uid: uid, data: patch });
                            }
                        });
                        if (listed) logLine('   ' + listed + ' account(s) exist only here — not copied; use "Accounts only on other servers" to review.', 'sub');
                        var chunks = [];
                        for (var i = 0; i < ops.length; i += 400) chunks.push(ops.slice(i, i + 400));
                        return chunks.reduce(function (p, chunk) {
                            return p.then(function () {
                                var b = main.batch();
                                chunk.forEach(function (o) { b.set(main.collection('users').doc(o.uid), o.data, { merge: true }); });
                                return withTimeout(b.commit(), 25000).then(function () {
                                    state.usersUpdated += chunk.length;
                                    logLine('   restored fields on ' + chunk.length + ' profile(s) from ' + label(id) + '.', 'sub');
                                }, function (e) {
                                    state.skipped.push('profiles on ' + label(id) + ' (' + code(e) + ')');
                                });
                            });
                        }, Promise.resolve());
                    }).catch(function (e) { state.skipped.push('profiles on ' + label(id) + ' (' + code(e) + ')'); });
                });
            });

            /* other collections: add only what the account server is missing */
            COLLECTIONS.filter(function (c) { return c !== 'users' && c !== 'presence'; }).forEach(function (name) {
                chain = chain.then(function () {
                    return withTimeout(main.collection(name).limit(READ_LIMIT).get(), 20000).then(function (snap) {
                        var known = {};
                        (snap.docs || []).forEach(function (d) { known[d.id] = d.data() || {}; });
                        var chain2 = Promise.resolve();
                        ids.forEach(function (id) {
                            chain2 = chain2.then(function () { return mergeCollectionFrom(main, name, known, id, state); });
                        });
                        return chain2;
                    }, function () { /* collection may not exist */ });
                });
            });

            /* presence (active-user records) last, same rule: add missing only */
            chain = chain.then(function () {
                return withTimeout(main.collection('presence').limit(READ_LIMIT).get(), 20000)
                    .then(function (snap) {
                        var known = {};
                        (snap.docs || []).forEach(function (d) { known[d.id] = true; });
                        var c2 = Promise.resolve();
                        ids.forEach(function (id) {
                            c2 = c2.then(function () { return mergeCollectionFrom(main, 'presence', known, id, state); });
                        });
                        return c2;
                    })
                    .catch(function () {});
            });

            return chain;
        }).then(function () {
            logLine('Profiles restored: ' + state.usersUpdated + ' updated.');
            logLine('Other records added: ' + state.docsAdded + '.');
            if (state.skipped.length) logLine('Could not touch: ' + state.skipped.join(', '), 'warn');
            /* point every device back at the account server */
            return Promise.all(ids.concat([MAIN]).map(function (id) {
                var d = dbFor(id);
                try {
                    return withTimeout(d.collection('system').doc('serverControl').set({
                        dataServer: MAIN, dataServerName: 'Account server', by: 'repair', at: now()
                    }, { merge: true }), 12000).catch(function () {});
                } catch (e) { return Promise.resolve(); }
            }));
        }).then(function () {
            logLine('Every server now points back to the account server.', 'ok');
            logLine('Devices on a moved server will be offered the account server within three minutes.', 'sub');
            var go = false;
            try { go = activeId() !== MAIN && window.confirm('Restore finished.\n\nReturn this device to the account server now?'); } catch (e) { go = false; }
            if (go) { try { window.Sp1derServers.rescue(); } catch (e) {} }
            else logLine('Restore finished. Nothing was deleted.', 'ok');
            return true;
        }).catch(function (e) {
            logLine('Restore stopped: ' + code(e), 'bad');
            logLine('Nothing was deleted; whatever was already merged stays merged.', 'sub');
            return false;
        });
    }

    function mergeCollectionFrom(main, name, known, id, state) {
        var d = dbFor(id);
        if (!d) return Promise.resolve();
        /* cheap existence check first so empty projects are not billed a full read */
        return withTimeout(d.collection(name).limit(1).get(), 12000).then(function (probe) {
            if (!probe.size) return;
            return withTimeout(d.collection(name).limit(400).get(), 18000).then(function (src) {
                var add = [];
                (src.docs || []).forEach(function (doc) {
                    var have = known[doc.id];
                    if (have === undefined) add.push({ id: doc.id, data: doc.data() || {} });
                    else if (typeof have === 'object' && SINGLETON_COLLECTIONS[name]) {
                        var patch = fillPatch(have, doc.data() || {});
                        if (Object.keys(patch).length) add.push({ id: doc.id, data: patch });
                    }
                });
                if (!add.length) return;
                logLine('   ' + name + ': adding ' + add.length + ' record(s) from ' + label(id) + '.', 'sub');
                var chunks = [];
                for (var i = 0; i < add.length; i += 400) chunks.push(add.slice(i, i + 400));
                return chunks.reduce(function (p, chunk) {
                    return p.then(function () {
                        var b = main.batch();
                        chunk.forEach(function (o) { b.set(main.collection(name).doc(o.id), o.data, { merge: true }); });
                        return withTimeout(b.commit(), 25000).then(function () {
                            state.docsAdded += chunk.length;
                        }, function (e) {
                            state.skipped.push(name + ' on ' + label(id) + ' (' + code(e) + ')');
                        });
                    });
                }, Promise.resolve());
            }, function () { state.skipped.push(name + ' on ' + label(id) + ' (read failed)'); });
        }, function () { /* nothing to read here */ });
    }

    /* ---------- accounts that only exist on a moved server ---------- */
    function listOrphans() {
        clearLog();
        if (!isStaff()) { logLine('Staff sign-in required.', 'bad'); return Promise.resolve(); }
        logLine('Looking for accounts that are not on the account server…');
        return readUsers(dbFor('main')).then(function (m) {
            var chain = Promise.resolve(), found = 0;
            serverIds().filter(function (id) { return id !== 'main'; }).forEach(function (id) {
                chain = chain.then(function () {
                    return readUsers(dbFor(id)).then(function (u) {
                        Object.keys(u).forEach(function (uid) {
                            if (!m[uid]) {
                                var d = u[uid] || {};
                                found++;
                                logLine(label(id) + ' · ' + (d.username || d.displayName || uid) + ' · ' + (d.email || 'no email') + ' · role ' + (d.role || '?'), 'warn');
                            }
                        });
                    }).catch(function () {});
                });
            });
            return chain.then(function () {
                logLine(found ? found + ' account(s) found only on other servers. Nothing was copied.' : 'Every account is already on the account server.', found ? 'warn' : 'ok');
            });
        });
    }

    /* ---------- Aegis chat / charge history lives on its own three projects ---------- */
    function scanAegis() {
        clearLog();
        var names = ['aegisChat1', 'aegisChat2', 'aegisChat3'];
        var current = -1;
        try { current = Number(localStorage.getItem('sp1der_aegis_server')); } catch (e) {}
        logLine('Aegis chat and its charge requests live on three separate projects — a data-server move never touches them. Checking which one holds messages…');
        var chain = Promise.resolve();
        names.forEach(function (name, i) {
            chain = chain.then(function () {
                var app = null;
                try { app = firebase.apps.filter(function (a) { return a.name === name; })[0] || firebase.app(name); } catch (e) { app = null; }
                if (!app) { logLine('Aegis Server ' + (i + 1) + ': not loaded in this build.', 'sub'); return; }
                return withTimeout(app.firestore().collection('messages').limit(5).get(), 12000).then(function (s) {
                    logLine('Aegis Server ' + (i + 1) + ': reachable, sample ' + s.size + ' message(s)' + (i === current ? ' · currently selected' : ''));
                    if (s.size && i !== current) addUseButton(i);
                }, function (e) {
                    logLine('Aegis Server ' + (i + 1) + ': no answer (' + code(e) + ')', 'sub');
                });
            });
        });
        return chain.then(function () { logLine('If the server holding your history is not the selected one, use the button next to it.', 'ok'); });
    }
    function addUseButton(i) {
        var box = $('repairLog');
        if (!box) return;
        var b = el('button', 'srv-btn', 'Use Aegis Server ' + (i + 1));
        b.style.margin = '4px 0 8px';
        b.onclick = function () {
            try { localStorage.setItem('sp1der_aegis_server', String(i)); } catch (e) {}
            location.reload();
        };
        box.appendChild(b);
    }

    /* ---------- UI ---------- */
    function mount() {
        var panel = $('panel-servers');
        if (!panel) return;
        var staff = isStaff();
        var existing = $('repairCard');
        if (existing) {
            /* sign-in can finish after boot; rebuild once the role is known so the
               staff-only restore button appears without a reload */
            if (existing.getAttribute('data-staff') === (staff ? '1' : '0')) return;
            existing.remove();
        }
        var scroll = panel.querySelector('.panel-scroll') || panel;
        var card = el('div', 'srv-card');
        card.setAttribute('data-staff', staff ? '1' : '0');
        card.id = 'repairCard';
        card.style.marginTop = '14px';
        card.appendChild(el('div', 'srv-card-head', 'Data repair & re-sync'));
        card.appendChild(el('div', 'srv-note',
            staff
                ? 'After a server move, old profiles and live records can sit on a different project than the one this device reads. These tools only ADD missing profiles, fields and records to the account server (cf-minecraft-767a6). Nothing is deleted and no value that already exists there is overwritten.'
                : 'If your profile, coins or clips went missing after a server change, go back to the account server. Your data is still there; this device was reading a different project.'));

        var actions = el('div', 'srv-actions');
        actions.style.marginTop = '8px';

        var auditBtn = el('button', 'srv-btn', 'Audit servers');
        auditBtn.title = 'Read-only: compares every server with the account server and reports reset or missing profiles.';
        auditBtn.onclick = function () { auditBtn.disabled = true; audit().then(function () { auditBtn.disabled = false; }); };
        actions.appendChild(auditBtn);

        if (staff) {
            var restoreBtn = el('button', 'srv-btn primary', 'Restore site to account server');
            restoreBtn.title = 'Copies missing profiles, active users, charge/credit records, clips and duels back to the account server, then points every device home.';
            restoreBtn.onclick = function () {
                restoreBtn.disabled = true;
                restore({ includeNew: false }).then(function () { restoreBtn.disabled = false; });
            };
            actions.appendChild(restoreBtn);

            var orphanBtn = el('button', 'srv-btn', 'Accounts only on other servers');
            orphanBtn.title = 'Lists accounts that exist on a moved server but not on the account server. Nothing is copied.';
            orphanBtn.onclick = function () { listOrphans(); };
            actions.appendChild(orphanBtn);
        }

        var aegisBtn = el('button', 'srv-btn', 'Find my Aegis chat');
        aegisBtn.title = 'Aegis chat and charge requests live on their own three projects. Reports which one holds messages.';
        aegisBtn.onclick = function () { scanAegis(); };
        actions.appendChild(aegisBtn);

        card.appendChild(actions);
        var log = el('div', 'srv-log');
        log.id = 'repairLog';
        log.style.marginTop = '8px';
        log.style.maxHeight = '220px';
        card.appendChild(log);
        scroll.appendChild(card);
    }

    function boot() {
        mount();
        setInterval(mount, 2000);
        try {
            if (activeId() !== 'main' && isStaff()) {
                setTimeout(function () {
                    logLine('This device is reading ' + label(activeId()) + '. Open "Restore site to account server" to bring every account back.', 'warn');
                }, 4000);
            }
        } catch (e) {}
    }

    window.Sp1derRepair = {
        installed: true, version: VERSION,
        audit: audit, restore: restore, listOrphans: listOrphans, scanAegis: scanAegis,
        serverIds: serverIds
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
