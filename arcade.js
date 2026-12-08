/* =========================================================================
   FISHES ARCADE  ·  its own sidebar tab + the Fishcoin Duel event
   -------------------------------------------------------------------------
   Coins
     Every account starts with 5 fishcoins. One coin is earned for every
     10 minutes of real activity on sp1der (the same active-second counter
     the arcade gate already keeps), banked through a transaction so two
     open tabs can never mint the same ten minutes twice.

   Duels
     A user stakes coins on a challenge, a second user accepts, and the game
     is picked at random out of tic tac toe, reflex and last pick. The winner
     takes both stakes. Ten minute cooldown per player after a duel ends.

   Everything lives in Firestore:
     users/{uid}   coins, coinSecBase, duelWins, duelLosses,
                   duelCooldownUntil, duelLockUntil, activeDuel
     duels/{id}    the shared game document
   ========================================================================= */
(function () {
    'use strict';
    if (window.FishArcade && window.FishArcade.installed) return;

    var VERSION = '1.0.0';
    var START_COINS = 5;
    var COIN_SECONDS = 600;          /* 10 minutes of activity per coin */
    var DUEL_COOLDOWN_MS = 10 * 60 * 1000;
    var OPEN_TTL_MS = 10 * 60 * 1000;
    var LOCK_MS = 2 * 60 * 1000;
    var GAMES = {
        ttt: { label: 'Tic tac toe', blurb: 'Three in a row takes the pot.' },
        reflex: { label: 'Reflex', blurb: 'Both players tap the moment the light turns. Fastest hand wins.' },
        pick: { label: 'Last pick', blurb: 'Both pick a number from 1 to 5. Closest to the roll wins.' }
    };
    var GAME_ORDER = ['ttt', 'reflex', 'pick'];

    /* ------------------------------------------------------------------ */
    function $(id) { return document.getElementById(id); }
    function el(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined && text !== null) e.textContent = String(text);
        return e;
    }
    function esc(s) {
        return String(s === undefined || s === null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
    function nowMs() { return Date.now(); }
    function fdb() {
        try {
            if (window.Sp1derDataServer && window.Sp1derDataServer.db) return window.Sp1derDataServer.db;
            return firebase.firestore();
        } catch (e) { return null; }
    }
    function me() { try { return firebase.auth().currentUser; } catch (e) { return null; } }
    function myName(user) {
        user = user || me();
        if (!user) return 'Member';
        var p = S.profile || {};
        return String(p.username || user.displayName || (user.email || 'Member').split('@')[0]);
    }
    function toast(msg) {
        if (typeof window.toast === 'function') { try { window.toast(String(msg)); return; } catch (e) { } }
        var b = $('arcToast');
        if (!b) {
            b = el('div'); b.id = 'arcToast'; b.className = 'arc-toast';
            document.body.appendChild(b);
        }
        b.textContent = String(msg || '');
        b.classList.add('on');
        clearTimeout(b._t);
        b._t = setTimeout(function () { b.classList.remove('on'); }, 3600);
    }
    function clock(ms) {
        ms = Math.max(0, ms | 0);
        var s = Math.floor(ms / 1000), m = Math.floor(s / 60);
        if (m >= 60) return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
        return m ? m + ':' + String(s % 60).padStart(2, '0') : s + 's';
    }
    function pickGame() { return GAME_ORDER[Math.floor(Math.random() * GAME_ORDER.length)]; }

    var S = {
        installed: false, profile: null, duelId: null, duel: null, unsubDuel: null,
        unsubWallet: null, unsubOpen: null, unsubTargeted: null, openList: [], targeted: [],
        online: [], stake: 1, targetUid: '', busy: false, tab: 'duels', lastErr: '', clockTimer: null
    };

    /* =================================================================
       1. WALLET
       ================================================================= */
    function userRef(uid) { var db = fdb(); return db ? db.collection('users').doc(uid) : null; }

    async function ensureWallet() {
        var u = me(); if (!u) return;
        var ref = userRef(u.uid); if (!ref) return;
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(ref);
                var d = snap.exists ? (snap.data() || {}) : {};
                var patch = {};
                if (typeof d.coins !== 'number') patch.coins = START_COINS;
                if (typeof d.duelWins !== 'number') patch.duelWins = 0;
                if (typeof d.duelLosses !== 'number') patch.duelLosses = 0;
                if (typeof d.coinSecBase !== 'number') patch.coinSecBase = num(d.activeSecTotal);
                if (typeof d.duelCooldownUntil !== 'number') patch.duelCooldownUntil = 0;
                if (typeof d.duelLockUntil !== 'number') patch.duelLockUntil = 0;
                if (Object.keys(patch).length) tx.set(ref, patch, { merge: true });
            });
        } catch (e) { S.lastErr = describe(e); }
    }

    /* one coin per ten active minutes; base keeps history from paying out twice */
    async function awardCoins() {
        var u = me(); if (!u) return;
        var ref = userRef(u.uid); if (!ref) return;
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(ref);
                var d = snap.exists ? (snap.data() || {}) : {};
                var total = num(d.activeSecTotal), base = num(d.coinSecBase);
                var earn = Math.floor((total - base) / COIN_SECONDS);
                if (earn > 0) {
                    tx.set(ref, {
                        coins: num(d.coins) + earn,
                        coinSecBase: base + earn * COIN_SECONDS,
                        lastCoinAt: nowMs()
                    }, { merge: true });
                }
            });
        } catch (e) { /* offline: the counter keeps running locally */ }
    }

    function describe(e) {
        var m = String((e && (e.code || e.message)) || e || 'unknown error');
        if (/permission-denied/i.test(m)) return 'the database denied that write (check the users/duels rules)';
        if (/unavailable|deadline|network/i.test(m)) return 'the network dropped, try again';
        return m;
    }

    function watchWallet() {
        var u = me(); if (!u) return;
        if (S.unsubWallet) { try { S.unsubWallet(); } catch (e) { } }
        var ref = userRef(u.uid); if (!ref) return;
        S.unsubWallet = ref.onSnapshot(function (snap) {
            S.profile = snap.exists ? (snap.data() || {}) : {};
            paintWallet();
            if (S.duel) renderRoom();
        }, function () { });
    }

    function paintWallet() {
        var d = S.profile || {};
        var coins = num(d.coins);
        var total = num(d.activeSecTotal), base = num(d.coinSecBase);
        var into = Math.max(0, total - base) % COIN_SECONDS;
        var left = COIN_SECONDS - into;
        var cd = num(d.duelCooldownUntil);
        var cdLeft = Math.max(0, cd - nowMs());
        var setIf = function (id, v) { var e = $(id); if (e && e.textContent !== String(v)) e.textContent = String(v); };
        setIf('arcCoins', coins);
        setIf('arcCoins2', coins);
        setIf('arcWins', num(d.duelWins));
        setIf('arcLosses', num(d.duelLosses));
        setIf('arcCoinHint', 'next coin in ' + clock(left * 1000));
        var bar = $('arcCoinBar');
        if (bar) bar.style.width = Math.round((into / COIN_SECONDS) * 100) + '%';
        var cdEl = $('arcCooldown');
        if (cdEl) {
            cdEl.textContent = cdLeft > 0 ? 'duel cooldown · ' + clock(cdLeft) : 'ready to duel';
            cdEl.classList.toggle('cool', cdLeft > 0);
        }
        ['arcCreateBtn', 'arcQuickBtn'].forEach(function (id) {
            var b = $(id); if (b) b.disabled = cdLeft > 0 || coins < 1 || S.busy;
        });
        var stake = $('arcStake');
        if (stake) {
            var max = Math.max(1, Math.min(50, coins));
            stake.max = String(max);
            if (num(stake.value) > max) stake.value = String(max);
        }
    }

    /* =================================================================
       2. DUELS  ·  shared document
       ================================================================= */
    function duelsCol() { var db = fdb(); return db ? db.collection('duels') : null; }

    function sideOf(d) {
        var u = me(); if (!u || !d) return null;
        if (d.host && d.host.uid === u.uid) return 'host';
        if (d.guest && d.guest.uid === u.uid) return 'guest';
        return null;
    }

    function watchDuel(id) {
        if (S.unsubDuel) { try { S.unsubDuel(); } catch (e) { } S.unsubDuel = null; }
        S.duelId = id || null;
        S.duel = null;
        if (!id) { renderRoom(); return; }
        var col = duelsCol(); if (!col) return;
        S.unsubDuel = col.doc(id).onSnapshot(function (snap) {
            S.duel = snap.exists ? Object.assign({ id: snap.id }, snap.data()) : null;
            if (!S.duel) { S.duelId = null; }
            renderRoom();
            if (S.duel && S.duel.status === 'done') {
                clearActiveDuel();
            }
        }, function () { });
    }

    async function clearActiveDuel() {
        var u = me(); if (!u) return;
        var ref = userRef(u.uid); if (!ref) return;
        try { await ref.set({ activeDuel: '' }, { merge: true }); } catch (e) { }
    }

    function resumeActiveDuel() {
        var u = me(); if (!u) return;
        var d = S.profile || {};
        var id = String(d.activeDuel || '');
        if (!id || S.duelId === id) return;
        watchDuel(id);
    }

    async function createDuel(stake, targetUid) {
        var u = me();
        if (!u) { toast('Sign in first.'); return false; }
        if (S.busy) return false;
        stake = Math.max(1, Math.min(50, Math.round(num(stake) || 1)));
        S.busy = true; paintWallet();
        try {
            var ref = userRef(u.uid), col = duelsCol();
            var id = null, game = pickGame();
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(ref);
                var d = snap.exists ? (snap.data() || {}) : {};
                var coins = num(d.coins);
                var t = nowMs();
                if (num(d.duelCooldownUntil) > t) throw new Error('cool:' + (num(d.duelCooldownUntil) - t));
                if (num(d.duelLockUntil) > t) throw new Error('locking');
                if (coins < stake) throw new Error('coins');
                var doc = col.doc();
                id = doc.id;
                tx.set(doc, {
                    status: 'open', game: game, stake: stake,
                    host: { uid: u.uid, name: myName(u) },
                    guest: null, targetUid: targetUid || null,
                    turn: 'host', board: ['', '', '', '', '', '', '', '', ''],
                    picks: {}, taps: {}, startAt: 0, signalAt: 0,
                    winner: '', createdAt: t, updatedAt: t, expiresAt: t + OPEN_TTL_MS
                });
                tx.set(ref, {
                    coins: coins - stake, duelLockUntil: t + LOCK_MS,
                    activeDuel: id, updatedAt: t
                }, { merge: true });
            });
            S.stake = stake;
            watchDuel(id);
            toast('Challenge open — ' + stake + ' coin' + (stake === 1 ? '' : 's') + ' on ' + GAMES[game].label + '.');
            return true;
        } catch (e) {
            var m = String((e && e.message) || e);
            if (m.indexOf('cool:') === 0) toast('Duel cooldown — ' + clock(num(m.slice(5))) + ' left.');
            else if (m === 'locking') toast('You already have a duel in progress.');
            else if (m === 'coins') toast('Not enough fishcoins for that stake.');
            else toast('Could not open the duel — ' + describe(e));
            return false;
        } finally {
            S.busy = false; paintWallet();
        }
    }

    async function acceptDuel(id) {
        var u = me();
        if (!u) { toast('Sign in first.'); return false; }
        if (S.busy) return false;
        S.busy = true; paintWallet();
        try {
            var ref = userRef(u.uid), col = duelsCol();
            await fdb().runTransaction(async function (tx) {
                var dref = col.doc(id);
                var ds = await tx.get(dref);
                if (!ds.exists) throw new Error('gone');
                var d = ds.data() || {};
                if (d.status !== 'open') throw new Error('taken');
                if (d.host && d.host.uid === u.uid) throw new Error('self');
                if (nowMs() > num(d.expiresAt)) throw new Error('expired');
                if (d.targetUid && d.targetUid !== u.uid) throw new Error('reserved');
                var us = await tx.get(ref);
                var mine = us.exists ? (us.data() || {}) : {};
                var t = nowMs();
                if (num(mine.duelCooldownUntil) > t) throw new Error('cool:' + (num(mine.duelCooldownUntil) - t));
                if (num(mine.duelLockUntil) > t) throw new Error('locking');
                var stake = num(d.stake);
                if (num(mine.coins) < stake) throw new Error('coins');
                tx.set(dref, {
                    status: 'playing', guest: { uid: u.uid, name: myName(u) },
                    startAt: t, signalAt: t + 1400 + Math.floor(Math.random() * 2000),
                    turn: 'host', updatedAt: t
                }, { merge: true });
                tx.set(ref, {
                    coins: num(mine.coins) - stake, duelLockUntil: t + LOCK_MS,
                    activeDuel: id, updatedAt: t
                }, { merge: true });
            });
            watchDuel(id);
            toast('Duel accepted.');
            return true;
        } catch (e) {
            var m = String((e && e.message) || e);
            var map = {
                gone: 'That duel is gone.', taken: 'Someone got there first.',
                self: 'You cannot accept your own challenge.', expired: 'That challenge expired.',
                reserved: 'That challenge is for someone else.', locking: 'You already have a duel in progress.',
                coins: 'Not enough fishcoins for that stake.'
            };
            if (m.indexOf('cool:') === 0) toast('Duel cooldown — ' + clock(num(m.slice(5))) + ' left.');
            else toast(map[m] || ('Could not accept — ' + describe(e)));
            return false;
        } finally {
            S.busy = false; paintWallet();
        }
    }

    async function cancelDuel(id) {
        var u = me(); if (!u) return false;
        var col = duelsCol(); if (!col) return false;
        try {
            await fdb().runTransaction(async function (tx) {
                var dref = col.doc(id);
                var ds = await tx.get(dref);
                if (!ds.exists) return;
                var d = ds.data() || {};
                if (d.status !== 'open' || !d.host || d.host.uid !== u.uid) throw new Error('notyours');
                var us = await tx.get(userRef(u.uid));
                var mine = us.exists ? (us.data() || {}) : {};
                tx.set(dref, { status: 'cancelled', updatedAt: nowMs() }, { merge: true });
                tx.set(userRef(u.uid), {
                    coins: num(mine.coins) + num(d.stake),
                    duelLockUntil: 0, activeDuel: '', updatedAt: nowMs()
                }, { merge: true });
            });
            S.duelId = null;
            toast('Challenge withdrawn, coins returned.');
            return true;
        } catch (e) { toast('Could not withdraw — ' + describe(e)); return false; }
    }

    /* Settle a duel. Only the duel document is read; the two wallets are moved
       with increments so the settle never depends on reading another account. */
    function settleTx(tx, duelRef, d, winnerSide) {
        var t = nowMs();
        var stake = num(d.stake);
        var hostRef = userRef(d.host.uid), guestRef = userRef(d.guest.uid);
        var inc = firebase.firestore.FieldValue.increment;
        var cool = t + DUEL_COOLDOWN_MS;
        var done = { duelCooldownUntil: cool, duelLockUntil: 0, activeDuel: '', updatedAt: t };
        if (winnerSide === 'host') {
            tx.set(hostRef, Object.assign({ coins: inc(stake * 2), duelWins: inc(1) }, done), { merge: true });
            tx.set(guestRef, Object.assign({ duelLosses: inc(1) }, done), { merge: true });
        } else if (winnerSide === 'guest') {
            tx.set(guestRef, Object.assign({ coins: inc(stake * 2), duelWins: inc(1) }, done), { merge: true });
            tx.set(hostRef, Object.assign({ duelLosses: inc(1) }, done), { merge: true });
        } else {
            tx.set(hostRef, Object.assign({ coins: inc(stake) }, done), { merge: true });
            tx.set(guestRef, Object.assign({ coins: inc(stake) }, done), { merge: true });
        }
        tx.set(duelRef, { status: 'done', winner: winnerSide, finishedAt: t, updatedAt: t }, { merge: true });
    }

    /* ---------- tic tac toe ---------- */
    var LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
    function tttWinner(board) {
        for (var i = 0; i < LINES.length; i++) {
            var l = LINES[i];
            if (board[l[0]] && board[l[0]] === board[l[1]] && board[l[1]] === board[l[2]]) return board[l[0]];
        }
        return board.every(function (c) { return !!c; }) ? 'draw' : '';
    }

    async function playCell(index) {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'ttt') return;
        var side = sideOf(d); if (!side) return;
        if (d.turn !== side) { toast('Not your turn.'); return; }
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                if (dd.turn !== side) throw new Error('turn');
                var board = (dd.board || []).slice(0, 9);
                if (board[index]) throw new Error('taken');
                board[index] = side === 'host' ? 'x' : 'o';
                var w = tttWinner(board);
                if (w === 'x') return settleTx(tx, dref, dd, 'host');
                if (w === 'o') return settleTx(tx, dref, dd, 'guest');
                if (w === 'draw') return settleTx(tx, dref, dd, 'draw');
                tx.set(dref, {
                    board: board, turn: side === 'host' ? 'guest' : 'host', updatedAt: nowMs()
                }, { merge: true });
            });
        } catch (e) {
            var m = String((e && e.message) || e);
            if (m === 'taken') toast('That square is taken.');
            else if (m === 'turn') toast('Wait for your turn.');
            else if (m !== 'over') toast('Move rejected — ' + describe(e));
        }
    }

    /* ---------- reflex ---------- */
    async function tapReflex() {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'reflex') return;
        var side = sideOf(d); if (!side) return;
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        var at = nowMs();
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                var taps = Object.assign({}, dd.taps || {});
                if (taps[side]) return;
                var signalAt = num(dd.signalAt);
                var delta = at < signalAt ? 999999 : at - signalAt;
                taps[side] = delta;
                if (taps.host !== undefined && taps.guest !== undefined) {
                    if (taps.host === taps.guest) return settleTx(tx, dref, dd, 'draw');
                    return settleTx(tx, dref, dd, taps.host < taps.guest ? 'host' : 'guest');
                }
                tx.set(dref, { taps: taps, updatedAt: nowMs() }, { merge: true });
            });
        } catch (e) {
            if (String((e && e.message) || e) !== 'over') toast('Tap rejected — ' + describe(e));
        }
    }

    /* ---------- last pick ---------- */
    async function submitPick(n) {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'pick') return;
        var side = sideOf(d); if (!side) return;
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        n = Math.max(1, Math.min(5, Math.round(num(n))));
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                var picks = Object.assign({}, dd.picks || {});
                if (picks[side]) return;
                picks[side] = n;
                if (picks.host !== undefined && picks.guest !== undefined) {
                    var roll = 1 + (Math.abs(num(dd.startAt)) % 5);
                    var dh = Math.abs(picks.host - roll), dg = Math.abs(picks.guest - roll);
                    if (dh === dg) return settleTx(tx, dref, dd, 'draw');
                    return settleTx(tx, dref, dd, dh < dg ? 'host' : 'guest');
                }
                tx.set(dref, { picks: picks, updatedAt: nowMs() }, { merge: true });
            });
        } catch (e) {
            if (String((e && e.message) || e) !== 'over') toast('Pick rejected — ' + describe(e));
        }
    }

    /* =================================================================
       3. LOBBY LISTENERS
       ================================================================= */
    function watchOpen() {
        var u = me(); var col = duelsCol();
        if (!u || !col || S.unsubOpen) return;
        S.unsubOpen = col.where('status', '==', 'open').limit(40).onSnapshot(function (snap) {
            S.openList = snap.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); })
                .filter(function (d) { return !d.targetUid && d.host && d.host.uid !== u.uid; });
            renderLobby();
        }, function () { S.openList = []; renderLobby(); });
    }

    /* a challenge sent straight at me: cheap enough to keep running everywhere */
    function watchTargeted() {
        var u = me(); var col = duelsCol();
        if (!u || !col || S.unsubTargeted) return;
        S.unsubTargeted = col.where('status', '==', 'open').where('targetUid', '==', u.uid).limit(10).onSnapshot(function (snap) {
            S.targeted = snap.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); });
            var badge = $('arcNavBadge');
            if (badge) {
                badge.style.display = S.targeted.length ? 'inline-flex' : 'none';
                badge.textContent = String(S.targeted.length);
            }
            if (S.targeted.length) {
                var t = S.targeted[0];
                if (S.lastTargetSeen !== t.id) {
                    S.lastTargetSeen = t.id;
                    toast('You have a duel challenge from ' + ((t.host && t.host.name) || 'a member') + '.');
                }
            }
            renderLobby();
        }, function () { S.targeted = []; });
    }

    function onlinePeople() {
        var out = [];
        try {
            var map = window.onlineUsers || (typeof onlineUsers !== 'undefined' ? onlineUsers : null);
            if (map) {
                var u = me();
                Object.keys(map).forEach(function (uid) {
                    if (u && uid === u.uid) return;
                    var p = map[uid] || {};
                    out.push({ uid: uid, name: String(p.username || p.displayName || 'Member') });
                });
            }
        } catch (e) { }
        return out.slice(0, 40);
    }

    /* =================================================================
       4. UI
       ================================================================= */
    function injectCss() {
        if ($('arcStyles')) return;
        var css = [
            '#panel-arcade{padding:0 !important;}',
            '.arc-wrap{--arc-card:#12131a;--arc-line:#262a3a;--arc-gold:#f5c451;--arc-sea:#35f0b0;display:flex;flex-direction:column;gap:16px;padding:22px 22px 60px;max-width:1180px;margin:0 auto;}',
            '.arc-hero{position:relative;overflow:hidden;border:1px solid var(--arc-line);border-radius:20px;padding:22px 24px;background:radial-gradient(120% 170% at 0% 0%,rgba(53,240,176,.16),transparent 58%),radial-gradient(90% 140% at 100% 0%,rgba(245,196,81,.14),transparent 60%),var(--arc-card);}',
            '.arc-hero h1{margin:0;font-size:1.55rem;letter-spacing:.4px;display:flex;align-items:center;gap:10px;}',
            '.arc-hero h1 .fish{filter:drop-shadow(0 0 12px rgba(53,240,176,.45));}',
            '.arc-hero p{margin:8px 0 0;color:var(--text-dim);font-size:.92rem;line-height:1.55;max-width:70ch;}',
            '.arc-wallet{display:flex;gap:12px;flex-wrap:wrap;margin-top:16px;}',
            '.arc-stat{border:1px solid var(--arc-line);background:rgba(255,255,255,.02);border-radius:14px;padding:10px 14px;min-width:118px;}',
            '.arc-stat b{display:block;font-size:1.35rem;line-height:1.2;color:#fff;}',
            '.arc-stat span{font-size:.68rem;text-transform:uppercase;letter-spacing:.9px;color:var(--text-dim);}',
            '.arc-stat.gold b{color:var(--arc-gold);}',
            '.arc-coinrail{height:6px;border-radius:99px;background:rgba(255,255,255,.07);overflow:hidden;margin-top:10px;max-width:340px;}',
            '.arc-coinrail i{display:block;height:100%;width:0;background:linear-gradient(90deg,var(--arc-sea),var(--arc-gold));transition:width .5s ease;}',
            '.arc-small{font-size:.74rem;color:var(--text-dim);}',
            '.arc-cool{font-size:.74rem;color:var(--arc-sea);font-weight:700;}',
            '.arc-cool.cool{color:#ffb4a2;}',
            '.arc-grid{display:grid;grid-template-columns:1.35fr .95fr;gap:16px;align-items:start;}',
            '@media (max-width:940px){.arc-grid{grid-template-columns:1fr;}}',
            '.arc-card{border:1px solid var(--arc-line);background:var(--arc-card);border-radius:18px;padding:18px;}',
            '.arc-card h2{margin:0 0 4px;font-size:1rem;letter-spacing:.5px;text-transform:uppercase;color:#e9eefb;}',
            '.arc-card .sub{margin:0 0 14px;font-size:.78rem;color:var(--text-dim);line-height:1.5;}',
            '.arc-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;}',
            '.arc-btn{border:1px solid var(--arc-line);background:#1a1d29;color:#e9eefb;border-radius:12px;padding:11px 16px;font:600 .86rem/1 "Segoe UI",system-ui,sans-serif;cursor:pointer;transition:transform .12s ease,border-color .12s ease,background .12s ease;white-space:nowrap;}',
            '.arc-btn:hover:not(:disabled){border-color:var(--arc-sea);transform:translateY(-1px);}',
            '.arc-btn:disabled{opacity:.45;cursor:not-allowed;}',
            '.arc-btn.primary{background:linear-gradient(135deg,#1f8f6f,#35f0b0);color:#04201a;border-color:transparent;}',
            '.arc-btn.gold{background:linear-gradient(135deg,#8a6a1d,#f5c451);color:#241a02;border-color:transparent;}',
            '.arc-btn.tiny{padding:7px 11px;font-size:.76rem;border-radius:10px;}',
            '.arc-input{background:#0d0f16;border:1px solid var(--arc-line);color:#fff;border-radius:12px;padding:11px 13px;font:600 .86rem/1 "Segoe UI",system-ui,sans-serif;width:92px;text-align:center;}',
            '.arc-select{background:#0d0f16;border:1px solid var(--arc-line);color:#fff;border-radius:12px;padding:11px 13px;font:600 .86rem/1 "Segoe UI",system-ui,sans-serif;max-width:220px;}',
            '.arc-list{display:flex;flex-direction:column;gap:9px;margin-top:6px;max-height:330px;overflow:auto;}',
            '.arc-item{display:flex;justify-content:space-between;align-items:center;gap:12px;border:1px solid var(--arc-line);border-radius:13px;padding:11px 13px;background:rgba(255,255,255,.015);}',
            '.arc-item.mine{border-color:rgba(53,240,176,.5);background:rgba(53,240,176,.07);}',
            '.arc-item .who{font-weight:700;font-size:.88rem;}',
            '.arc-item .meta{font-size:.72rem;color:var(--text-dim);margin-top:3px;}',
            '.arc-chip{display:inline-flex;align-items:center;gap:5px;border-radius:99px;padding:3px 9px;font-size:.68rem;font-weight:800;letter-spacing:.4px;text-transform:uppercase;background:rgba(245,196,81,.14);color:var(--arc-gold);}',
            '.arc-empty{color:var(--text-dim);font-size:.82rem;padding:14px;border:1px dashed var(--arc-line);border-radius:12px;text-align:center;}',
            '.arc-board{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;max-width:290px;margin:6px auto 0;}',
            '.arc-cell{aspect-ratio:1;border-radius:14px;border:1px solid var(--arc-line);background:#0d0f16;color:#fff;font:800 2rem/1 "Segoe UI",system-ui,sans-serif;display:flex;align-items:center;justify-content:center;cursor:pointer;transition:border-color .12s ease,background .12s ease;}',
            '.arc-cell:hover:not(:disabled){border-color:var(--arc-sea);background:#141a20;}',
            '.arc-cell.x{color:var(--arc-sea);}',
            '.arc-cell.o{color:var(--arc-gold);}',
            '.arc-cell:disabled{cursor:default;}',
            '.arc-vs{display:flex;align-items:center;justify-content:center;gap:14px;margin:6px 0 12px;font-weight:800;}',
            '.arc-vs .n{font-size:.92rem;}',
            '.arc-vs .v{color:var(--text-dim);font-size:.72rem;letter-spacing:2px;}',
            '.arc-reflex{display:flex;flex-direction:column;align-items:center;gap:12px;padding:18px 0;}',
            '.arc-lamp{width:96px;height:96px;border-radius:50%;border:2px solid var(--arc-line);background:#14161f;display:flex;align-items:center;justify-content:center;font:800 .72rem/1 "Segoe UI",sans-serif;letter-spacing:1px;color:var(--text-dim);}',
            '.arc-lamp.go{background:radial-gradient(circle,#35f0b0,#0f7a5c);color:#04201a;border-color:transparent;box-shadow:0 0 42px rgba(53,240,176,.55);}',
            '.arc-picks{display:flex;justify-content:center;gap:8px;margin:10px 0;}',
            '.arc-picks button{width:46px;height:46px;border-radius:12px;}',
            '.arc-result{text-align:center;padding:10px 0 4px;}',
            '.arc-result h3{margin:0 0 6px;font-size:1.2rem;}',
            '.arc-result.win h3{color:var(--arc-sea);}',
            '.arc-result.lose h3{color:#ff8f7d;}',
            '.arc-board-tbl{width:100%;border-collapse:collapse;font-size:.82rem;}',
            '.arc-board-tbl th{text-align:left;color:var(--text-dim);font-size:.68rem;text-transform:uppercase;letter-spacing:.9px;padding:6px 8px;border-bottom:1px solid var(--arc-line);}',
            '.arc-board-tbl td{padding:9px 8px;border-bottom:1px solid rgba(255,255,255,.04);}',
            '.arc-board-tbl tr.me td{background:rgba(53,240,176,.06);}',
            '.arc-board-tbl .w{color:var(--arc-gold);font-weight:800;}',
            '.arc-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%) translateY(12px);opacity:0;pointer-events:none;z-index:2147483647;background:#0a1512;color:#dff7ef;border:1px solid rgba(53,240,176,.45);border-radius:12px;padding:11px 18px;font:600 .82rem/1.4 "Segoe UI",sans-serif;max-width:88vw;transition:opacity .2s ease,transform .2s ease;}',
            '.arc-toast.on{opacity:1;transform:translateX(-50%) translateY(0);}',
            '.arc-tabs{display:flex;gap:6px;border-bottom:1px solid var(--arc-line);margin-bottom:14px;flex-wrap:wrap;}',
            '.arc-tabs button{background:none;border:none;border-bottom:2px solid transparent;color:var(--text-dim);font:700 .8rem/1 "Segoe UI",sans-serif;padding:10px 12px;cursor:pointer;letter-spacing:.3px;}',
            '.arc-tabs button.on{color:#fff;border-color:var(--arc-sea);}',
            '.arc-note{font-size:.74rem;color:var(--text-dim);line-height:1.6;border-left:2px solid var(--arc-line);padding-left:10px;margin-top:12px;}'
        ].join('');
        var st = el('style'); st.id = 'arcStyles'; st.textContent = css;
        document.head.appendChild(st);
    }

    function injectNav() {
        if ($('arcNavBtn')) return true;
        var list = $('navList');
        if (!list) return false;
        var b = document.createElement('button');
        b.className = 'nav-item';
        b.id = 'arcNavBtn';
        b.setAttribute('data-view', 'arcade');
        b.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 6h16a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 0 0-4V8a2 2 0 0 1 2-2zm4 4v2h2v-2H8zm0 4v2h2v-2H8zm4-4v2h6v-2h-6zm0 4v2h6v-2h-6z"></path></svg> Fishes Arcade <span class="nav-badge" id="arcNavBadge" style="display:none">0</span>';
        b.addEventListener('click', function () { open(); });
        /* sit right under Resources so the two arcade entries read as a pair */
        var resBtn = list.querySelector('[data-view="games"]');
        var divider = list.querySelector('.nav-divider');
        if (resBtn && resBtn.parentNode === list) list.insertBefore(b, resBtn.nextSibling);
        else if (divider) list.insertBefore(b, divider); else list.appendChild(b);
        return true;
    }

    function panelHost() {
        var p = $('panel-arcade');
        if (p) return p;
        var area = $('contentArea');
        if (!area) return null;
        p = document.createElement('div');
        p.className = 'panel';
        p.id = 'panel-arcade';
        area.appendChild(p);
        p.innerHTML = [
            '<div class="arc-wrap">',
            '  <section class="arc-hero">',
            '    <h1><span class="fish">🐟</span> Fishes Arcade</h1>',
            '    <p>Fishcoin duels: stake a coin, get matched in a random minigame, and the winner takes the pot. Earn one coin for every ten minutes you spend on sp1der.</p>',
            '    <div class="arc-wallet">',
            '      <div class="arc-stat gold"><b id="arcCoins">0</b><span>fishcoins</span></div>',
            '      <div class="arc-stat"><b id="arcWins">0</b><span>duel wins</span></div>',
            '      <div class="arc-stat"><b id="arcLosses">0</b><span>duel losses</span></div>',
            '      <div class="arc-stat"><b id="arcCooldown" class="arc-cool">ready to duel</b><span id="arcCoinHint">next coin in —</span></div>',
            '    </div>',
            '    <div class="arc-coinrail"><i id="arcCoinBar"></i></div>',
            '    <div class="arc-row" style="margin-top:16px;">',
            '      <button class="arc-btn primary" id="arcCreateBtn">Open a challenge</button>',
            '      <input class="arc-input" id="arcStake" type="number" min="1" max="50" step="1" value="1" aria-label="stake">',
            '      <select class="arc-select" id="arcTarget" aria-label="opponent"><option value="">Anyone can accept</option></select>',
            '      <button class="arc-btn" id="arcArcadeBtn">Open the full arcade</button>',
            '    </div>',
            '  </section>',
            '  <div class="arc-grid">',
            '    <section class="arc-card"><div id="arcRoom"></div></section>',
            '    <div style="display:flex;flex-direction:column;gap:16px;">',
            '      <section class="arc-card">',
            '        <h2>Open challenges</h2>',
            '        <p class="sub">Anyone can accept these. Ten minute cooldown after a duel ends.</p>',
            '        <div id="arcLobby" class="arc-list"></div>',
            '      </section>',
            '    </div>',
            '  </div>',
            '  <div class="arc-grid">',
            '    <section class="arc-card">',
            '      <h2>Most wins</h2>',
            '      <p class="sub">Every account starts with 5 fishcoins and earns 1 per 10 active minutes.</p>',
            '      <div id="arcLeaders"></div>',
            '    </section>',
            '    <section class="arc-card">',
            '      <h2>How the duel works</h2>',
            '      <p class="sub">Stake coins, get a random game, win the pot.</p>',
            '      <div class="arc-note">The game is rolled when the challenge opens: tic tac toe, reflex or last pick. Both stakes are held by the server until someone wins, so nobody can back out once the game starts. A draw returns both stakes. After a duel ends both players sit out for ten minutes.</div>',
            '    </section>',
            '  </div>',
            '</div>'
        ].join('');
        wirePanel();
        return p;
    }

    function wirePanel() {
        var create = $('arcCreateBtn');
        if (create && !create._wired) {
            create._wired = true;
            create.addEventListener('click', function () {
                var stake = num($('arcStake') && $('arcStake').value) || 1;
                var target = ($('arcTarget') && $('arcTarget').value) || '';
                createDuel(stake, target);
            });
        }
        var arcadeBtn = $('arcArcadeBtn');
        if (arcadeBtn && !arcadeBtn._wired) {
            arcadeBtn._wired = true;
            arcadeBtn.addEventListener('click', function () {
                try {
                    if (typeof window.openFishesArcadeGate === 'function') window.openFishesArcadeGate();
                    else if (typeof window.openFishesArcade === 'function') window.openFishesArcade();
                    else toast('The full arcade opens from the Resources tab.');
                } catch (e) { toast('Could not open the arcade.'); }
            });
        }
    }

    function isPrimeConsole() {
        try {
            return !!(document.body && document.body.classList.contains('prime-console')) || !!document.querySelector('.pp-console');
        } catch (e) { return false; }
    }

    /* the AI account only ever sees the Prime Console, which hides every panel
       and the sidebar, so it gets its own chip that opens the arcade full screen */
    function ensureConsoleEntry() {
        if (!isPrimeConsole() || $('ppArcade')) return;
        var host = document.querySelector('.pp-cbar') || document.querySelector('#panel-prime');
        if (!host) return;
        var b = document.createElement('button');
        b.id = 'ppArcade';
        b.className = 'pp-chipbtn';
        b.type = 'button';
        b.textContent = '🐟 Fishes Arcade';
        b.addEventListener('click', function () { open(); });
        var anchor = $('ppRefreshBtn') || $('ppBootAI');
        if (anchor && anchor.parentNode === host) host.insertBefore(b, anchor);
        else host.appendChild(b);
    }

    function openConsoleArcade() {
        var p = panelHost(); if (!p) return;
        p.style.cssText = 'display:block !important;position:fixed;inset:0;z-index:9995;background:var(--bg,#0b0d12);overflow:auto;';
        p.classList.add('active');
        var close = $('arcConsoleClose');
        if (!close) {
            var wrap = p.querySelector('.arc-hero');
            if (wrap) {
                close = document.createElement('button');
                close.id = 'arcConsoleClose';
                close.className = 'arc-btn';
                close.textContent = 'Close';
                close.style.cssText = 'position:absolute;top:16px;right:16px;z-index:3;';
                wrap.style.paddingRight = '120px';
                close.addEventListener('click', function () {
                    p.style.cssText = '';
                    p.classList.remove('active');
                    if (p.parentNode) p.parentNode.removeChild(p);
                });
                wrap.appendChild(close);
            }
        }
    }

    function open() {
        panelHost();
        if (isPrimeConsole()) {
            openConsoleArcade();
        } else if (typeof window.showView === 'function') window.showView('arcade');
        var t = $('topbarTitle'); if (t) t.textContent = 'Fishes Arcade';
        var nav = $('arcNavBtn'); if (nav) nav.classList.add('active');
        ensureConsoleEntry();
        ensureWallet().then(function () {
            watchWallet(); watchOpen(); watchTargeted(); resumeActiveDuel(); refreshLeaders();
        });
        paintWallet();
        renderLobby();
        renderRoom();
    }

    /* ---------- lobby ---------- */
    function renderLobby() {
        var box = $('arcLobby'); if (!box) return;
        var rows = (S.targeted || []).map(function (d) { return { d: d, direct: true }; })
            .concat((S.openList || []).map(function (d) { return { d: d, direct: false }; }));
        box.replaceChildren();
        if (!rows.length) {
            box.appendChild(el('div', 'arc-empty', 'No open challenges right now. Open one and it shows up here for everyone.'));
            var badge = $('arcNavBadge'); if (badge) badge.style.display = 'none';
            return;
        }
        rows.slice(0, 24).forEach(function (row) {
            var d = row.d;
            var item = el('div', 'arc-item' + (row.direct ? ' mine' : ''));
            var left = el('div');
            left.appendChild(el('div', 'who', (d.host && d.host.name) || 'Member'));
            var g = GAMES[d.game] || { label: 'Minigame' };
            left.appendChild(el('div', 'meta', (row.direct ? 'challenged you · ' : '') + g.label + ' · ' + clock(Math.max(0, num(d.expiresAt) - nowMs())) + ' left'));
            item.appendChild(left);
            var right = el('div', 'arc-row');
            var chip = el('span', 'arc-chip', '🪙 ' + num(d.stake));
            right.appendChild(chip);
            var btn = el('button', 'arc-btn tiny gold', 'Accept');
            btn.addEventListener('click', function () { acceptDuel(d.id); });
            right.appendChild(btn);
            item.appendChild(right);
            box.appendChild(item);
        });
        var badge = $('arcNavBadge');
        if (badge) {
            var n = (S.targeted || []).length;
            badge.style.display = n ? 'inline-flex' : 'none';
            badge.textContent = String(n);
        }
    }

    /* ---------- duel room ---------- */
    function renderRoom() {
        var box = $('arcRoom'); if (!box) return;
        var d = S.duel;
        if (!d) {
            box.innerHTML = '<h2>Duel table</h2><p class="sub">Open a challenge on the left. When someone accepts, the game appears here and updates live.</p>' +
                '<div class="arc-empty">No duel running.</div>' +
                '<div style="margin-top:14px" class="arc-row"><span class="arc-small">Pick an opponent above, or leave it open to everyone.</span></div>';
            return;
        }
        var side = sideOf(d);
        var g = GAMES[d.game] || { label: 'Minigame', blurb: '' };
        var hostName = (d.host && d.host.name) || 'Host';
        var guestName = (d.guest && d.guest.name) || 'Waiting';
        var head = '<h2>' + esc(g.label) + ' · ' + num(d.stake) + ' coin pot</h2>' +
            '<p class="sub">' + esc(g.blurb) + '</p>' +
            '<div class="arc-vs"><span class="n" style="color:var(--arc-sea)">' + esc(hostName) + '</span><span class="v">VS</span><span class="n" style="color:var(--arc-gold)">' + esc(guestName) + '</span></div>';

        if (d.status === 'open') {
            box.innerHTML = head +
                '<div class="arc-empty">Waiting for an opponent. Your ' + num(d.stake) + ' coin' + (num(d.stake) === 1 ? ' is' : 's are') + ' held until someone accepts.</div>' +
                '<div class="arc-row" style="margin-top:12px;justify-content:center"><button class="arc-btn" id="arcCancelBtn">Withdraw challenge</button></div>';
            var c = $('arcCancelBtn');
            if (c) c.addEventListener('click', function () { cancelDuel(d.id); });
            return;
        }

        if (d.status === 'done') {
            var win = d.winner;
            var mine = win === side;
            var title = win === 'draw' ? 'Draw — stakes returned' : mine ? 'You won the pot' : 'You lost this one';
            var cls = win === 'draw' ? '' : mine ? ' win' : ' lose';
            var delta = win === 'draw' ? 0 : mine ? num(d.stake) : -num(d.stake);
            box.innerHTML = head +
                '<div class="arc-result' + cls + '"><h3>' + esc(title) + '</h3>' +
                '<p class="arc-small">' + (delta > 0 ? '+' + delta + ' fishcoins' : delta < 0 ? delta + ' fishcoins' : 'nothing changed') +
                ' · cooldown 10 minutes</p></div>' +
                '<div class="arc-row" style="justify-content:center;margin-top:10px"><button class="arc-btn primary" id="arcAgainBtn">Back to the lobby</button></div>';
            var back = $('arcAgainBtn');
            if (back) back.addEventListener('click', function () { S.duel = null; S.duelId = null; clearActiveDuel(); renderRoom(); renderLobby(); });
            return;
        }

        if (d.status === 'cancelled') {
            box.innerHTML = head + '<div class="arc-empty">This challenge was withdrawn and the coins returned.</div>';
            return;
        }

        /* playing */
        if (d.game === 'ttt') {
            var board = (d.board || []).slice(0, 9);
            var myMark = side === 'host' ? 'x' : 'o';
            var myTurn = d.turn === side;
            var html = head + '<div class="arc-small" style="text-align:center;margin-bottom:6px">' +
                (myTurn ? 'Your turn (' + myMark.toUpperCase() + ')' : 'Waiting for ' + esc(side === 'host' ? guestName : hostName)) + '</div>' +
                '<div class="arc-board" id="arcBoard"></div>';
            box.innerHTML = html;
            var grid = $('arcBoard');
            board.forEach(function (v, i) {
                var b = el('button', 'arc-cell' + (v ? ' ' + v : ''), v ? v.toUpperCase() : '');
                b.disabled = !!v || !myTurn;
                b.addEventListener('click', function () { playCell(i); });
                grid.appendChild(b);
            });
            return;
        }

        if (d.game === 'reflex') {
            var signalAt = num(d.signalAt);
            var wait = signalAt - nowMs();
            var myTap = (d.taps || {})[side];
            var otherTap = (d.taps || {})[side === 'host' ? 'guest' : 'host'];
            box.innerHTML = head +
                '<div class="arc-reflex"><div class="arc-lamp' + (wait <= 0 ? ' go' : '') + '" id="arcLamp">' + (wait <= 0 ? 'TAP' : 'WAIT') + '</div>' +
                '<button class="arc-btn primary" id="arcTapBtn"' + (wait > 0 || myTap !== undefined ? ' disabled' : '') + '>' +
                (myTap !== undefined ? 'Locked in' : 'Tap now') + '</button>' +
                '<div class="arc-small" id="arcReflexHint">' + (wait > 0 ? 'Light turns in ' + clock(wait) : myTap !== undefined ? 'Your time: ' + (myTap >= 999999 ? 'false start' : myTap + 'ms') : 'Tap the moment it turns') + '</div>' +
                '<div class="arc-small">' + (otherTap !== undefined ? 'Opponent locked in' : 'Opponent still waiting') + '</div></div>';
            var tapBtn = $('arcTapBtn');
            if (tapBtn) tapBtn.addEventListener('click', tapReflex);
            return;
        }

        if (d.game === 'pick') {
            var minePick = (d.picks || {})[side];
            var otherPick = (d.picks || {})[side === 'host' ? 'guest' : 'host'];
            var roll = 1 + (Math.abs(num(d.startAt)) % 5);
            var picksHtml = '<div class="arc-picks">';
            for (var n = 1; n <= 5; n++) {
                picksHtml += '<button class="arc-btn' + (minePick === n ? ' primary' : '') + '" data-pick="' + n + '"' + (minePick ? ' disabled' : '') + '>' + n + '</button>';
            }
            picksHtml += '</div>';
            box.innerHTML = head + picksHtml +
                '<div class="arc-small" style="text-align:center">' +
                (minePick ? 'You picked ' + minePick + '. ' : 'Pick a number from 1 to 5. ') +
                (otherPick ? 'Opponent has picked.' : 'Waiting for your opponent.') + '</div>';
            Array.prototype.forEach.call(box.querySelectorAll('[data-pick]'), function (b) {
                b.addEventListener('click', function () { submitPick(num(b.getAttribute('data-pick'))); });
            });
            return;
        }
    }

    /* ---------- leaderboard ---------- */
    async function refreshLeaders() {
        var box = $('arcLeaders'); if (!box) return;
        var db = fdb(); if (!db) return;
        box.innerHTML = '<div class="arc-empty">Loading…</div>';
        try {
            var snap = await db.collection('users').orderBy('duelWins', 'desc').limit(12).get();
            var rows = [];
            snap.forEach(function (doc) {
                var d = doc.data() || {};
                if (num(d.duelWins) > 0) rows.push({ uid: doc.id, name: String(d.username || d.displayName || 'Member'), wins: num(d.duelWins), losses: num(d.duelLosses) });
            });
            if (!rows.length) { box.innerHTML = '<div class="arc-empty">No duels won yet. The first pot is still out there.</div>'; return; }
            var t = el('table', 'arc-board-tbl');
            var thead = el('thead');
            var hr = el('tr');
            ['#', 'Player', 'Wins', 'Losses'].forEach(function (h) { hr.appendChild(el('th', null, h)); });
            thead.appendChild(hr); t.appendChild(thead);
            var tb = el('tbody');
            var u = me();
            rows.forEach(function (r, i) {
                var tr = el('tr', u && r.uid === u.uid ? 'me' : '');
                tr.appendChild(el('td', null, String(i + 1)));
                tr.appendChild(el('td', null, r.name));
                var w = el('td', 'w', String(r.wins)); tr.appendChild(w);
                tr.appendChild(el('td', null, String(r.losses)));
                tb.appendChild(tr);
            });
            t.appendChild(tb);
            box.replaceChildren(t);
        } catch (e) {
            box.innerHTML = '<div class="arc-empty">Could not read the leaderboard — ' + esc(describe(e)) + '</div>';
        }
    }

    /* ---------- targets ---------- */
    function refreshTargets() {
        var sel = $('arcTarget'); if (!sel) return;
        var people = onlinePeople();
        var cur = sel.value;
        sel.replaceChildren();
        var any = el('option', null, 'Anyone can accept'); any.value = '';
        sel.appendChild(any);
        people.forEach(function (p) {
            var o = el('option', null, p.name); o.value = p.uid; sel.appendChild(o);
        });
        if (cur && Array.prototype.some.call(sel.options, function (o) { return o.value === cur; })) sel.value = cur;
    }

    /* ---------- boot ---------- */
    function boot() {
        injectCss();
        injectNav();
        ensureConsoleEntry();
        panelHost();
        if (!S.clockTimer) {
            S.clockTimer = setInterval(function () {
                ensureConsoleEntry();
                paintWallet();
                renderLobby();
                var d = S.duel;
                if (d && d.status === 'playing' && d.game === 'reflex') renderRoom();
            }, 1000);
        }
        if (!S.tickTimer) {
            S.tickTimer = setInterval(function () {
                awardCoins();
                refreshTargets();
            }, 60000);
        }
        awardCoins();
        refreshTargets();
        watchTargeted();
    }

    function onAuth() {
        ensureWallet().then(function () {
            watchWallet(); watchTargeted(); resumeActiveDuel(); refreshTargets();
        });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();

    try {
        firebase.auth().onAuthStateChanged(function (u) {
            if (u) onAuth();
            else {
                if (S.unsubWallet) { try { S.unsubWallet(); } catch (e) { } S.unsubWallet = null; }
                if (S.unsubOpen) { try { S.unsubOpen(); } catch (e) { } S.unsubOpen = null; }
                if (S.unsubTargeted) { try { S.unsubTargeted(); } catch (e) { } S.unsubTargeted = null; }
                if (S.unsubDuel) { try { S.unsubDuel(); } catch (e) { } S.unsubDuel = null; }
                S.profile = null; S.duel = null; S.duelId = null;
                paintWallet(); renderLobby(); renderRoom();
            }
        });
    } catch (e) { }

    window.FishArcade = {
        installed: true,
        version: VERSION,
        open: open,
        state: S,
        coins: function () { return num((S.profile || {}).coins); },
        create: createDuel,
        accept: acceptDuel,
        cancel: cancelDuel,
        cell: playCell,
        tap: tapReflex,
        pick: submitPick,
        award: awardCoins,
        refresh: refreshLeaders,
        render: renderRoom,
        people: onlinePeople
    };
})();
