/* =========================================================================
   FISHES ARCADE 2.0  ·  fishcoin duels, casino mode, direct challenges
   -------------------------------------------------------------------------
   What this module owns
     - the Fishes Arcade sidebar tab and its panel
     - the wallet: fishcoins (earned by being active) + Sp1der Credits
     - duels: open challenges and challenges sent straight at one person,
       which pop up on their screen wherever they are in the app
     - the games: tic tac toe, reflex, lucky pick, plus the casino floor
       (coin flip, blackjack, slots, roulette, poker, UNO)
     - quick play against the house for the solo casino games
     - two leaderboards: most fishcoins and most duel wins
     - the coin exchange: 100 fishcoins -> 10 Sp1der Credits

   Data model (Firestore)
     users/{uid}   coins, credits, coinSecBase, activeSecTotal, duelWins,
                   duelLosses, casinoWins, duelCooldownUntil, duelLockUntil,
                   activeDuel, casinoMode
     duels/{id}    the shared game document; every move is a transaction so
                   two players can never settle the same pot twice
   ========================================================================= */
(function () {
    'use strict';
    if (window.FishArcade && window.FishArcade.v2) return;

    var VERSION = '2.0.0';
    var START_COINS = 5;
    var COIN_SECONDS = 600;                 /* 10 active minutes per fishcoin */
    var DUEL_COOLDOWN_MS = 0;              /* no wait between duels */
    var CASINO_COOLDOWN_MS = 5000;         /* five seconds between casino rounds */
    var COINS_PER_TICK = 10;               /* fishcoins handed out each interval */
    var OPEN_TTL_MS = 10 * 60 * 1000;
    var LOCK_MS = 3 * 60 * 1000;
    /* no stake ceiling — the wallet balance is the only limit */
    var EX_COINS = 100, EX_CREDITS = 10;

    var GAMES = {
        ttt: { label: 'Tic Tac Toe', icon: '❌', blurb: 'Three in a row takes the pot.', casino: false },
        reflex: { label: 'Reflex', icon: '⚡', blurb: 'Tap the moment the light turns. Fastest hand wins.', casino: false },
        pick: { label: 'Lucky Pick', icon: '🎲', blurb: 'Both pick 1-10. Lowest roll wins.', casino: false },
        coinflip: { label: 'Coin Flip', icon: '🪙', blurb: 'Heads or tails. Winner takes the whole pot.', casino: true },
        blackjack: { label: 'Blackjack', icon: '🃏', blurb: 'Closest to 21 without going over.', casino: true },
        slots: { label: 'Slots', icon: '🎰', blurb: 'Three reels each. The bigger payout wins.', casino: true },
        roulette: { label: 'Roulette', icon: '🎡', blurb: 'Place a bet, spin the wheel, biggest payout wins.', casino: true },
        poker: { label: 'Poker', icon: '♠️', blurb: 'Five card showdown. Best hand takes it.', casino: true },
        uno: { label: 'UNO', icon: '🎴', blurb: 'Match the colour or number. First empty hand wins.', casino: true }
    };
    var BASE_GAMES = ['ttt', 'reflex', 'pick'];
    var CASINO_GAMES = ['coinflip', 'blackjack', 'slots', 'roulette', 'poker', 'uno'];
    var SOLO_GAMES = ['coinflip', 'slots', 'roulette', 'blackjack'];

    /* ---------------------------------------------------------------- */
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
    function fdb() { try { return firebase.firestore(); } catch (e) { return null; } }
    function me() { try { return firebase.auth().currentUser; } catch (e) { return null; } }
    function inc(n) { try { return firebase.firestore.FieldValue.increment(n); } catch (e) { return n; } }
    function myName(user) {
        user = user || me();
        if (!user) return 'Member';
        var p = S.profile || {};
        return String(p.username || user.displayName || (user.email || 'Member').split('@')[0]);
    }
    function toast(msg) {
        if (typeof window.toast === 'function') { try { window.toast(String(msg)); return; } catch (e) { } }
        var b = $('arcToast');
        if (!b) { b = el('div'); b.id = 'arcToast'; b.className = 'arc-toast'; document.body.appendChild(b); }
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
    function fmt(n) { try { return num(n).toLocaleString(); } catch (e) { return String(n); } }

    /* deterministic randomness so both players see the same deal */
    function mulberry32(seed) {
        var a = (seed >>> 0) || 1;
        return function () {
            a |= 0; a = (a + 0x6D2B79F5) | 0;
            var t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }
    function shuffle(list, rnd) {
        var a = list.slice();
        for (var i = a.length - 1; i > 0; i--) {
            var j = Math.floor(rnd() * (i + 1));
            var t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a;
    }
    function pickGame(casinoOn) {
        var pool = casinoOn ? BASE_GAMES.concat(CASINO_GAMES) : BASE_GAMES.slice();
        return pool[Math.floor(Math.random() * pool.length)];
    }
    function describe(e) {
        var m = String((e && (e.code || e.message)) || e || 'unknown error');
        if (/permission-denied/i.test(m)) return 'the database denied that write (check the users/duels rules)';
        if (/unavailable|deadline|network/i.test(m)) return 'the network dropped, try again';
        return m;
    }

    var S = {
        installed: false, v2: true, profile: null, duelId: null, duel: null,
        unsub: {}, openList: [], targeted: [], online: [], stake: 1, targetUid: '',
        targetQuery: '', searchResults: [], busy: false, tab: 'duels', boardTab: 'coins',
        lastErr: '', clockTimer: null, tickTimer: null, overlay: false, popupId: '',
        dismissed: {}, call: 'heads', game: 'random', casinoMode: false, soloBet: 'red',
        soloNumber: 17, lastSolo: null, confetti: 0, leaders: { coins: [], wins: [], casino: [] },
        lbBusy: false, solBusy: false
    };

    /* =================================================================
       1. WALLET  ·  coins, credits, exchange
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
                if (typeof d.credits !== 'number') patch.credits = 0;
                if (typeof d.duelWins !== 'number') patch.duelWins = 0;
                if (typeof d.duelLosses !== 'number') patch.duelLosses = 0;
                if (typeof d.casinoWins !== 'number') patch.casinoWins = 0;
                if (typeof d.coinSecBase !== 'number') patch.coinSecBase = num(d.activeSecTotal);
                if (typeof d.duelCooldownUntil !== 'number') patch.duelCooldownUntil = 0;
                if (typeof d.duelLockUntil !== 'number') patch.duelLockUntil = 0;
                if (typeof d.casinoMode !== 'boolean') patch.casinoMode = false;
                if (Object.keys(patch).length) tx.set(ref, patch, { merge: true });
            });
        } catch (e) { S.lastErr = describe(e); }
    }

    /* one coin per ten active minutes; base stops history paying out twice */
    async function awardCoins() {
        var u = me(); if (!u) return;
        var ref = userRef(u.uid); if (!ref) return;
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(ref);
                var d = snap.exists ? (snap.data() || {}) : {};
                var total = num(d.activeSecTotal), base = num(d.coinSecBase);
                var earn = Math.floor((total - base) / COIN_SECONDS) * COINS_PER_TICK;
                if (earn > 0) {
                    tx.set(ref, {
                        coins: num(d.coins) + earn,
                        coinSecBase: base + (earn / COINS_PER_TICK) * COIN_SECONDS,
                        lastCoinAt: nowMs()
                    }, { merge: true });
                }
            });
        } catch (e) { /* offline: the counter keeps running locally */ }
    }

    function watchWallet() {
        var u = me(); if (!u) return;
        if (S.unsub.wallet) { try { S.unsub.wallet(); } catch (e) { } S.unsub.wallet = null; }
        var ref = userRef(u.uid); if (!ref) return;
        S.unsub.wallet = ref.onSnapshot(function (snap) {
            S.profile = snap.exists ? (snap.data() || {}) : {};
            S.casinoMode = !!S.profile.casinoMode;
            paintWallet();
            if (S.duel) renderRoom();
        }, function () { });
    }

    function paintWallet() {
        var d = S.profile || {};
        var coins = num(d.coins), credits = num(d.credits);
        var total = num(d.activeSecTotal), base = num(d.coinSecBase);
        var into = Math.max(0, total - base) % COIN_SECONDS;
        var left = COIN_SECONDS - into;
        var duelLeft = Math.max(0, num(d.duelCooldownUntil) - nowMs());
        var casinoLeft = Math.max(0, num(d.casinoCooldownUntil) - nowMs());
        var cdLeft = Math.max(duelLeft, casinoLeft);
        var cdIsCasino = casinoLeft >= duelLeft && casinoLeft > 0;
        var setIf = function (id, v) { var e = $(id); if (e && e.textContent !== String(v)) e.textContent = String(v); };
        setIf('arcCoins', fmt(coins));
        setIf('arcCoins2', fmt(coins));
        setIf('arcCredits', fmt(credits));
        setIf('arcCredits2', fmt(credits));
        setIf('arcWins', fmt(num(d.duelWins)));
        setIf('arcLosses', fmt(num(d.duelLosses)));
        setIf('arcCasinoWins', fmt(num(d.casinoWins)));
        setIf('arcCoinHint', 'next ' + COINS_PER_TICK + ' in ' + clock(left * 1000));
        var bar = $('arcCoinBar');
        if (bar) bar.style.width = Math.round((into / COIN_SECONDS) * 100) + '%';
        var cdEl = $('arcCooldown');
        if (cdEl) {
            cdEl.textContent = cdLeft > 0 ? ((cdIsCasino ? 'casino cooldown · ' : 'cooldown · ') + clock(cdLeft)) : 'ready to duel';
            cdEl.classList.toggle('cool', cdLeft > 0);
        }
        ['arcCreateBtn', 'arcQuickBtn', 'arcSoloBtn'].forEach(function (id) {
            var b = $(id); if (b) b.disabled = cdLeft > 0 || coins < 1 || S.busy || S.solBusy;
        });
        var max = Math.max(1, coins || 1);
        ['arcStake', 'arcCzStake'].forEach(function (id) {
            var box = $(id); if (!box) return;
            box.max = String(max);
            if (num(box.value) > max) box.value = String(max);
        });
        var cs = $('arcCasinoToggle');
        if (cs) {
            cs.classList.toggle('on', S.casinoMode);
            cs.setAttribute('aria-pressed', String(S.casinoMode));
            cs.textContent = S.casinoMode ? '🎰 Casino mode ON' : '🎰 Casino mode OFF';
        }
        var ex = $('arcExCoin');
        if (ex) ex.textContent = fmt(coins);
    }

    async function exchange(nCoins) {
        nCoins = Math.max(EX_COINS, Math.round(num(nCoins) / EX_COINS) * EX_COINS);
        var u = me(); if (!u) { toast('Sign in first.'); return; }
        if (S.busy) return;
        S.busy = true;
        try {
            var credits = (nCoins / EX_COINS) * EX_CREDITS;
            await fdb().runTransaction(async function (tx) {
                var ref = userRef(u.uid);
                var snap = await tx.get(ref);
                var d = snap.exists ? (snap.data() || {}) : {};
                if (num(d.coins) < nCoins) throw new Error('coins');
                tx.set(ref, {
                    coins: num(d.coins) - nCoins,
                    credits: num(d.credits) + credits,
                    coinsExchanged: inc(nCoins),
                    creditsFromCoins: inc(credits),
                    updatedAt: nowMs()
                }, { merge: true });
            });
            toast('Exchanged ' + fmt(nCoins) + ' fishcoins for ' + fmt(credits) + ' credits.');
            coinSound(880);
        } catch (e) {
            toast(String((e && e.message) === 'coins') ? 'Not enough fishcoins for that exchange.' : ('Exchange failed — ' + describe(e)));
        } finally { S.busy = false; paintWallet(); }
    }

    async function toggleCasino() {
        var u = me(); if (!u) { toast('Sign in first.'); return; }
        var next = !S.casinoMode;
        S.casinoMode = next;
        try { await userRef(u.uid).set({ casinoMode: next, updatedAt: nowMs() }, { merge: true }); } catch (e) { }
        paintWallet();
        toast(next ? 'Casino mode on — the casino floor is open.' : 'Casino mode off.');
        if (next) setTab('casino');
    }

    /* =================================================================
       2. DUELS  ·  shared document, every move is a transaction
       ================================================================= */
    function duelsCol() { var db = fdb(); return db ? db.collection('duels') : null; }

    function sideOf(d) {
        var u = me(); if (!u || !d) return null;
        if (d.host && d.host.uid === u.uid) return 'host';
        if (d.guest && d.guest.uid === u.uid) return 'guest';
        return null;
    }
    function other(side) { return side === 'host' ? 'guest' : 'host'; }

    function watchDuel(id) {
        if (S.unsub.duel) { try { S.unsub.duel(); } catch (e) { } S.unsub.duel = null; }
        S.duelId = id || null;
        S.duel = null;
        if (!id) { renderRoom(); return; }
        var col = duelsCol(); if (!col) return;
        S.unsub.duel = col.doc(id).onSnapshot(function (snap) {
            S.duel = snap.exists ? Object.assign({ id: snap.id }, snap.data()) : null;
            if (!S.duel) { S.duelId = null; }
            var side = sideOf(S.duel);
            if (S.duel && S.duel.status === 'playing' && side) {
                if (!S.overlay) openOverlay();
                if (S.duel.game === 'coinflip') coinSound(660);
            }
            paintDuel();
            /* an open challenge that timed out still holds the host's stake, so
               close it as soon as its own host sees it again */
            if (S.duel && S.duel.status === 'open' && sideOf(S.duel) === 'host'
                && num(S.duel.expiresAt) && nowMs() > num(S.duel.expiresAt)) {
                if (!S._expired) S._expired = {};
                if (!S._expired[S.duel.id]) { S._expired[S.duel.id] = true; cancelDuel(S.duel.id); }
            }
            if (S.duel && S.duel.status === 'done') {
                clearActiveDuel();
                if (S.duel.winner && S.duel.winner === side) confettiBurst();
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

    function baseDuelDoc(game, stake, targetUid, hostName, uid) {
        var t = nowMs();
        var doc = {
            v: 2, status: 'open', game: game, stake: stake,
            host: { uid: uid, name: hostName }, guest: null,
            targetUid: targetUid || null,
            createdAt: t, updatedAt: t, expiresAt: t + OPEN_TTL_MS,
            seed: 0
        };
        if (game === 'coinflip') doc.call = (S.call === 'tails' ? 'tails' : 'heads');
        return doc;
    }

    /* the shared state each game starts with once the second player joins */
    function initGameState(game, seed) {
        var out = {};
        var rnd = mulberry32(seed);
        if (game === 'ttt') {
            out.board = ['', '', '', '', '', '', '', '', ''];
            out.turn = 'host';
        } else if (game === 'reflex') {
            out.taps = {};
        } else if (game === 'pick') {
            out.picks = {};
        } else if (game === 'blackjack') {
            var deck = shuffle(standardDeck(), rnd);
            out.deck = deck;
            out.hands = { host: [deck[0], deck[2]], guest: [deck[1], deck[3]] };
            out.dealer = [deck[4], deck[5]];
            out.deck = deck.slice(6);
            out.stood = { host: false, guest: false };
            out.turn = 'host';
        } else if (game === 'poker') {
            var pk = shuffle(standardDeck(), rnd);
            out.hands = { host: pk.slice(0, 5), guest: pk.slice(5, 10) };
            out.deck = pk.slice(10);
            out.revealed = { host: false, guest: false };
        } else if (game === 'slots') {
            out.reels = {}; out.points = {};
        } else if (game === 'roulette') {
            out.bets = {};
        } else if (game === 'uno') {
            var deck2 = shuffle(unoDeck(), rnd);
            var hands = { host: deck2.slice(0, 7), guest: deck2.slice(7, 14) };
            var rest = deck2.slice(14);
            var top = rest.shift();
            while (top.charAt(0) === 'W') { rest.push(top); top = rest.shift(); }
            out.hands = hands;
            out.deck = rest;
            out.discard = [top];
            out.color = top.charAt(0);
            out.turn = 'host';
            out.drawn = {};
        } else if (game === 'coinflip') {
            out.flipSeed = seed;
        }
        return out;
    }

    async function createDuel(stake, targetUid, gameKey) {
        var u = me();
        if (!u) { toast('Sign in first.'); return false; }
        if (S.busy) return false;
        stake = Math.max(1, Math.round(num(stake) || 1));
        var game = (gameKey && gameKey !== 'random' && GAMES[gameKey]) ? gameKey : pickGame(S.casinoMode);
        if (GAMES[game].casino && !S.casinoMode) {
            toast('Turn on Casino Mode to play ' + GAMES[game].label + '.');
            return false;
        }
        if (targetUid && targetUid === u.uid) { toast('You cannot challenge yourself.'); return false; }
        S.busy = true; paintWallet();
        try {
            var ref = userRef(u.uid), col = duelsCol();
            var id = null;
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(ref);
                var d = snap.exists ? (snap.data() || {}) : {};
                var coins = num(d.coins);
                var t = nowMs();
                if (num(d.duelCooldownUntil) > t) throw new Error('cool:' + (num(d.duelCooldownUntil) - t));
                if (GAMES[game] && GAMES[game].casino && num(d.casinoCooldownUntil) > t) throw new Error('cool:' + (num(d.casinoCooldownUntil) - t));
                if (num(d.duelLockUntil) > t) throw new Error('locking');
                if (coins < stake) throw new Error('coins');
                var doc = col.doc();
                id = doc.id;
                tx.set(doc, baseDuelDoc(game, stake, targetUid, myName(u), u.uid));
                tx.set(ref, {
                    coins: coins - stake, duelLockUntil: t + LOCK_MS,
                    activeDuel: id, updatedAt: t
                }, { merge: true });
            });
            S.stake = stake;
            watchDuel(id);
            if (targetUid) {
                toast('Challenge sent — ' + GAMES[game].label + ' · ' + stake + ' fishcoin pot.');
                pushNotification(targetUid, 'duel', 'Duel challenge', myName(u) + ' challenged you to ' + GAMES[game].label + ' for ' + stake + ' fishcoins.');
            } else {
                toast('Challenge open — ' + stake + ' coin' + (stake === 1 ? '' : 's') + ' on ' + GAMES[game].label + '.');
            }
            return true;
        } catch (e) {
            var m = String((e && e.message) || e);
            if (m.indexOf('cool:') === 0) toast('Casino cooldown — ' + clock(num(m.slice(5))) + ' left.');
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
                if (GAMES[d.game] && GAMES[d.game].casino && num(mine.casinoCooldownUntil) > t) throw new Error('cool:' + (num(mine.casinoCooldownUntil) - t));
                if (num(mine.duelLockUntil) > t) throw new Error('locking');
                var stake = num(d.stake);
                if (num(mine.coins) < stake) throw new Error('coins');
                if (GAMES[d.game] && GAMES[d.game].casino && !mine.casinoMode) throw new Error('casino');
                var seed = Math.floor(Math.random() * 900000000) + 1;
                var patch = {
                    status: 'playing', guest: { uid: u.uid, name: myName(u) },
                    startAt: t, signalAt: t + 1400 + Math.floor(Math.random() * 2000),
                    seed: seed, updatedAt: t
                };
                if (d.game === 'coinflip') patch.flip = (mulberry32(seed)() < 0.5 ? 'heads' : 'tails');
                var st = initGameState(d.game, seed);
                for (var k in st) if (Object.prototype.hasOwnProperty.call(st, k)) patch[k] = st[k];
                tx.set(dref, patch, { merge: true });
                tx.set(ref, {
                    coins: num(mine.coins) - stake, duelLockUntil: t + LOCK_MS,
                    activeDuel: id, updatedAt: t
                }, { merge: true });
                if (d.game === 'coinflip') {
                    var r = patch.flip;
                    var hostWins = (d.call === r);
                    settle(tx, dref, { host: d.host, guest: { uid: u.uid, name: myName(u) }, stake: stake, game: 'coinflip' },
                        hostWins ? 'host' : 'guest');
                }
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
                coins: 'Not enough fishcoins for that stake.',
                casino: 'This is a casino duel — turn on Casino Mode to accept.'
            };
            if (m.indexOf('cool:') === 0) toast('Casino cooldown — ' + clock(num(m.slice(5))) + ' left.');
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
                if (d.host && d.host.uid === u.uid) {
                    if (d.status === 'playing' && d.guest) { settle(tx, dref, d, 'guest'); return; }
                    if (d.status !== 'open') throw new Error('notopen');
                    var us = await tx.get(userRef(u.uid));
                    var mine = us.exists ? (us.data() || {}) : {};
                    tx.set(dref, { status: 'cancelled', updatedAt: nowMs() }, { merge: true });
                    tx.set(userRef(u.uid), {
                        coins: num(mine.coins) + num(d.stake),
                        duelLockUntil: 0, activeDuel: '', updatedAt: nowMs()
                    }, { merge: true });
                } else if (d.guest && d.guest.uid === u.uid && d.status === 'playing') {
                    /* walking out of a running game forfeits the pot to the opponent */
                    settle(tx, dref, d, 'host');
                } else {
                    throw new Error('notyours');
                }
            });
            S.duelId = null; S.duel = null;
            toast('Duel closed.');
            renderRoom(); renderLobby();
            return true;
        } catch (e) {
            var m = String((e && e.message) || e);
            toast(m === 'notopen' ? 'That duel already started.' : ('Could not close it — ' + describe(e)));
            return false;
        }
    }

    /* Move both wallets + close the duel. Only the duel doc is read here; the
       wallets move with increments so a settle can never depend on another
       account being readable. */
    function settle(tx, dref, d, winnerSide) {
        var t = nowMs();
        var stake = num(d.stake);
        var isCasino = !!(GAMES[d.game] && GAMES[d.game].casino);
        if (!d.host || !d.guest) { tx.set(dref, { status: 'done', winner: 'draw', updatedAt: t }, { merge: true }); return; }
        var hostRef = userRef(d.host.uid), guestRef = userRef(d.guest.uid);
        var cool = t + DUEL_COOLDOWN_MS;
        var done = { duelCooldownUntil: cool, duelLockUntil: 0, activeDuel: '', updatedAt: t };
        if (isCasino) done.casinoCooldownUntil = t + CASINO_COOLDOWN_MS;
        if (winnerSide === 'host') {
            tx.set(hostRef, Object.assign({ coins: inc(stake * 2), duelWins: inc(1) }, isCasino ? { casinoWins: inc(1) } : {}, done), { merge: true });
            tx.set(guestRef, Object.assign({ duelLosses: inc(1) }, done), { merge: true });
        } else if (winnerSide === 'guest') {
            tx.set(guestRef, Object.assign({ coins: inc(stake * 2), duelWins: inc(1) }, isCasino ? { casinoWins: inc(1) } : {}, done), { merge: true });
            tx.set(hostRef, Object.assign({ duelLosses: inc(1) }, done), { merge: true });
        } else {
            tx.set(hostRef, Object.assign({ coins: inc(stake) }, done), { merge: true });
            tx.set(guestRef, Object.assign({ coins: inc(stake) }, done), { merge: true });
        }
        tx.set(dref, { status: 'done', winner: winnerSide, finishedAt: t, updatedAt: t }, { merge: true });
    }

    /* =================================================================
       3. GAME ENGINES
       ================================================================= */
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
                var board = (dd.board || ['', '', '', '', '', '', '', '', '']).slice(0, 9);
                if (board[index]) throw new Error('taken');
                board[index] = side === 'host' ? 'x' : 'o';
                var w = tttWinner(board);
                if (w === 'x') return settle(tx, dref, dd, 'host');
                if (w === 'o') return settle(tx, dref, dd, 'guest');
                if (w === 'draw') return settle(tx, dref, dd, 'draw');
                tx.set(dref, { board: board, turn: other(side), updatedAt: nowMs() }, { merge: true });
            });
        } catch (e) {
            var m = String((e && e.message) || e);
            if (m === 'taken') toast('That square is taken.');
            else if (m === 'turn') toast('Wait for your turn.');
            else if (m !== 'over') toast('Move rejected — ' + describe(e));
        }
    }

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
                if (taps[side] !== undefined) return;
                var signalAt = num(dd.signalAt);
                taps[side] = at < signalAt ? 999999 : at - signalAt;
                if (taps.host !== undefined && taps.guest !== undefined) {
                    if (taps.host === taps.guest) return settle(tx, dref, dd, 'draw');
                    return settle(tx, dref, dd, taps.host < taps.guest ? 'host' : 'guest');
                }
                tx.set(dref, { taps: taps, updatedAt: nowMs() }, { merge: true });
            });
        } catch (e) {
            if (String((e && e.message) || e) !== 'over') toast('Tap rejected — ' + describe(e));
        }
    }

    async function submitPick(n) {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'pick') return;
        var side = sideOf(d); if (!side) return;
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        n = Math.max(1, Math.min(10, Math.round(num(n))));
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                var picks = Object.assign({}, dd.picks || {});
                if (picks[side] !== undefined) return;
                picks[side] = n;
                if (picks.host !== undefined && picks.guest !== undefined) {
                    var roll = 1 + (Math.abs(num(dd.startAt)) % 10);
                    var dh = Math.abs(picks.host - roll), dg = Math.abs(picks.guest - roll);
                    if (dh === dg) return settle(tx, dref, dd, 'draw');
                    return settle(tx, dref, dd, dh < dg ? 'host' : 'guest');
                }
                tx.set(dref, { picks: picks, updatedAt: nowMs() }, { merge: true });
            });
        } catch (e) {
            if (String((e && e.message) || e) !== 'over') toast('Pick rejected — ' + describe(e));
        }
    }

    /* ---------- cards ---------- */
    var SUITS = ['S', 'H', 'D', 'C'];
    var RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
    function standardDeck() {
        var out = [];
        for (var s = 0; s < SUITS.length; s++) for (var r = 0; r < RANKS.length; r++) out.push(RANKS[r] + SUITS[s]);
        return out;
    }
    function cardText(c) {
        var r = c.charAt(0), s = c.charAt(1);
        if (r === 'T') r = '10';
        var suit = s === 'S' ? '♠' : s === 'H' ? '♥' : s === 'D' ? '♦' : '♣';
        return r + suit;
    }
    function cardRed(c) { return c.charAt(1) === 'H' || c.charAt(1) === 'D'; }
    function bjValue(cards) {
        var total = 0, aces = 0;
        (cards || []).forEach(function (c) {
            var r = c.charAt(0);
            if (r === 'A') { total += 11; aces++; }
            else if (r === 'T' || r === 'J' || r === 'Q' || r === 'K') total += 10;
            else total += num(r);
        });
        while (total > 21 && aces > 0) { total -= 10; aces--; }
        return total;
    }
    function bjSoft(cards) {
        var total = 0, aces = 0;
        (cards || []).forEach(function (c) {
            var r = c.charAt(0);
            if (r === 'A') { total += 11; aces++; } else if (r === 'T' || r === 'J' || r === 'Q' || r === 'K') total += 10; else total += num(r);
        });
        return total <= 21 && aces > 0;
    }

    /* 0 high card … 8 straight flush; tiebreak array compares in order */
    function pokerScore(cards) {
        var ranks = [], suits = {}, counts = {};
        cards.forEach(function (c) {
            var r = c.charAt(0), s = c.charAt(1);
            ranks.push(RANKS.indexOf(r) + 2);
            suits[s] = (suits[s] || 0) + 1;
            counts[r] = (counts[r] || 0) + 1;
        });
        ranks.sort(function (a, b) { return b - a; });
        var flush = Object.keys(suits).some(function (k) { return suits[k] === 5; });
        var uniq = ranks.filter(function (v, i, a) { return a.indexOf(v) === i; });
        var straight = false, high = 0;
        if (uniq.length === 5) {
            if (uniq[0] - uniq[4] === 4) { straight = true; high = uniq[0]; }
            else if (uniq.join(',') === '14,5,4,3,2') { straight = true; high = 5; }
        }
        var groups = Object.keys(counts).map(function (r) { return { r: RANKS.indexOf(r) + 2, n: counts[r] }; })
            .sort(function (a, b) { return b.n - a.n || b.r - a.r; });
        if (straight && flush) return { cat: 8, tie: [high] };
        if (groups[0].n === 4) return { cat: 7, tie: [groups[0].r, groups[1].r] };
        if (groups[0].n === 3 && groups[1] && groups[1].n === 2) return { cat: 6, tie: [groups[0].r, groups[1].r] };
        if (flush) return { cat: 5, tie: ranks };
        if (straight) return { cat: 4, tie: [high] };
        if (groups[0].n === 3) return { cat: 3, tie: [groups[0].r, groups[1].r, groups[2].r] };
        if (groups[0].n === 2 && groups[1] && groups[1].n === 2) return { cat: 2, tie: [groups[0].r, groups[1].r, groups[2].r] };
        if (groups[0].n === 2) return { cat: 1, tie: [groups[0].r, groups[1].r, groups[2].r, groups[3].r] };
        return { cat: 0, tie: ranks };
    }
    function pokerName(sc) {
        return ['High card', 'Pair', 'Two pair', 'Three of a kind', 'Straight', 'Flush', 'Full house', 'Four of a kind', 'Straight flush'][sc.cat];
    }
    function cmpScore(a, b) {
        if (a.cat !== b.cat) return a.cat - b.cat;
        for (var i = 0; i < Math.max(a.tie.length, b.tie.length); i++) {
            var x = a.tie[i] || 0, y = b.tie[i] || 0;
            if (x !== y) return x - y;
        }
        return 0;
    }

    /* ---------- blackjack moves ---------- */
    async function bjAct(action) {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'blackjack') return;
        var side = sideOf(d); if (!side) return;
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                if (dd.turn !== side) throw new Error('turn');
                var deck = (dd.deck || []).slice();
                var hands = { host: (dd.hands.host || []).slice(), guest: (dd.hands.guest || []).slice() };
                var stood = Object.assign({}, dd.stood || {});
                if (stood[side]) return;
                if (action === 'hit') {
                    if (!deck.length) throw new Error('empty');
                    hands[side].push(deck.shift());
                    if (bjValue(hands[side]) > 21) stood[side] = true;
                } else {
                    stood[side] = true;
                }
                var bothDone = stood.host && stood.guest;
                if (!bothDone) {
                    tx.set(dref, {
                        deck: deck, hands: hands, stood: stood,
                        turn: stood[side] ? other(side) : side, updatedAt: nowMs()
                    }, { merge: true });
                    return;
                }
                /* dealer plays out, then compare */
                var dealer = (dd.dealer || []).slice();
                while (bjValue(dealer) < 17 && deck.length) dealer.push(deck.shift());
                var hv = bjValue(hands.host), gv = bjValue(hands.guest), dv = bjValue(dealer);
                var hb = hv > 21, gb = gv > 21;
                var winnerSide;
                if (hb && gb) winnerSide = 'draw';
                else if (hb) winnerSide = 'guest';
                else if (gb) winnerSide = 'host';
                else {
                    var hd = hv > dv ? 1 : hv < dv ? -1 : 0;
                    var gd = gv > dv ? 1 : gv < dv ? -1 : 0;
                    if (hd === gd) winnerSide = 'draw';
                    else winnerSide = hd > gd ? 'host' : 'guest';
                }
                tx.set(dref, { deck: deck, hands: hands, stood: stood, dealer: dealer, reveal: true, updatedAt: nowMs() }, { merge: true });
                settle(tx, dref, dd, winnerSide);
            });
        } catch (e) {
            var m = String((e && e.message) || e);
            if (m === 'turn') toast('Wait for your turn.');
            else if (m !== 'over') toast('Move rejected — ' + describe(e));
        }
    }

    /* ---------- slots ---------- */
    var REEL = ['🍒', '🍋', '🔔', '💎', '7️⃣'];
    function slotPoints(reels) {
        var a = reels[0], b = reels[1], c = reels[2];
        if (a === b && b === c) {
            return a === '7️⃣' ? 120 : a === '💎' ? 80 : a === '🔔' ? 45 : a === '🍋' ? 25 : 15;
        }
        if (a === b || b === c || a === c) return 5;
        return 0;
    }
    async function slotsSpin() {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'slots') return;
        var side = sideOf(d); if (!side) return;
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                var reels = Object.assign({}, dd.reels || {});
                var points = Object.assign({}, dd.points || {});
                if (reels[side]) return;
                var rnd = mulberry32(num(dd.seed) ^ (side === 'host' ? 0x1f3d : 0x7c2b));
                reels[side] = [REEL[Math.floor(rnd() * 5)], REEL[Math.floor(rnd() * 5)], REEL[Math.floor(rnd() * 5)]];
                points[side] = slotPoints(reels[side]);
                if (reels.host && reels.guest) {
                    var w = points.host === points.guest ? 'draw' : points.host > points.guest ? 'host' : 'guest';
                    tx.set(dref, { reels: reels, points: points, updatedAt: nowMs() }, { merge: true });
                    return settle(tx, dref, dd, w);
                }
                tx.set(dref, { reels: reels, points: points, updatedAt: nowMs() }, { merge: true });
            });
        } catch (e) {
            if (String((e && e.message) || e) !== 'over') toast('Spin rejected — ' + describe(e));
        }
    }

    /* ---------- roulette ---------- */
    var RED = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36];
    function roulettePayout(bet, n) {
        if (!bet) return 0;
        var t = bet.type;
        if (t === 'number') return num(bet.n) === n ? 35 : 0;
        if (t === 'red') return n !== 0 && RED.indexOf(n) >= 0 ? 1 : 0;
        if (t === 'black') return n !== 0 && RED.indexOf(n) < 0 ? 1 : 0;
        if (t === 'even') return n !== 0 && n % 2 === 0 ? 1 : 0;
        if (t === 'odd') return n !== 0 && n % 2 === 1 ? 1 : 0;
        if (t === 'low') return n >= 1 && n <= 18 ? 1 : 0;
        if (t === 'high') return n >= 19 && n <= 36 ? 1 : 0;
        return 0;
    }
    async function rouletteBet(bet) {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'roulette') return;
        var side = sideOf(d); if (!side) return;
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                var bets = Object.assign({}, dd.bets || {});
                if (bets[side]) return;
                bets[side] = bet;
                if (bets.host && bets.guest) {
                    var wheel = Math.floor(mulberry32(num(dd.seed) ^ 0x51ee7)() * 37);
                    var ph = roulettePayout(bets.host, wheel), pg = roulettePayout(bets.guest, wheel);
                    var w = ph === pg ? 'draw' : ph > pg ? 'host' : 'guest';
                    tx.set(dref, { bets: bets, wheel: wheel, updatedAt: nowMs() }, { merge: true });
                    return settle(tx, dref, dd, w);
                }
                tx.set(dref, { bets: bets, updatedAt: nowMs() }, { merge: true });
            });
        } catch (e) {
            if (String((e && e.message) || e) !== 'over') toast('Bet rejected — ' + describe(e));
        }
    }

    /* ---------- poker ---------- */
    async function pokerReveal() {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'poker') return;
        var side = sideOf(d); if (!side) return;
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                var rev = Object.assign({}, dd.revealed || {});
                if (rev[side]) return;
                rev[side] = true;
                if (rev.host && rev.guest) {
                    var hs = pokerScore(dd.hands.host), gs = pokerScore(dd.hands.guest);
                    var c = cmpScore(hs, gs);
                    var w = c === 0 ? 'draw' : c > 0 ? 'host' : 'guest';
                    tx.set(dref, { revealed: rev, updatedAt: nowMs() }, { merge: true });
                    return settle(tx, dref, dd, w);
                }
                tx.set(dref, { revealed: rev, updatedAt: nowMs() }, { merge: true });
            });
        } catch (e) {
            if (String((e && e.message) || e) !== 'over') toast('Could not reveal — ' + describe(e));
        }
    }

    /* ---------- UNO ---------- */
    var UNO_COLORS = ['r', 'y', 'g', 'b'];
    function unoDeck() {
        var out = [];
        UNO_COLORS.forEach(function (c) {
            out.push(c + '0');
            for (var n = 1; n <= 9; n++) { out.push(c + n); out.push(c + n); }
            ['S', 'R', 'D'].forEach(function (a) { out.push(c + a); out.push(c + a); });
        });
        for (var i = 0; i < 4; i++) { out.push('W'); out.push('W4'); }
        return out;
    }
    function unoCanPlay(card, top, color) {
        if (card.charAt(0) === 'W') return true;
        if (card.charAt(0) === color) return true;
        return card.slice(1) === top.slice(1);
    }
    function unoLabel(card) {
        if (card === 'W') return '🌈 Wild';
        if (card === 'W4') return '🌈 +4';
        var c = { r: 'Red', y: 'Yellow', g: 'Green', b: 'Blue' }[card.charAt(0)];
        var v = card.slice(1);
        if (v === 'S') v = 'Skip'; else if (v === 'R') v = 'Reverse'; else if (v === 'D') v = '+2';
        return c + ' ' + v;
    }
    function unoColorOf(card) { return card.charAt(0); }

    async function unoPlay(index, chosenColor) {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'uno') return;
        var side = sideOf(d); if (!side) return;
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                if (dd.turn !== side) throw new Error('turn');
                var hand = (dd.hands[side] || []).slice();
                var card = hand[index];
                if (!card) throw new Error('missing');
                var top = (dd.discard || []).slice(-1)[0];
                if (!unoCanPlay(card, top, dd.color)) throw new Error('illegal');
                hand.splice(index, 1);
                var deck = (dd.deck || []).slice();
                var discard = (dd.discard || []).slice();
                discard.push(card);
                var color = dd.color, skip = false;
                if (card.charAt(0) === 'W') color = (UNO_COLORS.indexOf(chosenColor) >= 0 ? chosenColor : 'r');
                else color = card.charAt(0);
                var opp = other(side);
                var oppHand = (dd.hands[opp] || []).slice();
                function drawTo(n) {
                    for (var i = 0; i < n; i++) {
                        if (!deck.length) {
                            var keep = discard.pop();
                            deck = shuffle(discard, mulberry32(num(dd.seed) + discard.length));
                            discard = [keep];
                        }
                        if (deck.length) oppHand.push(deck.shift());
                    }
                }
                if (card.slice(1) === 'D' && card.charAt(0) !== 'W') { drawTo(2); skip = true; }
                else if (card === 'W4') { drawTo(4); skip = true; }
                else if (card.slice(1) === 'S' || card.slice(1) === 'R') { skip = true; }
                var hands = Object.assign({}, dd.hands);
                hands[side] = hand; hands[opp] = oppHand;
                if (!hand.length) {
                    tx.set(dref, { hands: hands, deck: deck, discard: discard, color: color, updatedAt: nowMs() }, { merge: true });
                    return settle(tx, dref, dd, side);
                }
                tx.set(dref, {
                    hands: hands, deck: deck, discard: discard, color: color,
                    turn: skip ? side : opp, lastAction: unoLabel(card), updatedAt: nowMs()
                }, { merge: true });
            });
        } catch (e) {
            var m = String((e && e.message) || e);
            if (m === 'turn') toast('Wait for your turn.');
            else if (m === 'illegal') toast('That card does not match the colour or number.');
            else if (m !== 'over') toast('Play rejected — ' + describe(e));
        }
    }

    async function unoDraw() {
        var d = S.duel; if (!d || d.status !== 'playing' || d.game !== 'uno') return;
        var side = sideOf(d); if (!side) return;
        var col = duelsCol(); if (!col) return;
        var dref = col.doc(d.id);
        try {
            await fdb().runTransaction(async function (tx) {
                var snap = await tx.get(dref);
                var dd = snap.data() || {};
                if (dd.status !== 'playing') throw new Error('over');
                if (dd.turn !== side) throw new Error('turn');
                var deck = (dd.deck || []).slice();
                var discard = (dd.discard || []).slice();
                if (!deck.length) {
                    var keep = discard.pop();
                    deck = shuffle(discard, mulberry32(num(dd.seed) + nowMs() % 1000));
                    discard = [keep];
                }
                var hand = (dd.hands[side] || []).slice();
                if (deck.length) hand.push(deck.shift());
                var hands = Object.assign({}, dd.hands); hands[side] = hand;
                tx.set(dref, { hands: hands, deck: deck, discard: discard, turn: other(side), lastAction: 'drew a card', updatedAt: nowMs() }, { merge: true });
            });
        } catch (e) {
            if (String((e && e.message) || e) !== 'over') toast('Draw rejected — ' + describe(e));
        }
    }

    /* =================================================================
       4. SOLO PLAY  ·  you against the house
       ================================================================= */
    async function playSolo(game, stake, bet) {
        var u = me(); if (!u) { toast('Sign in first.'); return; }
        stake = Math.max(1, Math.round(num(stake) || 1));
        if (S.solBusy) return;
        S.solBusy = true; paintWallet();
        try {
            var result = null;
            await fdb().runTransaction(async function (tx) {
                var ref = userRef(u.uid);
                var snap = await tx.get(ref);
                var d = snap.exists ? (snap.data() || {}) : {};
                var coins = num(d.coins);
                var t = nowMs();
                if (num(d.duelCooldownUntil) > t) throw new Error('cool:' + (num(d.duelCooldownUntil) - t));
                if (num(d.casinoCooldownUntil) > t) throw new Error('cool:' + (num(d.casinoCooldownUntil) - t));
                if (coins < stake) throw new Error('coins');
                var win = false, detail = {};
                if (game === 'coinflip') {
                    var call = bet && bet.call === 'tails' ? 'tails' : 'heads';
                    var r = Math.random() < 0.5 ? 'heads' : 'tails';
                    win = call === r;
                    detail = { flip: r, call: call };
                } else if (game === 'slots') {
                    var reels = [REEL[Math.floor(Math.random() * 5)], REEL[Math.floor(Math.random() * 5)], REEL[Math.floor(Math.random() * 5)]];
                    var pts = slotPoints(reels);
                    win = pts >= 15;
                    detail = { reels: reels, points: pts };
                } else if (game === 'roulette') {
                    var wheel = Math.floor(Math.random() * 37);
                    var pay = roulettePayout(bet, wheel);
                    win = pay > 0;
                    detail = { wheel: wheel, payout: pay };
                } else if (game === 'blackjack') {
                    var deck = shuffle(standardDeck(), Math.random);
                    var mine = [deck.shift(), deck.shift()], house = [deck.shift(), deck.shift()];
                    while (bjValue(mine) < 17) mine.push(deck.shift());
                    while (bjValue(house) < 17) house.push(deck.shift());
                    var mv = bjValue(mine), hv2 = bjValue(house);
                    win = mv <= 21 && (hv2 > 21 || mv > hv2);
                    detail = { mine: mine, house: house, mv: mv, hv: hv2 };
                }
                var patch = { coins: coins - stake, updatedAt: t, casinoCooldownUntil: t + CASINO_COOLDOWN_MS };
                if (win) {
                    patch.coins = coins + stake;
                    patch.casinoWins = inc(1);
                    patch.soloWins = inc(1);
                }
                tx.set(ref, patch, { merge: true });
                result = { win: win, detail: detail, stake: stake, game: game };
            });
            S.lastSolo = result;
            if (result && result.win) { confettiBurst(); coinSound(980); }
            else coinSound(220);
            renderSoloResult();
            return result;
        } catch (e) {
            var m = String((e && e.message) || e);
            if (m.indexOf('cool:') === 0) toast('Casino cooldown — ' + clock(num(m.slice(5))) + ' left.');
            else if (m === 'coins') toast('Not enough fishcoins for that stake.');
            else toast('House game failed — ' + describe(e));
            return null;
        } finally { S.solBusy = false; paintWallet(); }
    }

    function renderSoloResult() {
        var box = $('arcSoloResult'); if (!box) return;
        var r = S.lastSolo;
        if (!r) { box.innerHTML = ''; return; }
        var g = GAMES[r.game] || { label: 'Game' };
        var d = r.detail || {};
        var extra = '';
        if (r.game === 'coinflip') extra = 'It landed <b>' + esc(typeof d.flip === 'string' ? d.flip : 'the edge') + '</b> — you called ' + esc(d.call) + '.';
        if (r.game === 'slots') extra = (d.reels || []).join(' ') + ' · ' + d.points + ' pts';
        if (r.game === 'roulette') extra = 'Wheel hit <b>' + d.wheel + '</b>.';
        if (r.game === 'blackjack') extra = 'You ' + d.mv + ' · House ' + d.hv + (d.mine ? ' (' + d.mine.map(cardText).join(' ') + ')' : '');
        box.innerHTML = '<div class="arc-result ' + (r.win ? 'win' : 'lose') + '">'
            + '<h3>' + (r.win ? 'You beat the house' : 'The house wins') + '</h3>'
            + '<p class="arc-small">' + g.label + ' · ' + (r.win ? '+' + r.stake : '-' + r.stake) + ' fishcoins</p>'
            + '<p class="arc-small">' + extra + '</p></div>';
    }

    /* =================================================================
       5. POPUPS  ·  challenges land on the target's screen
       ================================================================= */
    function pushNotification(uid, kind, title, body) {
        try {
            var db = fdb(); if (!db || !uid) return;
            db.collection('notifications').add({
                uid: uid, kind: kind, title: title, body: body,
                read: false, createdAt: nowMs()
            }).catch(function () { });
        } catch (e) { }
    }

    function showChallengePopup(d) {
        if (!d || d.status !== 'open' || S.dismissed[d.id]) return;
        var host = (d.host && d.host.name) || 'A member';
        var g = GAMES[d.game] || { label: 'Duel', icon: '⚔️' };
        var box = $('arcPopup');
        if (!box) {
            box = el('div'); box.id = 'arcPopup'; box.className = 'arc-popup';
            document.body.appendChild(box);
        }
        S.popupId = d.id;
        box.innerHTML = '<div class="arc-popup-in">'
            + '<div class="arc-popup-k">⚔️ Duel challenge</div>'
            + '<div class="arc-popup-name">' + esc(host) + ' wants to duel you</div>'
            + '<div class="arc-popup-meta"><span class="arc-chip">' + esc(g.icon) + ' ' + esc(g.label) + '</span>'
            + '<span class="arc-chip">🪙 ' + num(d.stake) + ' pot</span></div>'
            + '<div class="arc-popup-btns"><button class="arc-btn primary" id="arcPopAccept">Accept</button>'
            + '<button class="arc-btn" id="arcPopDecline">Not now</button></div>'
            + '<div class="arc-popup-time" id="arcPopTime"></div>'
            + '</div>';
        box.classList.add('on');
        var a = $('arcPopAccept'), n = $('arcPopDecline');
        if (a) a.onclick = function () { hidePopup(); acceptDuel(d.id); };
        if (n) n.onclick = function () { S.dismissed[d.id] = true; hidePopup(); };
        if (S._popTimer) { try { clearInterval(S._popTimer); } catch (e) { } }
        S._popTimer = setInterval(function () {
            var t = $('arcPopTime');
            if (!t) return;
            var left = Math.max(0, num(d.expiresAt) - nowMs());
            t.textContent = left > 0 ? 'expires in ' + clock(left) : 'expired';
            if (left <= 0) hidePopup();
        }, 1000);
        coinSound(760);
    }
    function hidePopup() {
        if (S._popTimer) { try { clearInterval(S._popTimer); } catch (e) { } S._popTimer = null; }
        var b = $('arcPopup');
        if (b) b.classList.remove('on');
        S.popupId = '';
    }

    /* =================================================================
       6. SOUND + CONFETTI
       ================================================================= */
    var actx = null;
    function coinSound(freq) {
        try {
            if (!window.AudioContext && !window.webkitAudioContext) return;
            actx = actx || new (window.AudioContext || window.webkitAudioContext)();
            var o = actx.createOscillator(), g = actx.createGain();
            o.type = 'triangle'; o.frequency.value = freq || 660;
            g.gain.setValueAtTime(0.0001, actx.currentTime);
            g.gain.exponentialRampToValueAtTime(0.12, actx.currentTime + 0.01);
            g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + 0.25);
            o.connect(g); g.connect(actx.destination);
            o.start(); o.stop(actx.currentTime + 0.26);
        } catch (e) { }
    }
    function confettiBurst() {
        try {
            var c = document.createElement('canvas');
            c.className = 'arc-confetti';
            c.width = window.innerWidth; c.height = window.innerHeight;
            document.body.appendChild(c);
            var ctx = c.getContext('2d');
            var colors = ['#35f0b0', '#f5c451', '#ff2d95', '#00d4ff', '#fff'];
            var parts = [];
            for (var i = 0; i < 140; i++) parts.push({
                x: c.width / 2 + (Math.random() - 0.5) * 200,
                y: c.height * 0.35,
                vx: (Math.random() - 0.5) * 12,
                vy: -Math.random() * 12 - 2,
                s: 4 + Math.random() * 6,
                col: colors[Math.floor(Math.random() * colors.length)],
                rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.3
            });
            var start = performance.now();
            (function frame(t) {
                var life = t - start;
                ctx.clearRect(0, 0, c.width, c.height);
                parts.forEach(function (p) {
                    p.vy += 0.32; p.x += p.vx; p.y += p.vy; p.rot += p.vr;
                    ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
                    ctx.fillStyle = p.col; ctx.globalAlpha = Math.max(0, 1 - life / 1800);
                    ctx.fillRect(-p.s / 2, -p.s / 2, p.s, p.s * 1.6); ctx.restore();
                });
                if (life < 1800) requestAnimationFrame(frame);
                else { try { c.remove(); } catch (e) { } }
            })(start);
        } catch (e) { }
    }

    /* =================================================================
       7. UI  ·  styles
       ================================================================= */
    function injectCss() {
        if ($('arcStyles')) return;
        var css = [
            '#panel-arcade{padding:0 !important;overflow-x:hidden !important;overflow-y:auto !important;-webkit-overflow-scrolling:touch;}',
            '#panel-arcade::-webkit-scrollbar{width:8px;}',
            '#panel-arcade::-webkit-scrollbar-thumb{background:#2b3145;border-radius:99px;}',
            '#arcFishCanvas{position:fixed;left:0;top:0;z-index:0;pointer-events:none;display:none;}',
            '.arc-wrap{position:relative;z-index:1;--arc-card:#12131a;--arc-line:#262a3a;--arc-gold:#f5c451;--arc-sea:#35f0b0;--arc-pink:#ff2d95;display:flex;flex-direction:column;gap:16px;padding:22px 22px 70px;max-width:1180px;margin:0 auto;color:#e9eefb;}',
            '.arc-hero{position:relative;overflow:hidden;border:1px solid var(--arc-line);border-radius:20px;padding:22px 24px;background:radial-gradient(120% 170% at 0% 0%,rgba(53,240,176,.16),transparent 58%),radial-gradient(90% 140% at 100% 0%,rgba(245,196,81,.14),transparent 60%),var(--arc-card);}',
            '.arc-hero h1{margin:0;font-size:1.55rem;letter-spacing:.4px;display:flex;align-items:center;gap:10px;}',
            '.arc-hero p{margin:8px 0 0;color:#9aa3b8;font-size:.92rem;line-height:1.55;max-width:70ch;}',
            '.arc-wallet{display:flex;gap:12px;flex-wrap:wrap;margin-top:16px;}',
            '.arc-stat{border:1px solid var(--arc-line);background:rgba(255,255,255,.02);border-radius:14px;padding:10px 14px;min-width:112px;}',
            '.arc-stat b{display:block;font-size:1.35rem;line-height:1.2;color:#fff;}',
            '.arc-stat span{font-size:.66rem;text-transform:uppercase;letter-spacing:.9px;color:#8b93a9;}',
            '.arc-stat.gold b{color:var(--arc-gold);}',
            '.arc-stat.cred b{color:#8ad7ff;}',
            '.arc-coinrail{height:6px;border-radius:99px;background:rgba(255,255,255,.07);overflow:hidden;margin-top:10px;max-width:340px;}',
            '.arc-coinrail i{display:block;height:100%;width:0;background:linear-gradient(90deg,var(--arc-sea),var(--arc-gold));transition:width .5s ease;}',
            '.arc-small{font-size:.75rem;color:#8b93a9;}',
            '.arc-cool{font-size:.74rem;color:var(--arc-sea);font-weight:700;}',
            '.arc-cool.cool{color:#ffb4a2;}',
            '.arc-tabs{display:flex;gap:6px;border-bottom:1px solid var(--arc-line);flex-wrap:wrap;}',
            '.arc-tabs button{background:none;border:none;border-bottom:2px solid transparent;color:#8b93a9;font:700 .82rem/1 "Segoe UI",system-ui,sans-serif;padding:11px 13px;cursor:pointer;letter-spacing:.3px;}',
            '.arc-tabs button.on{color:#fff;border-color:var(--arc-sea);}',
            '.arc-grid{display:grid;grid-template-columns:1.35fr .95fr;gap:16px;align-items:start;}',
            '@media (max-width:940px){.arc-grid{grid-template-columns:1fr;}}',
            '.arc-card{border:1px solid var(--arc-line);background:var(--arc-card);border-radius:18px;padding:18px;}',
            '.arc-card h2{margin:0 0 4px;font-size:.98rem;letter-spacing:.5px;text-transform:uppercase;color:#e9eefb;}',
            '.arc-card .sub{margin:0 0 14px;font-size:.78rem;color:#8b93a9;line-height:1.5;}',
            '.arc-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;}',
            '.arc-btn{border:1px solid var(--arc-line);background:#1a1d29;color:#e9eefb;border-radius:12px;padding:10px 15px;font:600 .85rem/1 "Segoe UI",system-ui,sans-serif;cursor:pointer;transition:transform .12s ease,border-color .12s ease,background .12s ease;white-space:nowrap;}',
            '.arc-btn:hover:not(:disabled){border-color:var(--arc-sea);transform:translateY(-1px);}',
            '.arc-btn:disabled{opacity:.45;cursor:not-allowed;}',
            '.arc-btn.primary{background:linear-gradient(135deg,#1f8f6f,#35f0b0);color:#04201a;border-color:transparent;}',
            '.arc-btn.gold{background:linear-gradient(135deg,#8a6a1d,#f5c451);color:#241a02;border-color:transparent;}',
            '.arc-btn.pink{background:linear-gradient(135deg,#8c1452,#ff2d95);color:#fff;border-color:transparent;}',
            '.arc-btn.tiny{padding:7px 11px;font-size:.75rem;border-radius:10px;}',
            '.arc-btn.on{border-color:var(--arc-sea);color:var(--arc-sea);background:rgba(53,240,176,.12);font-weight:800;}',
            '.arc-btn.wide{width:100%;justify-content:center;}',
            '.arc-input{background:#0d0f16;border:1px solid var(--arc-line);color:#fff;border-radius:12px;padding:10px 13px;font:600 .85rem/1.2 "Segoe UI",system-ui,sans-serif;width:96px;text-align:center;}',
            '.arc-select{background:#0d0f16;border:1px solid var(--arc-line);color:#fff;border-radius:12px;padding:10px 13px;font:600 .85rem/1.2 "Segoe UI",system-ui,sans-serif;max-width:230px;}',
            '.arc-list{display:flex;flex-direction:column;gap:9px;margin-top:6px;max-height:330px;overflow:auto;}',
            '.arc-item{display:flex;justify-content:space-between;align-items:center;gap:12px;border:1px solid var(--arc-line);border-radius:13px;padding:11px 13px;background:rgba(255,255,255,.015);}',
            '.arc-item.mine{border-color:rgba(53,240,176,.5);background:rgba(53,240,176,.07);}',
            '.arc-item .who{font-weight:700;font-size:.88rem;}',
            '.arc-item .meta{font-size:.72rem;color:#8b93a9;margin-top:3px;}',
            '.arc-chip{display:inline-flex;align-items:center;gap:5px;border-radius:99px;padding:3px 9px;font-size:.68rem;font-weight:800;letter-spacing:.4px;text-transform:uppercase;background:rgba(245,196,81,.14);color:var(--arc-gold);}',
            '.arc-chip.sea{background:rgba(53,240,176,.14);color:var(--arc-sea);}',
            '.arc-empty{color:#8b93a9;font-size:.82rem;padding:14px;border:1px dashed var(--arc-line);border-radius:12px;text-align:center;}',
            '.arc-note{font-size:.74rem;color:#8b93a9;line-height:1.6;border-left:2px solid var(--arc-line);padding-left:10px;margin-top:12px;}',
            '.arc-board{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;max-width:290px;margin:10px auto 0;}',
            '.arc-cell{aspect-ratio:1;border-radius:14px;border:1px solid var(--arc-line);background:#0d0f16;color:#fff;font:800 2rem/1 "Segoe UI",system-ui,sans-serif;display:flex;align-items:center;justify-content:center;cursor:pointer;transition:border-color .12s ease,background .12s ease;}',
            '.arc-cell:hover:not(:disabled){border-color:var(--arc-sea);background:#141a20;}',
            '.arc-cell.x{color:var(--arc-sea);}',
            '.arc-cell.o{color:var(--arc-gold);}',
            '.arc-cell:disabled{cursor:default;}',
            '.arc-vs{display:flex;align-items:center;justify-content:center;gap:14px;margin:6px 0 14px;font-weight:800;}',
            '.arc-vs .v{color:#8b93a9;font-size:.7rem;letter-spacing:2px;}',
            '.arc-lamp{width:96px;height:96px;border-radius:50%;border:2px solid var(--arc-line);background:#14161f;display:flex;align-items:center;justify-content:center;font:800 .72rem/1 "Segoe UI",sans-serif;letter-spacing:1px;color:#8b93a9;margin:0 auto 12px;}',
            '.arc-lamp.go{background:radial-gradient(circle,#35f0b0,#0f7a5c);color:#04201a;border-color:transparent;box-shadow:0 0 42px rgba(53,240,176,.55);}',
            '.arc-picks{display:flex;justify-content:center;gap:8px;margin:10px 0;flex-wrap:wrap;}',
            '.arc-picks button{width:46px;height:46px;border-radius:12px;}',
            '.arc-result{text-align:center;padding:10px 0 4px;}',
            '.arc-result h3{margin:0 0 6px;font-size:1.2rem;}',
            '.arc-result.win h3{color:var(--arc-sea);}',
            '.arc-result.lose h3{color:#ff8f7d;}',
            '.arc-table{width:100%;border-collapse:collapse;font-size:.82rem;}',
            '.arc-table th{text-align:left;color:#8b93a9;font-size:.66rem;text-transform:uppercase;letter-spacing:.9px;padding:7px 8px;border-bottom:1px solid var(--arc-line);}',
            '.arc-table td{padding:9px 8px;border-bottom:1px solid rgba(255,255,255,.04);}',
            '.arc-table tr.me td{background:rgba(53,240,176,.06);}',
            '.arc-table .w{color:var(--arc-gold);font-weight:800;}',
            '.arc-medal{display:inline-flex;width:24px;height:24px;border-radius:50%;align-items:center;justify-content:center;font-weight:800;font-size:.7rem;background:#232737;color:#cfd6e6;}',
            '.arc-medal.g{background:linear-gradient(135deg,#ffd700,#ffaa00);color:#000;}',
            '.arc-medal.s{background:linear-gradient(135deg,#d8d8d8,#a0a0a0);color:#000;}',
            '.arc-medal.b{background:linear-gradient(135deg,#cd7f32,#b8651d);color:#fff;}',
            '.arc-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%) translateY(12px);opacity:0;pointer-events:none;z-index:2147483647;background:#0a1512;color:#dff7ef;border:1px solid rgba(53,240,176,.45);border-radius:12px;padding:11px 18px;font:600 .82rem/1.4 "Segoe UI",sans-serif;max-width:88vw;transition:opacity .2s ease,transform .2s ease;}',
            '.arc-toast.on{opacity:1;transform:translateX(-50%) translateY(0);}',
            '.arc-confetti{position:fixed;inset:0;pointer-events:none;z-index:2147483000;}',
            /* casino cards */
            '.arc-games{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;}',
            '.arc-game{cursor:pointer;border:1px solid var(--arc-line);border-radius:16px;padding:16px;background:linear-gradient(160deg,#161a26,#101219);transition:transform .15s ease,border-color .15s ease;text-align:left;color:inherit;font:inherit;}',
            '.arc-game:hover{transform:translateY(-3px);border-color:var(--arc-gold);}',
            '.arc-game .ic{font-size:1.6rem;}',
            '.arc-game b{display:block;margin-top:8px;font-size:.95rem;}',
            '.arc-game span{display:block;margin-top:4px;font-size:.72rem;color:#8b93a9;line-height:1.45;}',
            '.arc-game.locked{opacity:.5;}',
            '.arc-pill{display:inline-block;font-size:.6rem;letter-spacing:1px;text-transform:uppercase;border:1px solid rgba(245,196,81,.45);color:var(--arc-gold);border-radius:99px;padding:2px 8px;margin-left:6px;vertical-align:middle;}',
            /* playing cards */
            '.arc-hand{display:flex;gap:6px;flex-wrap:wrap;justify-content:center;margin:8px 0;}',
            '.pcard{width:46px;height:64px;border-radius:8px;background:#f7f7fb;color:#111;display:flex;flex-direction:column;align-items:center;justify-content:center;font:800 .9rem/1 "Segoe UI",sans-serif;box-shadow:0 4px 12px rgba(0,0,0,.35);border:1px solid #d7d7e2;}',
            '.pcard.red{color:#d61b3c;}',
            '.pcard.back{background:linear-gradient(135deg,#20263a,#0e1120);color:#4a5573;border-color:#2a3147;}',
            '.pcard.big{width:58px;height:80px;font-size:1.1rem;}',
            '.arc-total{text-align:center;font-weight:800;font-size:.86rem;color:#cfd6e6;}',
            /* slots */
            '.reels{display:flex;gap:6px;justify-content:center;margin:10px 0;}',
            '.reel{width:54px;height:66px;border-radius:10px;background:#0b0d14;border:1px solid var(--arc-line);display:flex;align-items:center;justify-content:center;font-size:1.8rem;overflow:hidden;}',
            '.reel.spin{animation:reelSpin .5s ease infinite;}',
            '@keyframes reelSpin{0%{transform:translateY(-6px);}50%{transform:translateY(6px);}100%{transform:translateY(-6px);}}',
            /* coin */
            '.coin{width:92px;height:92px;border-radius:50%;margin:14px auto;display:flex;align-items:center;justify-content:center;font:900 .95rem/1 "Segoe UI",sans-serif;letter-spacing:1px;background:radial-gradient(circle at 35% 30%,#ffe9a3,#f5c451 55%,#a67c14);color:#3a2a00;border:3px solid #fff3c4;box-shadow:0 0 30px rgba(245,196,81,.45);}',
            '.coin.flip{animation:coinFlip 1s cubic-bezier(.4,.1,.3,1) infinite;}',
            '@keyframes coinFlip{0%{transform:rotateY(0);}50%{transform:rotateY(900deg) scale(1.08);}100%{transform:rotateY(1800deg);}}',
            /* roulette */
            '.wheel{width:120px;height:120px;border-radius:50%;margin:12px auto;display:flex;align-items:center;justify-content:center;font:900 2rem/1 "Segoe UI",sans-serif;background:conic-gradient(#b3202f 0 9.7%,#111 9.7% 19.4%,#b3202f 19.4% 29.1%,#111 29.1% 38.8%,#b3202f 38.8% 48.5%,#111 48.5% 58.2%,#b3202f 58.2% 67.9%,#111 67.9% 77.6%,#b3202f 77.6% 87.3%,#111 87.3% 97%,#0a7d43 97% 100%);border:4px solid #2a2f3f;color:#fff;text-shadow:0 2px 6px #000;}',
            '.wheel.spin{animation:wheelSpin 1.2s cubic-bezier(.2,.6,.2,1);}',
            '@keyframes wheelSpin{from{transform:rotate(0);}to{transform:rotate(1080deg);}}',
            /* uno */
            '.uno-card{width:52px;height:76px;border-radius:9px;border:2px solid #fff;display:flex;align-items:center;justify-content:center;font:900 1.15rem/1 "Segoe UI",sans-serif;color:#fff;cursor:pointer;transition:transform .12s ease;box-shadow:0 4px 10px rgba(0,0,0,.4);}',
            '.uno-card:hover{transform:translateY(-6px);}',
            '.uno-card.r{background:#d61b3c;}.uno-card.y{background:#e8b400;color:#2a2100;}.uno-card.g{background:#1f9d55;}.uno-card.b{background:#2b6cf6;}.uno-card.W{background:linear-gradient(135deg,#e63946,#f4a261,#2a9d8f,#457b9d);}',
            '.uno-card.dim{opacity:.35;cursor:not-allowed;}',
            '.uno-card.big{width:76px;height:106px;padding:6px;font:900 .95rem/1.1 "Segoe UI",sans-serif;text-align:center;word-break:break-word;overflow:hidden;}',
            '.arc-discard{display:flex;flex-direction:column;align-items:center;gap:6px;margin:6px 0 10px;}',
            '.arc-colorpick{display:flex;gap:8px;justify-content:center;margin:10px 0;}',
            '.arc-colorpick button{width:40px;height:40px;border-radius:50%;border:2px solid #fff;}',
            /* popup */
            '.arc-popup{position:fixed;right:20px;bottom:20px;z-index:2147482000;transform:translateY(140%);transition:transform .35s cubic-bezier(.2,.9,.2,1);width:330px;max-width:calc(100vw - 32px);}',
            '.arc-popup.on .arc-popup-in{animation:arcPopGlow 2.4s ease-in-out infinite;}',
            '@keyframes arcPopGlow{0%,100%{box-shadow:0 24px 60px rgba(0,0,0,.65),0 0 26px rgba(255,45,149,.16);}50%{box-shadow:0 24px 60px rgba(0,0,0,.65),0 0 44px rgba(255,45,149,.36);}}',
            '.arc-popup.on{transform:translateY(0);}',
            '.arc-popup-in{background:linear-gradient(160deg,#1c1030,#0c0b12);border:1px solid rgba(255,45,149,.55);border-radius:18px;padding:16px 18px;box-shadow:0 24px 60px rgba(0,0,0,.65),0 0 30px rgba(255,45,149,.18);}',
            '.arc-popup-k{font-size:.62rem;letter-spacing:2px;text-transform:uppercase;color:#ff7ab6;font-weight:800;}',
            '.arc-popup-name{font-weight:800;font-size:1.02rem;margin:6px 0 10px;}',
            '.arc-popup-meta{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;}',
            '.arc-popup-btns{display:flex;gap:8px;}',
            '.arc-popup-btns .arc-btn{flex:1;justify-content:center;}',
            '.arc-popup-time{font-size:.68rem;color:#8b93a9;margin-top:8px;}',
            /* fullscreen duel */
            '.arc-ov{--arc-card:#12131a;--arc-line:#262a3a;--arc-gold:#f5c451;--arc-sea:#35f0b0;--arc-pink:#ff2d95;position:fixed;inset:0;z-index:2147481500;background:radial-gradient(circle at 50% 22%,rgba(45,212,191,.12),transparent 58%),rgba(4,5,10,.95);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:18px;overflow:auto;}',
            '.arc-ov:before{content:"";position:absolute;inset:-40%;background:conic-gradient(from 0deg,rgba(45,212,191,.10),transparent 28%,rgba(168,85,247,.12),transparent 62%,rgba(45,212,191,.10));animation:arcSpin 22s linear infinite;pointer-events:none;}',
            '@keyframes arcSpin{to{transform:rotate(360deg);}}',
            '.arc-ov-in{position:relative;z-index:1;width:100%;max-width:700px;background:linear-gradient(180deg,#151823,#0c0e15);border:1px solid rgba(45,212,191,.32);border-radius:24px;padding:24px 24px 26px;box-shadow:0 44px 120px rgba(0,0,0,.85),0 0 70px rgba(45,212,191,.10);animation:arcPop .26s ease both;}',
            '@keyframes arcPop{from{transform:scale(.955);opacity:0;}to{transform:none;opacity:1;}}',
            '#arcOv .pcard{width:56px;height:78px;font-size:1rem;}',
            '#arcOv .pcard.big{width:72px;height:100px;font-size:1.3rem;}',
            '#arcOv .arc-btn{padding:11px 20px;font-size:.86rem;}',
            '#arcOv .coin{width:132px;height:132px;font-size:1.1rem;}',
            '#arcOv .arc-cell{min-height:96px;}',
            '.arc-ov-head{display:flex;align-items:center;gap:10px;margin-bottom:8px;}',
            '.arc-ov-head .k{font-size:.62rem;letter-spacing:2px;text-transform:uppercase;color:#8b93a9;font-weight:800;}',
            '.arc-ov-head button{margin-left:auto;}'
        ].join('');
        var st = el('style'); st.id = 'arcStyles'; st.textContent = css;
        document.head.appendChild(st);
    }

    /* =================================================================
       8. UI  ·  panel
       ================================================================= */
    function injectNav() {
        if ($('arcNavBtn')) return true;
        if ($('eaNav')) { try { $('eaNav').remove(); } catch (e) { } }
        var list = $('navList');
        if (!list) return false;
        var b = document.createElement('button');
        b.className = 'nav-item';
        b.id = 'arcNavBtn';
        b.setAttribute('data-view', 'arcade');
        b.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M4 6h16a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 0 0-4V8a2 2 0 0 1 2-2zm4 4v2h2v-2H8zm0 4v2h2v-2H8zm4-4v2h6v-2h-6zm0 4v2h6v-2h-6z"></path></svg> Fishes Arcade <span class="nav-badge" id="arcNavBadge" style="display:none">0</span>';
        b.addEventListener('click', function () { open(); });
        var divider = list.querySelector('.nav-divider');
        if (divider && divider.parentNode === list) list.insertBefore(b, divider); else list.appendChild(b);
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
        var gameCards = CASINO_GAMES.map(function (k) {
            var g = GAMES[k];
            return '<button class="arc-game" data-cz="' + k + '"><div class="ic">' + g.icon + '</div><b>' + esc(g.label) + '</b><span>' + esc(g.blurb) + '</span></button>';
        }).join('');
        p.innerHTML = [
            '<div class="arc-wrap">',
            '  <section class="arc-hero">',
            '    <h1><span class="fish">🐟</span> Fishes Arcade <span class="arc-pill">v2.0</span></h1>',
            '    <p>Stake fishcoins, duel anyone on sp1der, and take the pot. Challenges can be opened to the whole site or sent straight at one person — they get a popup wherever they are. You get 10 fishcoins every ten minutes you are active — no waiting to play.</p>',
            '    <div class="arc-wallet">',
            '      <div class="arc-stat gold"><b id="arcCoins">0</b><span>fishcoins</span></div>',
            '      <div class="arc-stat cred"><b id="arcCredits">0</b><span>credits</span></div>',
            '      <div class="arc-stat"><b id="arcWins">0</b><span>duel wins</span></div>',
            '      <div class="arc-stat"><b id="arcLosses">0</b><span>duel losses</span></div>',
            '      <div class="arc-stat"><b id="arcCasinoWins">0</b><span>casino wins</span></div>',
            '      <div class="arc-stat"><b id="arcCooldown" class="arc-cool">ready to duel</b><span id="arcCoinHint">next coin in —</span></div>',
            '    </div>',
            '    <div class="arc-coinrail"><i id="arcCoinBar"></i></div>',
            '    <div class="arc-row" style="margin-top:14px;">',
            '      <button class="arc-btn" id="arcCasinoToggle" aria-pressed="false">🎰 Casino mode OFF</button>',
            '      <button class="arc-btn" id="arcArcadeBtn">Open the full arcade</button>',
            '    </div>',
            '  </section>',
            '  <div class="arc-tabs" id="arcTabs">',
            '    <button data-tab="duels" class="on">⚔️ Duels</button>',
            '    <button data-tab="casino">🎰 Casino floor</button>',
            '    <button data-tab="board">🏆 Leaderboards</button>',
            '    <button data-tab="exchange">💱 Exchange</button>',
            '  </div>',
            /* duels */
            '  <div id="arcTab-duels">',
            '    <div class="arc-grid">',
            '      <section class="arc-card"><div id="arcRoom"></div></section>',
            '      <div style="display:flex;flex-direction:column;gap:16px;">',
            '        <section class="arc-card">',
            '          <h2>Send a challenge</h2>',
            '          <p class="sub">Pick a stake and a game, then send it to one person or leave it open for anyone.</p>',
            '          <div class="arc-row" style="margin-bottom:10px;">',
            '            <input class="arc-input" id="arcStake" type="number" min="1" step="1" value="1" aria-label="stake">',
            '            <select class="arc-select" id="arcGame" aria-label="game">' + gameOptions() + '</select>',
            '          </div>',
            '          <div class="arc-row" id="arcCallWrap" style="display:none;margin-bottom:10px;">',
            '            <span class="arc-small">Your call:</span>',
            '            <button class="arc-btn tiny" id="arcCallHeads">Heads</button>',
            '            <button class="arc-btn tiny" id="arcCallTails">Tails</button>',
            '          </div>',
            '          <div class="arc-row" style="margin-bottom:10px;">',
            '            <input class="arc-input" id="arcOpp" list="arcOppList" placeholder="Nobody" style="width:150px;text-align:left;font-weight:600;" aria-label="opponent">',
            '            <datalist id="arcOppList"></datalist>',
            '            <button class="arc-btn gold" id="arcSendBtn">Send to player</button>',
            '          </div>',
            '          <button class="arc-btn primary wide" id="arcCreateBtn">Open challenge to everyone</button>',
            '          <div class="arc-note">A direct challenge pops up on their screen with an Accept button. Your stake is held until the game settles — a draw returns both stakes.</div>',
            '        </section>',
            '        <section class="arc-card">',
            '          <h2>Open challenges</h2>',
            '          <p class="sub">Anyone can accept these. Play as many duels as you like, back to back.</p>',
            '          <div id="arcLobby" class="arc-list"></div>',
            '        </section>',
            '      </div>',
            '    </div>',
            '  </div>',
            /* casino */
            '  <div id="arcTab-casino" style="display:none;">',
            '    <section class="arc-card" style="margin-bottom:16px;">',
            '      <h2>Casino floor</h2>',
            '      <p class="sub" id="arcCzSub">Turn on Casino Mode to unlock the tables. Every casino duel runs on the same fishcoin wallet.</p>',
            '      <div class="arc-games" id="arcGames">' + gameCards + '</div>',
            '    </section>',
            '    <div class="arc-grid">',
            '      <section class="arc-card">',
            '        <h2 id="arcCzTitle">Pick a table</h2>',
            '        <p class="sub" id="arcCzBlurb">Choose a game above to set your stake, your bet and who you are playing.</p>',
            '        <div id="arcCzConfig" style="display:none;">',
            '          <div class="arc-row" style="margin-bottom:10px;">',
            '            <input class="arc-input" id="arcCzStake" type="number" min="1" step="1" value="1" aria-label="stake">',
            '            <select class="arc-select" id="arcCzOpp" aria-label="opponent"><option value="">Anyone can accept</option></select>',
            '          </div>',
            '          <div id="arcCzBetWrap" style="display:none;margin-bottom:10px;">',
            '            <div class="arc-row" id="arcCzBetRow"></div>',
            '          </div>',
            '          <div class="arc-row">',
            '            <button class="arc-btn primary" id="arcCzOpen">Open challenge</button>',
            '            <button class="arc-btn gold" id="arcCzSend">Send to player</button>',
            '            <button class="arc-btn pink" id="arcCzSolo">Play vs house</button>',
            '          </div>',
            '        </div>',
            '        <div id="arcSoloResult" style="margin-top:12px;"></div>',
            '      </section>',
            '      <section class="arc-card">',
            '        <h2>Casino rules</h2>',
            '        <p class="sub">Head to head, winner takes the pot.</p>',
            '        <div class="arc-note">Coin flip is exactly 50/50. Blackjack plays closest to 21 without busting. Slots pays the bigger reel payout. Roulette pays the bigger bet. Poker is a five card showdown. UNO is first empty hand. In every casino duel both stakes sit in the pot until it settles, and a tie returns both stakes.</div>',
            '      </section>',
            '    </div>',
            '  </div>',
            /* leaderboard */
            '  <div id="arcTab-board" style="display:none;">',
            '    <section class="arc-card">',
            '      <div class="arc-row" style="margin-bottom:8px;">',
            '        <h2 style="margin:0;">Leaderboards</h2>',
            '        <div class="arc-row" style="margin-left:auto;">',
            '          <button class="arc-btn tiny" id="arcBoardCoins">Most fishcoins</button>',
            '          <button class="arc-btn tiny" id="arcBoardWins">Most duel wins</button>',
            '          <button class="arc-btn tiny" id="arcBoardCasino">Casino wins</button>',
            '        </div>',
            '      </div>',
            '      <p class="sub">Live totals straight from the wallet.</p>',
            '      <div id="arcLeaders"></div>',
            '    </section>',
            '  </div>',
            /* exchange */
            '  <div id="arcTab-exchange" style="display:none;">',
            '    <div class="arc-grid">',
            '      <section class="arc-card">',
            '        <h2>Fishcoins → Credits</h2>',
            '        <p class="sub">' + EX_COINS + ' fishcoins buys ' + EX_CREDITS + ' Sp1der Credits. Credits are what Aegis Prime spends.</p>',
            '        <div class="arc-row" style="margin:14px 0;">',
            '          <div class="arc-stat gold"><b id="arcExCoin">0</b><span>your fishcoins</span></div>',
            '          <div class="arc-stat cred"><b id="arcCredits2">0</b><span>your credits</span></div>',
            '        </div>',
            '        <div class="arc-row">',
            '          <button class="arc-btn" data-ex="100">100 → 10</button>',
            '          <button class="arc-btn" data-ex="500">500 → 50</button>',
            '          <button class="arc-btn" data-ex="1000">1,000 → 100</button>',
            '        </div>',
            '      </section>',
            '      <section class="arc-card">',
            '        <h2>How it works</h2>',
            '        <p class="sub">Fishcoins come from being active and from winning duels. Credits come from the store, weekly tier drops, and this exchange.</p>',
            '        <div class="arc-note">The exchange runs as a single transaction, so the coins leave and the credits land together. There is no fee and no daily cap.</div>',
            '      </section>',
            '    </div>',
            '  </div>',
            '</div>'
        ].join('');
        wirePanel();
        try { renderRoom(); renderLobby(); } catch (e) { }
        return p;
    }

    function gameOptions() {
        var out = '<option value="random">Surprise me</option>';
        BASE_GAMES.forEach(function (k) {
            out += '<option value="' + k + '">' + GAMES[k].icon + ' ' + GAMES[k].label + '</option>';
        });
        out += '<optgroup label="Casino (needs casino mode)">';
        CASINO_GAMES.forEach(function (k) {
            out += '<option value="' + k + '">' + GAMES[k].icon + ' ' + GAMES[k].label + '</option>';
        });
        out += '</optgroup>';
        return out;
    }

    function wirePanel() {
        var tabs = $('arcTabs');
        if (tabs && !tabs._wired) {
            tabs._wired = true;
            tabs.addEventListener('click', function (e) {
                var b = e.target.closest ? e.target.closest('[data-tab]') : null;
                if (b) setTab(b.getAttribute('data-tab'));
            });
        }
        var cs = $('arcCasinoToggle');
        if (cs && !cs._wired) { cs._wired = true; cs.addEventListener('click', toggleCasino); }
        var arcadeBtn = $('arcArcadeBtn');
        if (arcadeBtn && !arcadeBtn._wired) {
            arcadeBtn._wired = true;
            arcadeBtn.addEventListener('click', function () {
                try {
                    if (typeof window.openFishesArcadeGate === 'function') window.openFishesArcadeGate();
                    else if (typeof window.openFishesArcade === 'function') window.openFishesArcade();
                    else toast('The full game collection opens from Resources.');
                } catch (e) { toast('Could not open the arcade.'); }
            });
        }
        var create = $('arcCreateBtn');
        if (create && !create._wired) {
            create._wired = true;
            create.addEventListener('click', function () {
                createDuel(num($('arcStake') && $('arcStake').value) || 1, '', gameChoice());
            });
        }
        var send = $('arcSendBtn');
        if (send && !send._wired) {
            send._wired = true;
            send.addEventListener('click', function () {
                var uid = resolveTarget(($('arcOpp') && $('arcOpp').value) || '');
                if (!uid) { toast('Type a username — pick one from the list.'); return; }
                createDuel(num($('arcStake') && $('arcStake').value) || 1, uid, gameChoice());
            });
        }
        ['arcCallHeads', 'arcCallTails'].forEach(function (id) {
            var b = $(id);
            if (b && !b._wired) {
                b._wired = true;
                b.addEventListener('click', function () {
                    S.call = id === 'arcCallTails' ? 'tails' : 'heads';
                    paintCall();
                });
            }
        });
        var gameSel = $('arcGame');
        if (gameSel && !gameSel._wired) {
            gameSel._wired = true;
            gameSel.addEventListener('change', function () {
                var wrap = $('arcCallWrap');
                if (wrap) wrap.style.display = gameSel.value === 'coinflip' ? 'flex' : 'none';
            });
        }
        var games = $('arcGames');
        if (games && !games._wired) {
            games._wired = true;
            games.addEventListener('click', function (e) {
                var b = e.target.closest ? e.target.closest('[data-cz]') : null;
                if (!b) return;
                if (!S.casinoMode) { toast('Turn on Casino Mode to open the tables.'); return; }
                S.game = b.getAttribute('data-cz');
                renderCasinoConfig();
            });
        }
        var czOpen = $('arcCzOpen'), czSend = $('arcCzSend'), czSolo = $('arcCzSolo');
        if (czOpen && !czOpen._wired) { czOpen._wired = true; czOpen.addEventListener('click', function () { createDuel(num($('arcCzStake').value) || 1, '', S.game); }); }
        if (czSend && !czSend._wired) { czSend._wired = true; czSend.addEventListener('click', function () { var uid = ($('arcCzOpp') && $('arcCzOpp').value) || ''; if (!uid) { toast('Pick a player, or use Open challenge.'); return; } createDuel(num($('arcCzStake').value) || 1, uid, S.game); }); }
        if (czSolo && !czSolo._wired) {
            czSolo._wired = true;
            czSolo.addEventListener('click', function () {
                if (!S.casinoMode) { toast('Turn on Casino Mode first.'); return; }
                playSolo(S.game, num($('arcCzStake').value) || 1, soloBetValue());
            });
        }
        ['arcBoardCoins', 'arcBoardWins', 'arcBoardCasino'].forEach(function (id) {
            var b = $(id);
            if (b && !b._wired) {
                b._wired = true;
                b.addEventListener('click', function () {
                    S.boardTab = id === 'arcBoardWins' ? 'wins' : id === 'arcBoardCasino' ? 'casino' : 'coins';
                    paintBoardTabs(); refreshLeaders();
                });
            }
        });
        var exWrap = $('arcTab-exchange');
        if (exWrap && !exWrap._wired) {
            exWrap._wired = true;
            exWrap.addEventListener('click', function (e) {
                var b = e.target.closest ? e.target.closest('[data-ex]') : null;
                if (b) exchange(num(b.getAttribute('data-ex')));
            });
        }
    }

    function gameChoice() {
        var sel = $('arcGame');
        return (sel && sel.value) || 'random';
    }

    function paintCall() {
        var h = $('arcCallHeads'), t = $('arcCallTails');
        if (h) h.className = 'arc-btn tiny' + (S.call === 'heads' ? ' gold' : '');
        if (t) t.className = 'arc-btn tiny' + (S.call === 'tails' ? ' gold' : '');
    }

    function setTab(tab) {
        S.tab = tab;
        ['duels', 'casino', 'board', 'exchange'].forEach(function (k) {
            var p = $('arcTab-' + k);
            if (p) p.style.display = k === tab ? '' : 'none';
        });
        var tabs = $('arcTabs');
        if (tabs) Array.prototype.forEach.call(tabs.querySelectorAll('[data-tab]'), function (b) {
            b.classList.toggle('on', b.getAttribute('data-tab') === tab);
        });
        if (tab === 'board') { paintBoardTabs(); refreshLeaders(); }
        if (tab === 'casino' && (!S.game || !GAMES[S.game])) S.game = 'coinflip';
        if (tab === 'casino') renderCasinoConfig();
    }

    function paintBoardTabs() {
        var ids = { coins: 'arcBoardCoins', wins: 'arcBoardWins', casino: 'arcBoardCasino' };
        Object.keys(ids).forEach(function (k) {
            var b = $(ids[k]);
            if (b) b.className = 'arc-btn tiny' + (S.boardTab === k ? ' primary' : '');
        });
    }

    function renderCasinoConfig() {
        var g = GAMES[S.game];
        if (!g) return;
        var title = $('arcCzTitle'), blurb = $('arcCzBlurb'), cfg = $('arcCzConfig');
        if (title) title.textContent = g.icon + ' ' + g.label;
        if (blurb) blurb.textContent = g.blurb;
        if (cfg) cfg.style.display = S.casinoMode ? '' : 'none';
        var betWrap = $('arcCzBetWrap'), betRow = $('arcCzBetRow');
        if (!betWrap || !betRow) return;
        betRow.innerHTML = '';
        if (S.game === 'roulette') {
            betWrap.style.display = '';
            [['red', 'Red'], ['black', 'Black'], ['even', 'Even'], ['odd', 'Odd'], ['low', '1-18'], ['high', '19-36']].forEach(function (p) {
                var b = el('button', 'arc-btn tiny' + (S.soloBet === p[0] ? ' gold' : ''), p[1]);
                b.onclick = function () { S.soloBet = p[0]; renderCasinoConfig(); };
                betRow.appendChild(b);
            });
            var n = el('input', 'arc-input');
            n.type = 'number'; n.min = '0'; n.max = '36'; n.value = S.soloNumber; n.style.width = '70px';
            n.onchange = function () { S.soloNumber = Math.max(0, Math.min(36, num(n.value))); };
            var lbl = el('span', 'arc-small', 'or a number:');
            betRow.appendChild(lbl); betRow.appendChild(n);
        } else if (S.game === 'coinflip') {
            betWrap.style.display = '';
            ['heads', 'tails'].forEach(function (c) {
                var b = el('button', 'arc-btn tiny' + (S.soloBet === c ? ' gold' : ''), c === 'heads' ? 'Heads' : 'Tails');
                b.onclick = function () { S.soloBet = c; renderCasinoConfig(); };
                betRow.appendChild(b);
            });
        } else {
            betWrap.style.display = 'none';
        }
        var solo = $('arcCzSolo');
        if (solo) solo.style.display = SOLO_GAMES.indexOf(S.game) >= 0 ? '' : 'none';
        var send = $('arcCzSend');
        if (send) send.style.display = S.game === 'uno' || S.game === 'poker' || S.game === 'blackjack' || S.game === 'slots' || S.game === 'roulette' || S.game === 'coinflip' ? '' : '';
    }

    function soloBetValue() {
        if (S.game === 'roulette') return { type: S.soloBet, n: S.soloNumber };
        if (S.game === 'coinflip') return { call: S.soloBet === 'tails' ? 'tails' : 'heads' };
        return {};
    }

    /* =================================================================
       9. PEOPLE  ·  who you can challenge
       ================================================================= */
    function liveUsers() {
        try {
            if (typeof onlineUsers !== 'undefined' && onlineUsers) return Object.values(onlineUsers);
        } catch (e) { }
        try { if (window.onlineUsers) return Object.values(window.onlineUsers); } catch (e) { }
        return [];
    }
    function allUsers() {
        try {
            if (typeof allUsersDirectory !== 'undefined' && allUsersDirectory) return Object.values(allUsersDirectory);
        } catch (e) { }
        try { if (window.allUsersDirectory) return Object.values(window.allUsersDirectory); } catch (e) { }
        return [];
    }

    function resolveTarget(text) {
        var q = String(text || '').trim().toLowerCase().replace(/^@/, '');
        if (!q) return '';
        var u = me();
        var pool = liveUsers().concat(allUsers());
        for (var i = 0; i < pool.length; i++) {
            var p = pool[i] || {};
            if (!p.uid || (u && p.uid === u.uid)) continue;
            var n = String(p.username || p.displayName || p.name || '').toLowerCase();
            if (n && n === q) return p.uid;
        }
        for (var j = 0; j < pool.length; j++) {
            var q2 = pool[j] || {};
            if (!q2.uid || (u && q2.uid === u.uid)) continue;
            var n2 = String(q2.username || q2.displayName || q2.name || '').toLowerCase();
            if (n2 && n2.indexOf(q) === 0) return q2.uid;
        }
        return '';
    }

    function fillTargets() {
        var u = me();
        var seen = {}, rows = [];
        liveUsers().concat(allUsers()).forEach(function (p) {
            if (!p || !p.uid || (u && p.uid === u.uid) || seen[p.uid]) return;
            var name = String(p.username || p.displayName || p.name || '').trim();
            if (!name) return;
            seen[p.uid] = 1;
            rows.push({ uid: p.uid, name: name, live: !!p.online });
        });
        rows.sort(function (a, b) { return (b.live ? 1 : 0) - (a.live ? 1 : 0) || a.name.localeCompare(b.name); });
        S.people = rows;
        var dl = $('arcOppList');
        if (dl) dl.innerHTML = rows.map(function (r) { return '<option value="' + esc(r.name) + '"></option>'; }).join('');
        var sel = $('arcCzOpp');
        if (sel) {
            var cur = sel.value;
            sel.innerHTML = '<option value="">Anyone can accept</option>' + rows.slice(0, 60).map(function (r) {
                return '<option value="' + esc(r.uid) + '">' + esc(r.name) + (r.live ? ' ●' : '') + '</option>';
            }).join('');
            if (cur) sel.value = cur;
        }
    }

    /* =================================================================
       10. LIVE FEED  ·  open challenges + challenges aimed at me
       ================================================================= */
    function watchOpen() {
        var db = fdb(); if (!db) return;
        if (S.unsub.open) { try { S.unsub.open(); } catch (e) { } S.unsub.open = null; }
        /* no orderBy here: a single where() needs no composite index, and the
           list is sorted locally so the lobby never goes blank */
        var q = db.collection('duels').where('status', '==', 'open').limit(40);
        S.unsub.open = q.onSnapshot(function (snap) {
            var t = nowMs();
            S.openList = snap.docs.map(function (doc) {
                return Object.assign({ id: doc.id }, doc.data());
            }).filter(function (d) { return num(d.expiresAt) > t; })
              .sort(function (a, b) { return num(b.createdAt) - num(a.createdAt); });
            renderLobby();
            var u = me();
            var popup = null;
            if (u) {
                S.openList.forEach(function (d) {
                    if (d.targetUid === u.uid && !S.dismissed[d.id]) popup = d;
                });
            }
            if (popup) showChallengePopup(popup); else if (!popup && S.popupId) {
                var still = S.openList.some(function (d) { return d.id === S.popupId; });
                if (!still) hidePopup();
            }
            paintBadge();
        }, function () { S.openList = []; renderLobby(); });
    }

    function paintBadge() {
        var b = $('arcNavBadge');
        if (!b) return;
        var u = me();
        var n = 0;
        if (u) S.openList.forEach(function (d) { if (d.targetUid === u.uid && !S.dismissed[d.id]) n++; });
        b.textContent = String(n);
        b.style.display = n > 0 ? '' : 'none';
    }

    function renderLobby() {
        var box = $('arcLobby'); if (!box) return;
        var u = me();
        var t = nowMs();
        var list = (S.openList || []).filter(function (d) { return num(d.expiresAt) > t; });
        if (!list.length) {
            box.innerHTML = '<div class="arc-empty">No open challenges right now. Open one and it shows up here and on everyone\'s screen.</div>';
            return;
        }
        box.innerHTML = list.map(function (d) {
            var g = GAMES[d.game] || { label: 'Duel', icon: '⚔️' };
            var mine = u && d.host && d.host.uid === u.uid;
            var aimed = u && d.targetUid === u.uid;
            var who = (d.host && d.host.name) || 'A member';
            var left = Math.max(0, num(d.expiresAt) - t);
            var tag = aimed ? '<span class="arc-chip">for you</span>' : (d.targetUid ? '<span class="arc-chip sea">direct</span>' : '');
            return '<div class="arc-item' + (mine ? ' mine' : '') + '">'
                + '<div><div class="who">' + esc(g.icon) + ' ' + esc(g.label) + ' ' + tag + '</div>'
                + '<div class="meta">' + esc(who) + ' · ' + num(d.stake) + ' fishcoin pot · ' + clock(left) + ' left</div></div>'
                + (mine
                    ? '<button class="arc-btn tiny" data-cancel="' + esc(d.id) + '">Cancel</button>'
                    : '<button class="arc-btn tiny primary" data-accept="' + esc(d.id) + '">Accept</button>')
                + '</div>';
        }).join('');
        box.onclick = function (e) {
            var b = e.target.closest ? e.target.closest('[data-accept],[data-cancel]') : null;
            if (!b) return;
            if (b.hasAttribute('data-accept')) acceptDuel(b.getAttribute('data-accept'));
            else cancelDuel(b.getAttribute('data-cancel'));
        };
    }

    /* =================================================================
       11. ROOM  ·  the duel you are in
       ================================================================= */
    /* One repaint path for both the panel table and the fullscreen overlay.
       Firestore only pushes on writes, so anything that changes the table has
       to call this or the overlay sits on an old frame (the "frozen" table). */
    function paintDuel() {
        renderRoom();
        if (!S.overlay) return;
        var body = $('arcOvBody');
        if (!body || !S.duel) return;
        var typed = null;
        var active = document.activeElement;
        if (active && active.id === 'arcRNum' && body.contains(active)) typed = active.value;
        renderDuelInto(body, S.duel);
        if (typed !== null) {
            var again = $('arcRNum');
            if (again) { again.value = typed; try { again.focus(); } catch (e) { } }
        }
    }

    function renderRoom() {
        var box = $('arcRoom'); if (!box) return;
        var d = S.duel;
        if (d && S.overlay) {
            var g = GAMES[d.game] || { label: 'Duel', icon: '⚔️' };
            var live = d.status === 'playing';
            box.innerHTML = '<h2>' + (live ? 'Duel in progress' : d.status === 'done' ? 'Duel finished' : 'Duel closed') + '</h2>'
                + '<p class="sub">' + esc(g.icon) + ' ' + esc(g.label) + ' · ' + num(d.stake) + ' fishcoin pot. '
                + (live ? 'Your table is open on top of the page.' : 'The result is on the table.') + '</p>'
                + '<button class="arc-btn primary" id="arcReopen">Back to the table</button>';
            var rb = $('arcReopen'); if (rb) rb.onclick = openOverlay;
            return;
        }
        if (!d) {
            box.innerHTML = '<h2>Duel table</h2>'
                + '<p class="sub">You are not in a duel. Send a challenge on the right, or accept one from the open list.</p>'
                + '<div class="arc-games">'
                + ['ttt', 'reflex', 'pick', 'coinflip'].map(function (k) {
                    var g = GAMES[k];
                    return '<button class="arc-game" data-quick="' + k + '"><div class="ic">' + g.icon + '</div><b>' + esc(g.label) + '</b><span>' + esc(g.tip || g.blurb) + '</span></button>';
                }).join('')
                + '</div>';
            box.onclick = function (e) {
                var b = e.target.closest ? e.target.closest('[data-quick]') : null;
                if (b) { var k = b.getAttribute('data-quick'); createDuel(num($('arcStake') && $('arcStake').value) || 1, '', k); }
            };
            return;
        }
        renderDuelInto(box, d);
    }

    function duelHeader(d) {
        var g = GAMES[d.game] || { label: 'Duel', icon: '⚔️' };
        var side = sideOf(d);
        var iAmHost = side === 'host';
        var hostName = (d.host && d.host.name) || 'Host';
        var guestName = (d.guest && d.guest.name) || (d.targetUid ? 'waiting…' : 'open seat');
        var st = d.status;
        return '<div class="arc-ov-head"><div>'
            + '<div class="k">' + esc(g.icon) + ' ' + esc(g.label) + ' · ' + num(d.stake) + ' fishcoin pot</div>'
            + '<div style="font-weight:800;margin-top:4px;">' + esc(hostName) + ' <span class="arc-vs" style="display:inline-flex;margin:0 6px;"><span class="v">VS</span></span> ' + esc(guestName) + '</div>'
            + '</div>'
            + '<button class="arc-btn tiny" id="arcLeave">' + (st === 'done' ? 'Close' : 'Leave') + '</button></div>';
    }

    function renderDuelInto(box, d) {
        var side = sideOf(d);
        var head = duelHeader(d);
        var body = '';
        if (!side) {
            body = '<div class="arc-empty">This duel is not yours. Ask for a fresh challenge.</div>';
        } else if (d.status === 'done') {
            body = doneBody(d, side);
        } else if (d.status === 'open') {
            body = '<div class="arc-empty">Waiting for an opponent. Your ' + num(d.stake) + ' coin stake is held until someone joins or the challenge expires.</div>';
        } else if (d.status === 'cancelled') {
            body = '<div class="arc-empty">This duel was cancelled and your stake came back.</div>';
        } else {
            body = gameBody(d, side);
        }
        box.innerHTML = head + body;
        var leave = box.querySelector('#arcLeave');
        if (leave) leave.onclick = function () {
            if (d.status === 'open') cancelDuel(d.id);
            else if (d.status === 'playing') { if (confirm('Leaving a running duel forfeits your stake to your opponent.')) cancelDuel(d.id); }
            else { S.duelId = null; S.duel = null; closeOverlay(); renderRoom(); }
        };
        wireGame(box, d, side);
    }

    function doneBody(d, side) {
        var g = GAMES[d.game] || { label: 'Duel' };
        var win = d.winner === side;
        var draw = d.winner === 'draw';
        return '<div class="arc-result ' + (win ? 'win' : draw ? '' : 'lose') + '">'
            + '<h3>' + (win ? 'You took the pot' : draw ? 'Draw — stakes returned' : 'You lost this one') + '</h3>'
            + '<p class="arc-small">' + esc(g.label) + ' · ' + (win ? '+' : draw ? '±' : '−') + num(d.stake) + ' fishcoins</p>'
            + '</div>'
            + '<div class="arc-note">No cooldown between duels — stake again whenever you are ready. Open challenges show up for everyone.</div>';
    }

    function playerLabel(d, side) {
        var o = d[side] || {};
        var u = me();
        var mine = u && o.uid === u.uid;
        var name = String(o.name || 'Player');
        /* the name is often already "You", so only tag it when it is not */
        var tag = mine && !/^you$/i.test(name) ? ' <span class="arc-chip sea">you</span>' : '';
        return esc(name) + tag;
    }

    function cardsHtml(cards, hide) {
        if (hide) return '<span class="pcard back">?</span><span class="pcard back">?</span>';
        return (cards || []).map(function (c) {
            /* a face down hole card arrives as '??' and must stay a back */
            if (!c || String(c).length !== 2 || String(c).charAt(0) === '?') return '<span class="pcard back">?</span>';
            return '<span class="pcard' + (cardRed(c) ? ' red' : '') + '">' + cardText(c) + '</span>';
        }).join('');
    }

    function gameBody(d, side) {
        var oth = other(side);
        if (d.game === 'ttt') {
            var board = d.board || ['', '', '', '', '', '', '', '', ''];
            var mine = side === 'host' ? 'x' : 'o';
            var myTurn = d.turn === side;
            var cells = board.map(function (raw, i) {
                var c = String(raw || '').toLowerCase();
                var cls = 'arc-cell' + (c ? ' ' + c : '');
                return '<button class="' + cls + '" data-cell="' + i + '"' + ((c || !myTurn) ? ' disabled' : '') + '>' + (c === 'x' ? '✕' : c === 'o' ? '◯' : '') + '</button>';
            }).join('');
            return '<div class="arc-total">' + (myTurn ? 'Your move' : 'Waiting on your opponent') + '</div><div class="arc-board">' + cells + '</div>'
                + '<div class="arc-note">You play ' + (mine === 'x' ? '✕' : '◯') + '. First line of three takes the pot.</div>';
        }
        if (d.game === 'reflex') {
            var taps = d.taps || {};
            var signalAt = num(d.signalAt);
            var live = nowMs() >= signalAt;
            var myTap = taps[side], theirTap = taps[oth];
            var lamp = '<div class="arc-lamp' + (live && myTap === undefined ? ' go' : '') + '">' + (live ? (myTap === undefined ? 'TAP' : 'SENT') : 'WAIT') + '</div>';
            var btn = live && myTap === undefined
                ? '<button class="arc-btn primary wide" id="arcTap">Tap now</button>'
                : '<button class="arc-btn wide" disabled>' + (myTap === undefined ? 'Wait for the light…' : 'Your tap: ' + (myTap > 900000 ? 'too early' : myTap + ' ms')) + '</button>';
            return '<div class="arc-total">Reaction duel — fastest clean tap wins</div>' + lamp + btn
                + '<div class="arc-note">Tap before the light turns green and you are out for this round. Your opponent: ' + (theirTap === undefined ? 'still waiting' : theirTap > 900000 ? 'tapped early' : theirTap + ' ms') + '.</div>';
        }
        if (d.game === 'pick') {
            var picks = d.picks || {};
            var had = picks[side] !== undefined;
            var nums = '';
            for (var i = 1; i <= 10; i++) nums += '<button class="arc-btn tiny' + (picks[side] === i ? ' gold' : '') + '" data-pick="' + i + '"' + (had ? ' disabled' : '') + '>' + i + '</button>';
            return '<div class="arc-total">' + (had ? 'Locked in ' + picks[side] + ' — waiting on your opponent' : 'Pick a number, closest to the roll wins') + '</div>'
                + '<div class="arc-picks">' + nums + '</div>'
                + '<div class="arc-note">Both players roll a ten sided die. Closest to the roll takes the pot, matching rolls are a draw.</div>';
        }
        if (d.game === 'coinflip') {
            var flipping = d.status === 'playing';
            return '<div class="arc-total">' + esc((d.host && d.host.name) || 'Host') + ' called <b>' + esc(d.call || 'heads') + '</b></div>'
                + '<div class="coin' + (flipping ? ' flip' : '') + '">' + (typeof d.flip === 'string' ? d.flip.toUpperCase() : '🪙') + '</div>'
                + '<div class="arc-result' + (d.winner === side ? ' win' : '') + '"><h3>' + (flipping ? 'Flipping…' : d.winner === 'draw' ? 'Edge landed — draw' : d.winner === side ? 'You win' : 'You lose') + '</h3>'
                + '<p class="arc-small">Winner takes all ' + (num(d.stake) * 2) + ' fishcoins. No skill, no house edge.</p></div>';
        }
        if (d.game === 'blackjack') {
            var hands = d.hands || {}, stood = d.stood || {}, dealer = d.dealer || [];
            var mineCards = hands[side] || [], theirs = hands[oth] || [];
            var showDealer = !!d.reveal || d.status === 'done';
            var myTurn = d.turn === side && !stood[side] && d.status === 'playing';
            return '<div class="arc-total">Dealer</div><div class="arc-hand">' + cardsHtml(showDealer ? dealer : dealer.slice(0, 1).concat(['??'])) + '</div>'
                + '<div class="arc-total">' + playerLabel(d, oth) + ' — ' + (stood[oth] ? 'standing' : 'playing') + '</div>'
                + '<div class="arc-hand">' + (d.reveal || d.status === 'done' ? cardsHtml(theirs) : cardsHtml(theirs, true)) + '</div>'
                + '<div class="arc-total">' + playerLabel(d, side) + ' — ' + bjValue(mineCards) + (stood[side] ? ' standing' : '') + '</div>'
                + '<div class="arc-hand">' + cardsHtml(mineCards, false) + '</div>'
                + (myTurn
                    ? '<div class="arc-row" style="justify-content:center;margin-top:10px;"><button class="arc-btn primary" id="arcHit">Hit</button><button class="arc-btn gold" id="arcStand">Stand</button></div>'
                    : '<div class="arc-note">' + (d.status === 'playing' ? (stood[side] ? 'You are standing. Waiting on the other hand.' : 'Waiting on your opponent.') : 'Hand complete.') + '</div>');
        }
        if (d.game === 'slots') {
            var reels = d.reels || {}, pts = d.points || {};
            var mineR = reels[side], theirR = reels[oth];
            var spin = function (r) {
                return '<div class="reels">' + (r && r.length ? r.map(function (s) { return '<div class="reel">' + s + '</div>'; }).join('') : '<div class="reel">❔</div><div class="reel">❔</div><div class="reel">❔</div>') + '</div>';
            };
            return '<div class="arc-total">' + playerLabel(d, oth) + (theirR ? ' — ' + (pts[oth] || 0) + ' pts' : ' — has not spun') + '</div>' + spin(theirR)
                + '<div class="arc-total">' + playerLabel(d, side) + (mineR ? ' — ' + (pts[side] || 0) + ' pts' : '') + '</div>' + spin(mineR)
                + (mineR ? '' : '<button class="arc-btn primary wide" id="arcSpin">Spin the reels</button>')
                + '<div class="arc-note">Three of a kind pays big, two of a kind pays a little. Higher payout takes the pot, ties push.</div>';
        }
        if (d.game === 'roulette') {
            var bets = d.bets || {};
            var label = function (b) {
                if (!b) return 'no bet yet';
                if (b.type === 'number') return 'number ' + b.n;
                return String(b.type);
            };
            return '<div class="arc-total">' + playerLabel(d, oth) + ' bet ' + esc(label(bets[oth])) + '</div>'
                + '<div class="arc-total">' + playerLabel(d, side) + ' bet ' + esc(label(bets[side])) + '</div>'
                + (bets[side] ? '' : '<div class="arc-row" style="justify-content:center;flex-wrap:wrap;margin:10px 0;">'
                    + [['red', 'Red'], ['black', 'Black'], ['even', 'Even'], ['odd', 'Odd'], ['low', '1-18'], ['high', '19-36']].map(function (p) {
                        return '<button class="arc-btn tiny" data-rbet="' + p[0] + '">' + p[1] + '</button>';
                    }).join('')
                    + '<input class="arc-input" id="arcRNum" type="number" min="0" max="36" placeholder="0-36" style="width:96px;"><button class="arc-btn tiny" id="arcRNumGo">Bet</button>'
                    + '</div>')
                + '<div class="wheel' + (d.wheel === undefined ? '' : ' spin') + '">' + (d.wheel === undefined ? '🎡' : d.wheel) + '</div>'
                + '<div class="arc-note">A straight number pays 35:1, outside bets pay 1:1. Biggest payout takes the pot.</div>';
        }
        if (d.game === 'poker') {
            var ph = d.hands || {}, rev = d.revealed || {};
            var myCards = ph[side] || [], theirCards = ph[oth] || [];
            var sc = myCards.length === 5 ? pokerScore(myCards) : null;
            var open = !!rev[side] || d.status === 'done';
            return '<div class="arc-total">' + playerLabel(d, oth) + '</div>'
                + '<div class="arc-hand">' + (d.reveal || (rev[oth]) || d.status === 'done' ? cardsHtml(theirCards) : cardsHtml(theirCards, true)) + '</div>'
                + '<div class="arc-total">' + playerLabel(d, side) + (sc ? ' — ' + pokerName(sc) : '') + '</div>'
                + '<div class="arc-hand">' + cardsHtml(myCards, false) + '</div>'
                + (open ? '<div class="arc-note">Cards on the table. Best five card hand wins.</div>'
                    : '<button class="arc-btn primary wide" id="arcShow">Show my cards</button><div class="arc-note">Both players have to show before the pot moves. Highest hand wins, exact ties push.</div>');
        }
        if (d.game === 'uno') {
            var uh = d.hands || {}, top = (d.discard || []).slice(-1)[0] || 'r0';
            var myHand = uh[side] || [], theirHand = uh[oth] || [];
            var myTurn = d.turn === side && d.status === 'playing';
            var cards = myHand.map(function (c, i) {
                var ok = unoCanPlay(c, top, d.color);
                return '<button class="uno-card ' + unoColorOf(c) + (ok && myTurn ? '' : ' dim') + '" data-uno="' + i + '">' + esc(unoLabel(c).replace(/^\S+\s/, '')) + '</button>';
            }).join('');
            return '<div class="arc-total">' + playerLabel(d, oth) + ' — ' + theirHand.length + ' cards</div>'
                + '<div class="arc-hand">' + theirHand.map(function () { return '<span class="uno-card b" style="background:linear-gradient(135deg,#1b2030,#0d1018);border-color:#2a3147;color:#4a5573">?</span>'; }).join('') + '</div>'
                + '<div class="arc-discard">'
                + '<div class="arc-total">Discard pile</div>'
                + '<span class="uno-card big ' + unoColorOf(top) + '">' + esc(unoLabel(top).replace(/^\S+\s/, '')) + '</span>'
                + '<div class="arc-note" style="margin:0;">Current colour: ' + ({ r: 'red', y: 'yellow', g: 'green', b: 'blue' }[d.color] || 'none yet') + '</div>'
                + '</div>'
                + '<div class="arc-hand">' + cards + '</div>'
                + (myTurn ? '<div class="arc-row" style="justify-content:center;"><button class="arc-btn" id="arcUnoDraw">Draw a card</button></div>' : '<div class="arc-note">' + (d.lastAction ? 'Last move: ' + esc(d.lastAction) + '. ' : '') + 'Waiting on your opponent.</div>')
                + '<div id="arcUnoPick" class="arc-colorpick" style="display:none;">'
                + ['r', 'y', 'g', 'b'].map(function (c) { return '<button data-ucolor="' + c + '" style="background:' + ({ r: '#d61b3c', y: '#e8b400', g: '#1f9d55', b: '#2b6cf6' }[c]) + '"></button>'; }).join('')
                + '</div>';
        }
        return '<div class="arc-empty">This game has no table yet.</div>';
    }

    function wireGame(box, d, side) {
        var oth = other(side);
        box.onclick = function (e) {
            var t = e.target.closest ? e.target : null;
            if (!t) return;
            var cell = t.closest('[data-cell]');
            if (cell) { playCell(num(cell.getAttribute('data-cell'))); return; }
            var pk = t.closest('[data-pick]');
            if (pk) { submitPick(num(pk.getAttribute('data-pick'))); return; }
            var rb = t.closest('[data-rbet]');
            if (rb) { rouletteBet({ type: rb.getAttribute('data-rbet') }); return; }
            var uc = t.closest('[data-ucolor]');
            if (uc && S.pendingUno !== undefined && S.pendingUno !== null) {
                var idx = S.pendingUno; S.pendingUno = null;
                unoPlay(idx, uc.getAttribute('data-ucolor'));
                return;
            }
            if (t.closest('#arcTap')) { tapReflex(); return; }
            if (t.closest('#arcHit')) { bjAct('hit'); return; }
            if (t.closest('#arcStand')) { bjAct('stand'); return; }
            if (t.closest('#arcSpin')) { slotsSpin(); return; }
            if (t.closest('#arcShow')) { pokerReveal(); return; }
            if (t.closest('#arcRNumGo')) {
                var nin = box.querySelector('#arcRNum');
                var n = num(nin && nin.value);
                if (n < 0 || n > 36) { toast('Pick a number from 0 to 36.'); return; }
                rouletteBet({ type: 'number', n: Math.round(n) }); return;
            }
            if (t.closest('#arcUnoDraw')) { unoDraw(); return; }
            var ucard = t.closest('[data-uno]');
            if (ucard) {
                var i = num(ucard.getAttribute('data-uno'));
                var hand = (S.duel && S.duel.hands && S.duel.hands[side]) || [];
                var card = hand[i];
                if (!card) return;
                var top = (S.duel.discard || []).slice(-1)[0];
                if (!unoCanPlay(card, top, S.duel.color)) { toast('That card does not match the colour or the number.'); return; }
                if (card.charAt(0) === 'W') {
                    S.pendingUno = i;
                    var picker = box.querySelector('#arcUnoPick');
                    if (picker) picker.style.display = 'flex';
                    toast('Pick a colour.');
                    return;
                }
                unoPlay(i);
                return;
            }
        };
    }

    /* =================================================================
       12. FULLSCREEN DUEL OVERLAY
       ================================================================= */
    function openOverlay() {
        if (!$('arcOv')) {
            var ov = el('div'); ov.id = 'arcOv'; ov.className = 'arc-ov';
            ov.innerHTML = '<div class="arc-ov-in" id="arcOvBody"></div>';
            ov.addEventListener('click', function (e) {
                if (e.target === ov) closeOverlay();
            });
            document.body.appendChild(ov);
        }
        S.overlay = true;
        if (!S.duel) return;
        var body = $('arcOvBody');
        if (body) renderDuelInto(body, S.duel);
    }
    function closeOverlay() {
        S.overlay = false;
        var ov = $('arcOv');
        if (ov) { try { ov.remove(); } catch (e) { } }
    }

    /* =================================================================
       13. LEADERBOARDS
       ================================================================= */
    async function refreshLeaders() {
        var db = fdb(); if (!db) return;
        if (S.lbBusy) return;
        S.lbBusy = true;
        var field = S.boardTab === 'wins' ? 'duelWins' : S.boardTab === 'casino' ? 'casinoWins' : 'coins';
        var box = $('arcLeaders');
        if (box) box.innerHTML = '<div class="arc-empty">Loading the board…</div>';
        try {
            var snap = await db.collection('users').orderBy(field, 'desc').limit(25).get();
            var rows = [];
            snap.forEach(function (doc) {
                var d = doc.data() || {};
                rows.push({
                    uid: doc.id,
                    name: d.username || d.displayName || d.name || 'Member',
                    coins: num(d.coins), wins: num(d.duelWins), losses: num(d.duelLosses),
                    casino: num(d.casinoWins), value: num(d[field])
                });
            });
            S.leaders[S.boardTab] = rows;
            paintLeaders(rows);
        } catch (e) {
            if (box) box.innerHTML = '<div class="arc-empty">Could not load the board — ' + esc(describe(e)) + '</div>';
        } finally {
            S.lbBusy = false;
        }
    }

    function paintLeaders(rows) {
        var box = $('arcLeaders'); if (!box) return;
        rows = rows || S.leaders[S.boardTab] || [];
        if (!rows.length) { box.innerHTML = '<div class="arc-empty">Nobody on this board yet. Be the first.</div>'; return; }
        var u = me();
        var head = S.boardTab === 'coins' ? 'Fishcoins' : S.boardTab === 'casino' ? 'Casino wins' : 'Duel wins';
        /* the trailing column always shows a different stat than the sorted one */
        var subHead = S.boardTab === 'coins' ? 'Duel wins' : 'Fishcoins';
        box.innerHTML = '<table class="arc-table"><thead><tr><th style="width:44px;">#</th><th>Player</th><th style="text-align:right;">' + head + '</th><th style="text-align:right;">' + subHead + '</th></tr></thead><tbody>'
            + rows.map(function (r, i) {
                var medal = i === 0 ? 'arc-medal g' : i === 1 ? 'arc-medal s' : i === 2 ? 'arc-medal b' : 'arc-medal';
                return '<tr' + (u && r.uid === u.uid ? ' class="me"' : '') + '>'
                    + '<td><span class="' + medal + '">' + (i + 1) + '</span></td>'
                    + '<td>' + esc(r.name) + (u && r.uid === u.uid ? ' <span class="arc-chip sea">you</span>' : '') + '</td>'
                    + '<td style="text-align:right;" class="w">' + fmt(r.value) + '</td>'
                    + '<td style="text-align:right;color:#8b93a9;">' + fmt(S.boardTab === 'coins' ? r.wins : r.coins) + '</td>'
                    + '</tr>';
            }).join('') + '</tbody></table>';
    }

    /* =================================================================
       14. ACTIVITY  ·  what the Active tab shows for you
       ================================================================= */
    function currentActivity() {
        try {
            if (S.duel && S.duel.status === 'playing') return 'dueling';
            if (S.popupId) return 'dueling';
            var view = (window.currentView || (typeof currentView !== 'undefined' ? currentView : '')) || '';
            var panel = document.querySelector('.panel.active');
            if (panel) view = panel.id.replace(/^panel-/, '') || view;
            var v = String(view).toLowerCase();
            if (v.indexOf('community') >= 0 || v.indexOf('chat') >= 0 || v.indexOf('messages') >= 0) return 'chatting';
            if (v.indexOf('arcade') >= 0 || v.indexOf('game') >= 0 || v.indexOf('play') >= 0) return 'gaming';
            if (document.body.classList.contains('idle') || document.body.classList.contains('is-idle')) return 'away';
            if (typeof document.hasFocus === 'function' && !document.hasFocus()) return 'away';
        } catch (e) { }
        return 'browsing';
    }
    function activityLabel(a) {
        return ({ chatting: '💬 Chatting', gaming: '🎮 Gaming', dueling: '⚔️ Dueling', away: '💤 Away', browsing: '🧭 Browsing' })[a] || '🧭 Browsing';
    }

    /* =================================================================
       15. BOOT  ·  wiring into the app shell
       ================================================================= */
    function open() {
        try {
            if (typeof showView === 'function') showView('arcade');
            else {
                var btns = document.querySelectorAll('.panel');
                Array.prototype.forEach.call(btns, function (p) { p.classList.remove('active'); });
                var p = panelHost(); if (p) p.classList.add('active');
            }
        } catch (e) { }
        panelHost();
        try { var tt = $('topbarTitle'); if (tt) tt.textContent = 'Fishes Arcade'; } catch (e) { }
        setTab(S.tab || 'duels');
        renderRoom(); renderLobby();
        fillTargets();
    }

    /* timers are owned by the module so a second sign in cannot stack them */
    function every(fn, ms) {
        var id = setInterval(fn, ms);
        (S.timers || (S.timers = [])).push(id);
        return id;
    }
    function stopTimers() {
        (S.timers || []).forEach(function (id) { try { clearInterval(id); } catch (e) { } });
        S.timers = [];
    }

    function onAuth(user) {
        stopTimers();
        try {
            Object.keys(S.unsub).forEach(function (k) { try { S.unsub[k] && S.unsub[k](); } catch (e) { } S.unsub[k] = null; });
        } catch (e) { }
        S.duelId = null; S.duel = null; S.profile = null; S.openList = [];
        closeOverlay();
        var pop = $('arcPopup'); if (pop) pop.classList.remove('on');
        if (!user) return;
        injectCss();
        panelHost();
        ensureWallet().then(function () {
            watchWallet();
            watchOpen();
            watchDuel(null);
            awardCoins();
        });
        fillTargets();
        every(function () { fillTargets(); }, 20000);
        every(function () { awardCoins(); }, 60000);
        every(function () {
            if (S.tab === 'board') refreshLeaders();
        }, 45000);
        resumeActiveDuel();
    }

    var watching = false;
    function watchPanel() {
        if (watching) return;
        var p = $('panel-arcade');
        if (!p || !window.MutationObserver) return;
        watching = true;
        new MutationObserver(function () {
            if (!p.classList.contains('active')) { fishStop(); return; }
            p.scrollTop = 0;
            try { fishSetup(); fishStart(); } catch (e) { }
            try { renderRoom(); renderLobby(); fillTargets(); } catch (e) { }
        }).observe(p, { attributes: true, attributeFilter: ['class'] });
    }

    /* Firestore only pushes on writes, so a clock driven game has to repaint
       locally or the lamp never turns green and the table looks frozen. */
    var _reflexLive = null;
    function gameTick() {
        var d = S.duel;
        if (!d || d.status !== 'playing' || d.game !== 'reflex') { _reflexLive = null; return; }
        var panel = document.getElementById('panel-arcade');
        var visible = S.overlay || (panel && panel.classList && panel.classList.contains('active'));
        if (!visible) return;
        var live = nowMs() >= num(d.signalAt);
        if (live !== _reflexLive) { _reflexLive = live; paintDuel(); }
    }
    function startTick() {
        if (S._tickStarted) return;
        S._tickStarted = true;
        setInterval(function () { try { gameTick(); } catch (e) { } }, 300);
    }

    /* =================================================================
       7b. BACKGROUND  ·  lazy fish silhouettes
       ================================================================= */
    /* A few dark fish drift across the arcade now and then. They spawn on a
       slow random timer, never more than three at once, and only while the
       arcade panel is the active view. */
    var FISH = { canvas: null, ctx: null, pool: [], raf: 0, nextAt: 0, last: 0 };
    var FISH_MAX = 3;

    function fishSetup() {
        var panel = $('panel-arcade');
        if (!panel) return;
        var c = $('arcFishCanvas');
        if (!c) {
            c = document.createElement('canvas');
            c.id = 'arcFishCanvas';
            c.setAttribute('aria-hidden', 'true');
            panel.insertBefore(c, panel.firstChild);
        }
        if (FISH.canvas !== c) {
            FISH.canvas = c;
            FISH.ctx = c.getContext('2d');
            window.addEventListener('resize', fishResize);
        }
        fishResize();
    }

    function fishResize() {
        var c = FISH.canvas, panel = $('panel-arcade');
        if (!c || !panel || !FISH.ctx) return;
        var r = panel.getBoundingClientRect();
        if (!r.width || !r.height) return;
        var dpr = Math.min(2, window.devicePixelRatio || 1);
        c.style.left = r.left + 'px';
        c.style.top = r.top + 'px';
        c.style.width = r.width + 'px';
        c.style.height = r.height + 'px';
        c.width = Math.round(r.width * dpr);
        c.height = Math.round(r.height * dpr);
        FISH.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function fishSpawn() {
        var c = FISH.canvas;
        if (!c) return;
        var w = parseFloat(c.style.width) || 800, h = parseFloat(c.style.height) || 600;
        var dir = Math.random() < 0.5 ? 1 : -1;
        var len = 16 + Math.random() * 22;
        var speed = (10 + Math.random() * 14) * dir;
        FISH.pool.push({
            x: dir > 0 ? -len * 2.4 : w + len * 2.4,
            y: h * (0.18 + Math.random() * 0.64),
            vx: speed,
            vy: (Math.random() - 0.5) * 5,
            len: len,
            phase: Math.random() * Math.PI * 2,
            wob: 0.6 + Math.random() * 0.9,
            alpha: 0.11 + Math.random() * 0.09
        });
    }

    function fishShape(ctx, f, t) {
        var L = f.len, H = L * 0.46;
        var wag = Math.sin(t * 2.4 + f.phase) * 0.45;
        ctx.beginPath();
        ctx.moveTo(-L, 0);
        ctx.bezierCurveTo(-L * 0.35, -H, L * 0.45, -H * 0.92, L * 0.92, 0);
        ctx.bezierCurveTo(L * 0.45, H * 0.92, -L * 0.35, H, -L, 0);
        ctx.closePath();
        ctx.fill();
        /* tail */
        ctx.save();
        ctx.translate(-L * 0.92, 0);
        ctx.rotate(wag);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(-L * 0.62, -H * 0.72);
        ctx.lineTo(-L * 0.5, 0);
        ctx.lineTo(-L * 0.62, H * 0.72);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        /* dorsal fin */
        ctx.beginPath();
        ctx.moveTo(-L * 0.15, -H * 0.72);
        ctx.quadraticCurveTo(L * 0.05, -H * 1.5, L * 0.32, -H * 0.55);
        ctx.closePath();
        ctx.fill();
    }

    function fishFrame(t) {
        if (!FISH.canvas || !FISH.ctx) return;
        var panel = $('panel-arcade');
        if (!panel || !panel.classList.contains('active')) { fishStop(); return; }
        var ctx = FISH.ctx;
        var w = parseFloat(FISH.canvas.style.width) || 800;
        var h = parseFloat(FISH.canvas.style.height) || 600;
        var dt = Math.min(0.05, FISH.last ? (t - FISH.last) / 1000 : 0.016);
        FISH.last = t;
        FISH.tick = (FISH.tick || 0) + 1;
        /* the sidebar can collapse under us, so re-anchor now and then */
        if (FISH.tick % 90 === 0) fishResize();
        ctx.clearRect(0, 0, w, h);
        if (!FISH.nextAt) FISH.nextAt = t + 4000 + Math.random() * 6000;
        if (t >= FISH.nextAt) {
            if (FISH.pool.length < FISH_MAX) fishSpawn();
            FISH.nextAt = t + 11000 + Math.random() * 16000;
        }
        ctx.save();
        ctx.fillStyle = 'rgba(196, 255, 240, 1)';
        ctx.shadowColor = 'rgba(53, 240, 176, .45)';
        ctx.shadowBlur = 18;
        for (var i = FISH.pool.length - 1; i >= 0; i--) {
            var f = FISH.pool[i];
            f.x += f.vx * dt;
            f.y += Math.sin(t / 1400 + f.phase) * f.wob * dt * 12 + f.vy * dt;
            ctx.globalAlpha = f.alpha;
            ctx.save();
            ctx.translate(f.x, f.y);
            ctx.scale(f.vx < 0 ? -1 : 1, 1);
            fishShape(ctx, f, t / 1000);
            ctx.restore();
            if (f.x < -f.len * 4 || f.x > w + f.len * 4) FISH.pool.splice(i, 1);
        }
        ctx.globalAlpha = 1;
        ctx.restore();
        FISH.raf = requestAnimationFrame(fishFrame);
    }

    function fishStart() {
        try {
            if (!FISH.canvas) fishSetup();
            if (!FISH.canvas) return;
            if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
            FISH.canvas.style.display = 'block';
            fishResize();
            if (FISH.raf) return;
            FISH.last = 0;
            FISH.raf = requestAnimationFrame(fishFrame);
        } catch (e) { }
    }

    function fishStop() {
        if (FISH.raf) { try { cancelAnimationFrame(FISH.raf); } catch (e) { } FISH.raf = 0; }
        if (FISH.canvas) FISH.canvas.style.display = 'none';
    }

    function boot() {
        startTick();
        injectCss();
        injectNav();
        var tries = 0;
        var t = setInterval(function () {
            tries++;
            var ok = injectNav();
            if (ok || tries > 40) clearInterval(t);
            if (ok) { panelHost(); fishSetup(); watchPanel(); }
        }, 500);
        try {
            if (typeof firebase !== 'undefined' && firebase.auth) {
                firebase.auth().onAuthStateChanged(function (u) { onAuth(u); });
            }
        } catch (e) { }
        if (S.installed) return;
        S.installed = true;
    }

    window.FishArcade = {
        installed: true, v2: true, version: VERSION,
        open: open, openPanel: open, state: S,
        openFull: openOverlay, closeFull: closeOverlay, popup: showChallengePopup,
        coins: function () { return num((S.profile || {}).coins); },
        credits: function () { return num((S.profile || {}).credits); },
        create: createDuel, accept: acceptDuel, cancel: cancelDuel,
        cell: playCell, tap: tapReflex, pick: submitPick, bj: bjAct,
        spin: slotsSpin, bet: rouletteBet, show: pokerReveal,
        uno: unoPlay, unoDraw: unoDraw, drawCard: unoDraw,
        solo: playSolo, exchange: exchange, casino: toggleCasino,
        activity: currentActivity, activityLabel: activityLabel,
        refresh: function () { refreshLeaders(); fillTargets(); renderLobby(); renderRoom(); },
        leaders: refreshLeaders, people: function () { return S.people; },
        render: function () { paintDuel(); renderLobby(); paintWallet(); }
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
