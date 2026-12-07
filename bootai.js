/* =====================================================================
   BOOT AI  ·  Aegis Prime site-wide boot control
   ---------------------------------------------------------------------
   One shared script for every Sp1der page (index.html + sp1der.html).

   WHAT IT DOES
     · When the AI account (Aegis Prime) is signed in, a "Boot AI" item
       appears in the sidebar with the site-control panel.
     · SCENE ONE  - the AI takes every screen at once.  All connected
       users (except the AI's own page) are parked on a "resource
       request" screen and cannot use the site until it is released.
     · SCENE TWO  - the AI sets how long the boot lasts, then starts it.
       Everyone sees the same synced brain map filling with what Aegis
       Prime actually knows, and at the end their own per-user folder
       opens and shows what the AI knows about them.
     · When the timer runs out the overlay hides itself and the site
       goes back to normal.  A reload resumes at the right place.

   STATE
     Firestore:  system/bootAI        (one document, everyone listens)
     Everything is computed from startAt + duration so a reload, a slow
     tab or a phone all land on the same frame.
   ===================================================================== */
(function () {
    'use strict';
    if (window.__BOOTAI__) return;
    window.__BOOTAI__ = true;

    var VERSION = '1.2.1';
    /* the AI account: only this login (and the site's own aegis operators) ever see the panel */
    var AI_EMAIL = 'sp1der-prime@sp1der.com';
    var AI_EMAILS = ['sp1der-prime@sp1der.com', 'sp1der@sp1der.com'];
    var HOLD_MAX_MS = 45 * 60 * 1000;          /* a hold older than this is ignored so nobody is ever stuck */
    var MAX_NODES = 140;

    var $ = function (id) { return document.getElementById(id); };
    function esc(v) {
        return String(v === undefined || v === null ? '' : v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
    function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
    function ease(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }
    function now() { return Date.now(); }
    function fmtClock(ms) {
        ms = Math.max(0, ms | 0);
        var s = Math.floor(ms / 1000), m = Math.floor(s / 60);
        return (m ? m + ':' + String(s % 60).padStart(2, '0') : s + 's');
    }
    function fb() { try { return typeof firebase !== 'undefined' ? firebase : null; } catch (e) { return null; } }
    function fdb() { var f = fb(); if (!f) return null; try { return f.firestore(); } catch (e) { return null; } }
    function fauth() { var f = fb(); if (!f) return null; try { return f.auth(); } catch (e) { return null; } }
    function toast(msg) {
        if (typeof window.toast === 'function') { try { window.toast(String(msg)); return; } catch (e) { } }
        var t = document.createElement('div');
        t.style.cssText = 'position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:2147483647;background:#0a1512;color:#dff7ef;border:1px solid rgba(53,240,176,.45);border-radius:10px;padding:11px 18px;font:600 13px/1.4 Segoe UI,sans-serif;max-width:86vw;';
        t.textContent = String(msg || '');
        document.body.appendChild(t);
        setTimeout(function () { try { t.remove(); } catch (e) { } }, 3600);
    }

    var S = {
        me: null, isAI: false, doc: null, unsub: null, runId: '',
        panelMounted: false, adminTab: 'sequence',
        usersCache: [], usersLoaded: false, consoleOpen: false, autoLanded: false, userNavigated: false, selectedUid: '', search: '',
        logTail: '', overlay: null, engine: null, forced: false, preview: null, lastError: ''
    };

    /* =================================================================
       1. STYLES  (scoped to .bai-* so the app theme is untouched)
       ================================================================= */
    var CSS = [
        /* ----- admin panel ----- */
        '.bai-panel{padding:22px;overflow-y:auto;height:100%;}',
        '.bai-wrap{max-width:1080px;margin:0 auto;}',
        '.bai-hero{position:relative;border:1px solid var(--border);border-radius:18px;padding:22px 24px;margin-bottom:16px;overflow:hidden;background:radial-gradient(120% 140% at 12% 0%,rgba(53,240,176,.12),transparent 58%),linear-gradient(160deg,rgba(23,12,51,.95),rgba(9,6,24,.96));}',
        '.bai-hero:after{content:"";position:absolute;inset:0;pointer-events:none;background:repeating-linear-gradient(0deg,rgba(255,255,255,.028) 0 1px,transparent 1px 3px);opacity:.7;}',
        '.bai-hero:before{content:"";position:absolute;right:-90px;top:-120px;width:340px;height:340px;border-radius:50%;border:1px solid rgba(53,240,176,.22);box-shadow:0 0 0 26px rgba(53,240,176,.05),0 0 0 58px rgba(53,240,176,.03),inset 0 0 60px rgba(53,240,176,.08);pointer-events:none;}',
        '.bai-hero>*{position:relative;z-index:1;}',
        '.bai-kicker{font:700 10px/1 ui-monospace,Consolas,monospace;letter-spacing:.28em;color:#35f0b0;text-transform:uppercase;margin-bottom:10px;}',
        '#panel-bootai .bai-title{font-size:1.38rem !important;font-weight:800;line-height:1.2;letter-spacing:-.01em !important;text-transform:none !important;margin:0 0 7px;color:#fff !important;-webkit-text-fill-color:#fff !important;background:none !important;text-shadow:0 0 22px rgba(53,240,176,.35) !important;}',
        '#panel-bootai .bai-title span{color:#ffc861 !important;-webkit-text-fill-color:#ffc861 !important;}',
        '.bai-title span{color:#ffc861;}',
        '.bai-sub{color:var(--text-dim);font-size:.84rem;line-height:1.6;max-width:70ch;margin:0;}',
        '.bai-pill{display:inline-flex;align-items:center;gap:7px;border-radius:999px;border:1px solid var(--border);background:rgba(0,0,0,.35);padding:5px 12px;font:700 10px/1 ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase;color:var(--text-dim);}',
        '.bai-pill i{width:7px;height:7px;border-radius:50%;background:#7d6fa3;box-shadow:0 0 0 0 rgba(125,111,163,.6);}',
        '.bai-pill[data-s="hold"] i{background:#ffc861;box-shadow:0 0 12px #ffc861;}',
        '.bai-pill[data-s="boot"] i{background:#35f0b0;box-shadow:0 0 12px #35f0b0;animation:bai-blink 1.4s infinite;}',
        '.bai-pill[data-s="boot"]{border-color:rgba(53,240,176,.5);color:#9df5d9;}',
        '.bai-pill[data-s="hold"]{border-color:rgba(255,200,97,.5);color:#ffd98a;}',
        '@keyframes bai-blink{0%,100%{opacity:1}50%{opacity:.35}}',
        '.bai-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;}',
        '.bai-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start;}',
        '.bai-grid4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:18px;align-items:start;margin-top:12px;}',
        '@media(max-width:1180px){.bai-grid4{grid-template-columns:repeat(2,minmax(0,1fr));}}',
        '@media(max-width:640px){.bai-grid4{grid-template-columns:1fr;}}',
        '.bai-card{position:relative;border:1px solid var(--border);border-radius:16px;background:linear-gradient(165deg,rgba(23,12,51,.82),rgba(9,6,24,.9));padding:20px;box-shadow:0 14px 40px rgba(0,0,0,.35);transition:border-color .18s;}',
        '.bai-card:before{content:"";position:absolute;left:20px;right:20px;top:0;height:1px;background:linear-gradient(90deg,transparent,rgba(53,240,176,.45),transparent);}',
        '.bai-card:hover{border-color:rgba(53,240,176,.32);}',
        '.bai-card h3{margin:0 0 6px;font-size:1rem;letter-spacing:-.2px;display:flex;align-items:center;}',
        '.bai-card .bai-note{font-size:.76rem;color:var(--text-faint);line-height:1.6;margin:0 0 12px;}',
        '.bai-step{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:7px;background:rgba(53,240,176,.14);border:1px solid rgba(53,240,176,.4);color:#35f0b0;font:800 11px/1 ui-monospace,monospace;margin-right:8px;vertical-align:1px;}',
        '.bai-btn{border:1px solid var(--border);background:rgba(255,255,255,.04);color:var(--text);border-radius:11px;padding:11px 16px;font:600 .82rem/1 var(--font);cursor:pointer;transition:border-color .15s,background .15s,transform .12s;}',
        '.bai-btn:hover{border-color:var(--border-active);background:rgba(160,32,240,.12);}',
        '.bai-btn:active{transform:translateY(1px);}',
        '.bai-btn[disabled]{opacity:.4;cursor:not-allowed;}',
        '.bai-btn.primary{background:linear-gradient(135deg,#a020f0,#6a11a8);border-color:transparent;color:#fff;box-shadow:0 8px 26px rgba(160,32,240,.35);}',
        '.bai-btn.gold{background:linear-gradient(135deg,#ffc861,#e09b1d);border-color:transparent;color:#241503;font-weight:800;box-shadow:0 8px 26px rgba(255,200,97,.28);}',
        '.bai-btn.danger{border-color:rgba(255,0,85,.45);color:#ff8ab0;}',
        '.bai-btn.danger:hover{background:rgba(255,0,85,.12);}',
        '.bai-btn.wide{width:100%;justify-content:center;}',
        '.bai-field{display:flex;flex-direction:column;gap:6px;margin-bottom:12px;}',
        '.bai-field label{font:700 10px/1 ui-monospace,monospace;letter-spacing:.14em;text-transform:uppercase;color:var(--text-faint);}',
        '.bai-field input,.bai-field textarea,.bai-field select{background:rgba(0,0,0,.42);border:1px solid var(--border);border-radius:10px;color:var(--text);padding:10px 12px;font:500 .84rem/1.5 var(--font);outline:none;width:100%;box-sizing:border-box;}',
        '.bai-field input:focus,.bai-field textarea:focus{border-color:var(--border-active);}',
        '.bai-field textarea{resize:vertical;min-height:74px;}',
        '.bai-field textarea.mono{font-family:ui-monospace,Consolas,monospace;font-size:.78rem;line-height:1.6;min-height:150px;}',
        '.bai-mini{font:600 10px/1.5 ui-monospace,monospace;color:var(--text-faint);letter-spacing:.04em;}',
        '.bai-details{border:1px dashed rgba(160,32,240,.35);border-radius:12px;padding:0 12px;margin:0 0 12px;background:rgba(160,32,240,.05);}',
        '.bai-details summary{cursor:pointer;padding:11px 0;font-size:.8rem;font-weight:700;color:var(--text-dim);list-style:none;}',
        '.bai-details summary::-webkit-details-marker{display:none;}',
        '.bai-details summary:before{content:"+";display:inline-block;width:16px;color:#35f0b0;font-family:monospace;}',
        '.bai-details[open] summary:before{content:"-";}',
        '.bai-details .bai-dbody{padding:0 0 12px;font-size:.78rem;line-height:1.7;color:var(--text-dim);}',
        '.bai-details .bai-dbody b{color:#fff;}',
        '.bai-tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--border);margin:4px 0 18px;}',
        '.bai-tab{background:none;border:none;border-bottom:2px solid transparent;color:var(--text-faint);padding:9px 14px;font:700 .74rem/1 var(--font);letter-spacing:.06em;text-transform:uppercase;cursor:pointer;}',
        '.bai-tab.on{color:#fff;border-color:#35f0b0;}',
        '.bai-ok{color:#35f0b0;}',
        '.bai-warn{color:#ffc861;}',
        '.bai-bad{color:#ff7aa8;}',
        '.bai-console{border:1px solid var(--border);border-radius:10px;background:#040a08;color:#8ff0d2;font:500 .72rem/1.65 ui-monospace,Consolas,monospace;padding:10px 12px;max-height:130px;overflow:auto;white-space:pre-wrap;margin-top:8px;}',
        '.bai-nodechip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--border);border-radius:999px;padding:4px 10px;font:600 .7rem/1 var(--font);color:var(--text-dim);margin:0 6px 6px 0;}',
        '.bai-nodechip b{color:#fff;font-weight:700;}',
        '.bai-nodechip button{background:none;border:none;color:#ff7aa8;cursor:pointer;font-size:.9rem;line-height:1;padding:0 0 0 2px;}',
        '.bai-userrow{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:8px 10px;border-radius:9px;cursor:pointer;border:1px solid transparent;font-size:.8rem;}',
        '.bai-userrow:hover{background:rgba(160,32,240,.1);border-color:var(--border);}',
        '.bai-userrow.on{background:rgba(53,240,176,.08);border-color:rgba(53,240,176,.4);}',
        '.bai-userrow .bai-u2{color:var(--text-faint);font-size:.72rem;}',
        '.bai-empty{border:1px dashed var(--border);border-radius:12px;padding:18px;text-align:center;color:var(--text-faint);font-size:.8rem;}',

        /* =================================================================
           user-side overlay
           ================================================================= */
        '#baiRoot{position:fixed;inset:0;z-index:2147483600;display:none;font-family:"Segoe UI",system-ui,-apple-system,sans-serif;color:#e6fff7;background:#040a0c;isolation:isolate;contain:paint;transform:translateZ(0);}',
        /* floating launcher: always one click from any panel */
        /* floating dock: outside the app tree so a re-render cannot remove it */
        '.bai-dock{position:fixed;right:20px;bottom:20px;z-index:2147483000;display:none;flex-direction:column;align-items:flex-end;gap:10px;}',
        '.bai-dockcard{display:none;width:312px;max-width:calc(100vw - 32px);border-radius:16px;border:1px solid rgba(53,240,176,.38);background:linear-gradient(170deg,rgba(8,30,29,.985),rgba(3,10,12,.995));box-shadow:0 26px 64px rgba(0,0,0,.65);padding:14px;color:#e6fff7;}',
        '.bai-dockcard.on{display:block;animation:bai-drop .16s ease-out;}',
        '@keyframes bai-drop{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}',
        '.bai-dockh{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;font:800 10px/1 ui-monospace,Consolas,monospace;letter-spacing:.2em;text-transform:uppercase;color:#9df5d9;}',
        '.bai-dockh b{color:#ffc861;}',
        '.bai-dockh em{font-style:normal;font-weight:600;color:rgba(230,255,247,.55);letter-spacing:.06em;text-transform:none;font-size:10px;}',
        '.bai-dockrow{display:flex;gap:8px;align-items:center;margin-bottom:8px;}',
        '.bai-dockcard .bai-btn{padding:9px 12px;font-size:.74rem;border-radius:10px;}',
        '.bai-dockdur{width:62px;background:rgba(0,0,0,.5);border:1px solid rgba(53,240,176,.3);border-radius:9px;color:#e6fff7;padding:8px 6px;font:700 .78rem/1 ui-monospace,Consolas,monospace;text-align:center;outline:none;-moz-appearance:textfield;}',
        '.bai-dockdur::-webkit-outer-spin-button,.bai-dockdur::-webkit-inner-spin-button{-webkit-appearance:none;margin:0;}',
        '.bai-dockbar{height:4px;border-radius:99px;background:rgba(255,255,255,.09);overflow:hidden;margin:2px 0 9px;}',
        '.bai-dockbar i{display:block;height:100%;width:0;background:linear-gradient(90deg,#35f0b0,#ffc861);transition:width .3s linear;}',
        '.bai-dockfoot{display:flex;justify-content:space-between;align-items:center;gap:8px;}',
        '.bai-link{background:none;border:none;color:#35f0b0;font:700 10px/1 ui-monospace,Consolas,monospace;letter-spacing:.08em;cursor:pointer;padding:2px 0;white-space:nowrap;}',
        '.bai-link:hover{text-decoration:underline;}',
        /* prime console mode: the app hides every .panel, so the panel gets its own layer */
        '.bai-consolehost{position:fixed;inset:0;z-index:2147483000;display:none;overflow:auto;background:radial-gradient(120% 120% at 50% -10%,rgba(6,28,27,.98),rgba(2,6,8,.995));padding:16px 18px 48px;}',
        '.bai-consolehost.on{display:block;}',
        '.bai-consolehost .bai-panel{padding:0;height:auto;}',
        '.bai-consolehost .bai-wrap{max-width:1080px;margin:0 auto;}',
        '.bai-consoleclose{position:fixed;right:22px;top:16px;z-index:2147483001;padding:9px 14px;border-radius:10px;border:1px solid rgba(53,240,176,.45);background:rgba(6,20,20,.94);color:#9df5d9;font:700 10px/1 ui-monospace,Consolas,monospace;letter-spacing:.16em;text-transform:uppercase;cursor:pointer;}',
        '.bai-consoleclose:hover{border-color:#35f0b0;color:#fff;}',
        '.pp-chipbtn.bai-chip{color:#9df5d9;border-color:rgba(53,240,176,.45);}',
        '.bai-consolehost{background:#03090b;}',
        '/* the console theme restyles h1/p globally, so pin the panel typography */',
        '#baiConsoleHost .bai-hero{background:linear-gradient(160deg,rgba(7,32,30,.96),rgba(3,10,12,.99)) !important;border-color:rgba(53,240,176,.22) !important;}',
        '#baiConsoleHost .bai-card{background:linear-gradient(165deg,rgba(9,28,27,.94),rgba(3,10,12,.98)) !important;border-color:rgba(53,240,176,.16) !important;box-shadow:0 14px 40px rgba(0,0,0,.35) !important;}',
        '#baiConsoleHost .bai-title{font-size:1.38rem !important;line-height:1.25 !important;margin:0 0 8px !important;color:#fff !important;text-shadow:none !important;letter-spacing:-.01em !important;}',
        '#baiConsoleHost .bai-title span{color:#ffc861 !important;}',
        '#baiConsoleHost .bai-kicker{font-size:10px !important;line-height:1 !important;color:#35f0b0 !important;text-shadow:none !important;letter-spacing:.28em !important;margin:0 0 10px !important;}',
        '#baiConsoleHost .bai-sub{font-size:.84rem !important;line-height:1.6 !important;color:rgba(214,247,238,.72) !important;text-shadow:none !important;margin:0 !important;max-width:70ch;}',
        '#baiConsoleHost .bai-card h3{font-size:1rem !important;line-height:1.35 !important;color:#fff !important;text-shadow:none !important;margin:0 0 6px !important;display:flex;align-items:center;}',
        '#baiConsoleHost .bai-note{font-size:.76rem !important;line-height:1.6 !important;color:rgba(214,247,238,.55) !important;text-shadow:none !important;margin:0 0 12px !important;}',
        '#baiConsoleHost .bai-mini{color:rgba(214,247,238,.5) !important;text-shadow:none !important;}',
        '#baiConsoleHost .bai-btn{text-shadow:none !important;}',
        '#baiConsoleHost .bai-field label{color:rgba(214,247,238,.5) !important;}',
        '.pp-chipbtn.bai-chip[data-s="hold"]{color:#ffd98a;border-color:rgba(255,200,97,.6);}',
        'body.bai-lock .bai-dock{display:none!important;}',
        '.bai-launch{display:none;align-items:center;gap:9px;padding:11px 16px;border-radius:14px;border:1px solid rgba(53,240,176,.45);background:linear-gradient(160deg,rgba(7,28,27,.96),rgba(3,12,14,.98));color:#e6fff7;font:800 10px/1 ui-monospace,Consolas,monospace;letter-spacing:.18em;text-transform:uppercase;cursor:pointer;box-shadow:0 14px 38px rgba(0,0,0,.55);transition:border-color .15s,transform .12s;}',
        '.bai-launch:hover{border-color:#35f0b0;transform:translateY(-1px);}',
        '.bai-launch:active{transform:translateY(0);}',
        '.bai-launch i{width:8px;height:8px;border-radius:50%;background:#4b5a63;flex:0 0 auto;}',
        '.bai-launch[data-s="hold"]{border-color:rgba(255,200,97,.55);color:#ffe4b0;}',
        '.bai-launch[data-s="hold"] i{background:#ffc861;box-shadow:0 0 12px #ffc861;}',
        '.bai-launch[data-s="boot"] i{background:#35f0b0;box-shadow:0 0 12px #35f0b0;animation:bai-blink 1.4s infinite;}',
        '.bai-launch b{color:#35f0b0;font-weight:800;}',
        '@media(max-width:760px){.bai-dock{right:12px;bottom:12px;}.bai-launch{padding:9px 12px;font-size:9px;}}',
        'body.bai-lock #appShell,body.bai-lock #spaceCanvas,body.bai-lock .toast{visibility:hidden!important;}',
        '#baiRoot[data-folder="1"] #baiCanvas{opacity:.32;filter:blur(3px);transition:opacity .5s,filter .5s;}',
        '#baiCanvas{transition:opacity .45s,filter .45s;}',
        '#baiRoot.on{display:block;}',
        '#baiRoot *{box-sizing:border-box;}',
        '#baiRoot canvas{position:absolute;inset:0;width:100%;height:100%;display:block;}',
        '.bai-veil{position:absolute;inset:0;pointer-events:none;background:radial-gradient(120% 90% at 50% 0%,rgba(53,240,176,.1),transparent 60%),radial-gradient(90% 80% at 50% 110%,rgba(0,0,0,.9),transparent 55%);}',
        '.bai-veil:before{content:"";position:absolute;inset:0;background:repeating-linear-gradient(0deg,rgba(255,255,255,.02) 0 1px,transparent 1px 3px);mix-blend-mode:overlay;}',
        '.bai-veil:after{content:"";position:absolute;inset:0;background:radial-gradient(50% 40% at 50% 50%,transparent 55%,rgba(0,0,0,.65) 100%);}',
        '.bai-hud{position:absolute;inset:0;padding:22px 28px 84px;pointer-events:none;display:flex;flex-direction:column;overflow:hidden;}',
        '.bai-top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;}',
        '.bai-brand{font:800 11px/1 ui-monospace,Consolas,monospace;letter-spacing:.34em;text-transform:uppercase;color:#8ff0d2;display:flex;align-items:center;gap:10px;}',
        '.bai-brand .bai-dot{width:8px;height:8px;border-radius:50%;background:#35f0b0;box-shadow:0 0 14px #35f0b0;animation:bai-blink 1.6s infinite;}',
        '.bai-brand small{display:block;font-size:9px;letter-spacing:.2em;color:rgba(143,240,210,.45);margin-top:6px;}',
        '.bai-meta{text-align:right;font:700 10px/1.9 ui-monospace,Consolas,monospace;letter-spacing:.14em;text-transform:uppercase;color:rgba(143,240,210,.6);}',
        '.bai-meta b{color:#fff;letter-spacing:.08em;}',
        '.bai-center{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;overflow:hidden;}',
        '.bai-eyebrow{font:700 10px/1 ui-monospace,monospace;letter-spacing:.4em;text-transform:uppercase;color:#ffc861;margin-bottom:14px;flex:0 0 auto;}',
        '.bai-h1{font-size:clamp(1.3rem,2.9vw,2.5rem);font-weight:800;letter-spacing:-1.2px;line-height:1.08;margin:0 0 10px;max-width:26ch;text-shadow:0 0 40px rgba(53,240,176,.25);flex:0 0 auto;}',
        '.bai-h1 em{font-style:normal;color:#35f0b0;}',
        '.bai-lede{color:rgba(214,247,238,.72);font-size:clamp(.8rem,1.15vw,.98rem);line-height:1.7;max-width:58ch;margin:0 0 20px;flex:0 0 auto;}',
        '.bai-lede b{color:#fff;}',
        '.bai-holdstage{position:relative;width:min(264px,30vmin);aspect-ratio:1;margin:0 auto 20px;flex:0 0 auto;}',
        '.bai-ring{position:absolute;inset:0;border-radius:50%;border:1px solid rgba(53,240,176,.22);}',
        '.bai-ring.r2{inset:12%;border-color:rgba(53,240,176,.16);animation:bai-spin 18s linear infinite;}',
        '.bai-ring.r3{inset:24%;border-color:rgba(255,200,97,.18);animation:bai-spin 12s linear reverse infinite;}',
        '.bai-ring.r2:before,.bai-ring.r3:before{content:"";position:absolute;top:-3px;left:50%;width:6px;height:6px;margin-left:-3px;border-radius:50%;background:#35f0b0;box-shadow:0 0 12px #35f0b0;}',
        '.bai-ring.r3:before{background:#ffc861;box-shadow:0 0 12px #ffc861;}',
        '.bai-core{position:absolute;inset:34%;border-radius:50%;background:radial-gradient(circle at 42% 38%,#c8fff0,#35f0b0 42%,#0d6b50 72%,#031a15);box-shadow:0 0 60px rgba(53,240,176,.45),inset 0 0 30px rgba(255,255,255,.35);animation:bai-breathe 3.4s ease-in-out infinite;}',
        '.bai-core:after{content:"";position:absolute;inset:-40%;border-radius:50%;border:1px solid rgba(53,240,176,.3);animation:bai-pulse 2.8s ease-out infinite;}',
        '@keyframes bai-spin{to{transform:rotate(360deg)}}',
        '@keyframes bai-breathe{0%,100%{transform:scale(.96);opacity:.9}50%{transform:scale(1.05);opacity:1}}',
        '@keyframes bai-pulse{0%{transform:scale(.7);opacity:.7}100%{transform:scale(1.35);opacity:0}}',
        '.bai-holdline{display:flex;justify-content:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;flex:0 0 auto;}',
        '.bai-holdline span{border:1px solid rgba(53,240,176,.3);border-radius:999px;padding:6px 12px;font:700 9px/1 ui-monospace,monospace;letter-spacing:.18em;text-transform:uppercase;color:#9df5d9;background:rgba(53,240,176,.07);}',
        '.bai-holdline span.warn{border-color:rgba(255,200,97,.35);color:#ffd98a;background:rgba(255,200,97,.07);}',
        '.bai-holdnote{margin-top:14px;font:600 10px/1.8 ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase;color:rgba(143,240,210,.45);flex:0 0 auto;}',
        '.bai-bottom{position:absolute;left:28px;right:28px;bottom:22px;display:flex;flex-direction:column;gap:9px;}',
        '.bai-bar{position:relative;height:4px;border-radius:999px;background:rgba(255,255,255,.08);overflow:hidden;}',
        '.bai-bar i{position:absolute;inset:0 auto 0 0;width:0;border-radius:999px;background:linear-gradient(90deg,#35f0b0,#b9ffe9);box-shadow:0 0 18px rgba(53,240,176,.7);transition:width .4s linear;}',
        '.bai-barrow{display:flex;justify-content:space-between;gap:12px;font:700 10px/1 ui-monospace,monospace;letter-spacing:.14em;text-transform:uppercase;color:rgba(143,240,210,.6);}',
        '.bai-log{position:absolute;left:30px;bottom:70px;font:500 10px/1.85 ui-monospace,Consolas,monospace;color:rgba(143,240,210,.42);max-width:42ch;pointer-events:none;}',
        '.bai-log div{opacity:0;transform:translateY(4px);transition:opacity .5s,transform .5s;}',
        '.bai-log div.on{opacity:1;transform:none;}',
        '.bai-log div:last-child{color:#9df5d9;}',
        '.bai-folder{position:absolute;left:50%;top:50%;width:min(440px,88vw);transform:translate(-50%,-50%) scale(.94);opacity:0;pointer-events:none;transition:opacity .6s ease,transform .6s cubic-bezier(.2,.9,.2,1);background:linear-gradient(170deg,rgba(10,26,23,.96),rgba(3,10,9,.98));border:1px solid rgba(53,240,176,.35);border-radius:16px;padding:22px 24px;box-shadow:0 30px 90px rgba(0,0,0,.8),0 0 0 1px rgba(53,240,176,.08) inset;}',
        '.bai-folder.on{opacity:1;transform:translate(-50%,-50%) scale(1);pointer-events:auto;}',
        '.bai-folder:before{content:"";position:absolute;inset:0;border-radius:16px;pointer-events:none;background:repeating-linear-gradient(0deg,rgba(53,240,176,.05) 0 1px,transparent 1px 4px);}',
        '.bai-fh{display:flex;justify-content:space-between;align-items:center;gap:10px;font:800 10px/1 ui-monospace,monospace;letter-spacing:.28em;text-transform:uppercase;color:#ffc861;margin-bottom:6px;}',
        '.bai-ftab{font:600 9px/1 ui-monospace,monospace;letter-spacing:.2em;color:rgba(143,240,210,.5);border:1px solid rgba(143,240,210,.25);border-radius:6px;padding:4px 7px;}',
        '.bai-fpath{font:700 1.02rem/1.3 ui-monospace,Consolas,monospace;color:#e6fff7;margin:0 0 2px;word-break:break-all;}',
        '.bai-fpath span{color:#35f0b0;}',
        '.bai-fsub{font-size:.76rem;color:rgba(214,247,238,.55);margin:0 0 14px;}',
        '.bai-facts{list-style:none;margin:0;padding:0;display:grid;gap:7px;}',
        '.bai-facts li{display:flex;justify-content:space-between;gap:14px;font-size:.78rem;padding-bottom:7px;border-bottom:1px dashed rgba(53,240,176,.14);}',
        '.bai-facts li:last-child{border-bottom:none;}',
        '.bai-facts .k{color:rgba(214,247,238,.5);font:600 .7rem/1.5 ui-monospace,monospace;letter-spacing:.06em;text-transform:uppercase;flex:0 0 auto;}',
        '.bai-facts .v{color:#e6fff7;text-align:right;font-weight:600;word-break:break-word;}',
        '.bai-notes{margin-top:14px;padding-top:12px;border-top:1px solid rgba(53,240,176,.18);}',
        '.bai-notes h5{margin:0 0 6px;font:700 9px/1 ui-monospace,monospace;letter-spacing:.2em;text-transform:uppercase;color:#ffc861;}',
        '.bai-notes p{margin:0;font-size:.78rem;line-height:1.65;color:rgba(230,255,247,.85);white-space:pre-wrap;}',
        '.bai-done{position:absolute;inset:0;display:none;place-items:center;background:rgba(4,10,12,.72);backdrop-filter:blur(6px);z-index:4;}',
        '.bai-done.on{display:grid;}',
        '.bai-done div{text-align:center;}',
        '.bai-done b{display:block;font:800 clamp(1.2rem,3vw,2rem)/1.1 Segoe UI,sans-serif;letter-spacing:-.6px;margin-bottom:6px;}',
        '.bai-done span{font:700 10px/1 ui-monospace,monospace;letter-spacing:.28em;text-transform:uppercase;color:#35f0b0;}',
        '@media (max-width:640px){.bai-hud{padding:18px 18px 80px}.bai-bottom{left:18px;right:18px;bottom:18px}.bai-log{left:18px;bottom:64px;font-size:9px}.bai-folder{padding:18px}.bai-facts li{font-size:.74rem}.bai-holdstage{width:min(200px,34vmin)}.bai-holdline span{font-size:8px;padding:5px 9px}}',
        '@media (max-height:620px){.bai-holdstage{width:min(190px,24vmin);margin-bottom:12px}.bai-lede{display:none}.bai-h1{font-size:1.35rem}}',
        '@media (prefers-reduced-motion:reduce){#baiRoot *{animation:none!important;transition:none!important}}'
    ].join('\n');

    function injectCSS() {
        if ($('baiCSS')) return;
        var st = document.createElement('style');
        st.id = 'baiCSS';
        st.textContent = CSS;
        (document.head || document.documentElement).appendChild(st);
    }

    /* =================================================================
       2. FIRESTORE  ·  one shared document
       ================================================================= */
    function docRef() {
        var db = fdb();
        return db ? db.collection('system').doc('bootAI') : null;
    }
    /* Firestore refuses arrays inside arrays (edges are [from,to] pairs), so
       every payload is folded into plain objects on the way out and unfolded
       again on the way in. Older documents without pairs read back unchanged. */
    function fold(v, forceObj) {
        if (v === null || typeof v !== 'object') return v;
        if (Array.isArray(v)) {
            var nested = false;
            for (var i = 0; i < v.length; i++) if (Array.isArray(v[i]) || (v[i] && typeof v[i] === 'object' && v[i].$a)) nested = true;
            var out = [];
            for (var j = 0; j < v.length; j++) out.push(fold(v[j], nested));
            return (nested || forceObj) ? { $a: out } : out;
        }
        var o = {};
        Object.keys(v).forEach(function (k) { o[k] = fold(v[k], false); });
        return o;
    }
    function toStore(v) { return fold(v, false); }
    function fromStore(v) {
        if (v === null || typeof v !== 'object') return v;
        if (Array.isArray(v)) return v.map(fromStore);
        if (Array.isArray(v.$a)) return v.$a.map(function (x) { return fromStore(x); });
        var o = {};
        Object.keys(v).forEach(function (k) { o[k] = fromStore(v[k]); });
        return o;
    }

    async function patch(obj) {
        var ref = docRef();
        if (!ref) { S.lastError = 'database unavailable'; toast('Database unavailable.'); return false; }
        try {
            await ref.set(toStore(obj), { merge: true });
            S.lastError = '';
            return true;
        } catch (e) {
            S.lastError = String((e && (e.code ? e.code + ': ' : '') + ((e && e.message) || e)) || 'write rejected');
            toast('Boot AI write failed: ' + S.lastError);
            updateLiveBits();
            return false;
        }
    }
    function phaseOf(d) {
        d = d || {};
        if (!d.active) return 'idle';
        if (d.phase === 'boot') return 'boot';
        if (d.phase === 'hold') return 'hold';
        return 'idle';
    }
    function progressOf(d) {
        d = d || {};
        if (phaseOf(d) !== 'boot') return 0;
        var t0 = num(d.startAt), dur = num(d.duration) * 1000;
        if (!t0 || dur <= 0) return 0;
        var ref = d.paused ? num(d.pausedAt) || now() : now();
        return clamp((ref - t0) / dur, 0, 1);
    }

    /* =================================================================
       3. SIDEBAR BUTTON + PANEL MOUNT
       ================================================================= */
    function ensureNav() {
        var list = $('navList');
        if (!list) return;
        var btn = $('navBootAI');
        if (!btn) {
            btn = document.createElement('button');
            btn.className = 'nav-item';
            btn.id = 'navBootAI';
            btn.setAttribute('data-view', 'bootai');
            btn.style.display = 'none';
            btn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><path d="M12 2a2 2 0 0 1 2 2v1.28a7.5 7.5 0 0 1 3.6 1.5l.9-.9a2 2 0 1 1 2.83 2.83l-.9.9a7.5 7.5 0 0 1 1.5 3.6H23a2 2 0 0 1 0 4h-1.28a7.5 7.5 0 0 1-1.5 3.6l.9.9a2 2 0 0 1-2.83 2.83l-.9-.9a7.5 7.5 0 0 1-3.6 1.5V22a2 2 0 0 1-4 0v-1.28a7.5 7.5 0 0 1-3.6-1.5l-.9.9a2 2 0 1 1-2.83-2.83l.9-.9a7.5 7.5 0 0 1-1.5-3.6H1a2 2 0 0 1 0-4h1.28a7.5 7.5 0 0 1 1.5-3.6l-.9-.9A2 2 0 1 1 5.71 3.9l.9.9a7.5 7.5 0 0 1 3.6-1.5V4a2 2 0 0 1 2-2zm0 5.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z"/></svg> Boot AI';
            btn.addEventListener('click', function () {
                if (isPrimeConsole()) { mountConsolePanel(true); return; }
                if (typeof window.showView === 'function') window.showView('bootai');
                else mountPanel();
            });
            var divider = list.querySelector('.nav-divider');
            var admin = list.querySelector('[data-view="admin"]');
            if (divider) list.insertBefore(btn, divider);
            else if (admin) list.insertBefore(btn, admin);
            else list.appendChild(btn);
        }
        btn.style.display = S.isAI ? '' : 'none';
        if (S.isAI) ensureLauncher(); else hideLauncher();
    }

    /* ---------- floating dock: lives outside the app tree, so nothing can wipe it ---------- */
    function ensureLauncher() {
        var dock = $('baiDock');
        if (!dock) {
            dock = document.createElement('div');
            dock.id = 'baiDock';
            dock.className = 'bai-dock';
            dock.innerHTML =
                '<div class="bai-dockcard" id="baiDockCard">' +
                '  <div class="bai-dockh"><span>Boot <b>AI</b></span><em id="baiDockState">idle</em></div>' +
                '  <div class="bai-dockbody">' +
                '    <div class="bai-dockrow">' +
                '      <button class="bai-btn gold" id="baiDockHold" style="flex:1">Take every screen</button>' +
                '      <button class="bai-btn danger" id="baiDockRelease">Release</button>' +
                '    </div>' +
                '    <div class="bai-dockrow">' +
                '      <input class="bai-dockdur" id="baiDockDur" type="number" min="20" max="900" step="5" value="90">' +
                '      <span class="bai-mini">sec</span>' +
                '      <button class="bai-btn primary" id="baiDockStart" style="flex:1">Start boot</button>' +
                '    </div>' +
                '    <div class="bai-dockbar"><i id="baiDockBar"></i></div>' +
                '    <div class="bai-dockfoot"><span id="baiDockMeta" class="bai-mini">ready</span>' +
                '      <button class="bai-link" id="baiDockOpen">open full panel &rarr;</button></div>' +
                '  </div>' +
                '</div>' +
                '<button class="bai-launch" id="baiLaunch" type="button"><i></i><span>Boot <b>AI</b></span></button>';
            document.body.appendChild(dock);

            $('baiLaunch').addEventListener('click', function () {
                var card = $('baiDockCard');
                var open = card.classList.toggle('on');
                var b = $('baiLaunch');
                if (b) b.setAttribute('aria-expanded', open ? 'true' : 'false');
                syncLauncher();
            });
            $('baiDockOpen').addEventListener('click', function () {
                var card = $('baiDockCard'); if (card) card.classList.remove('on');
                if (isPrimeConsole()) mountConsolePanel(true);
                else if (typeof window.showView === 'function') window.showView('bootai');
                else mountPanel();
            });
            $('baiDockHold').addEventListener('click', function () {
                startHold($('baiHoldHead') ? $('baiHoldHead').value : '', $('baiHoldSub') ? $('baiHoldSub').value : '')
                    .catch(function (e) { toast('Boot AI write failed: ' + ((e && e.message) || e)); });
            });
            $('baiDockRelease').addEventListener('click', function () {
                release().catch(function (e) { toast('Boot AI write failed: ' + ((e && e.message) || e)); });
            });
            $('baiDockStart').addEventListener('click', function () {
                var v = Math.max(20, Math.min(900, num($('baiDockDur').value) || 90));
                startBoot(v).then(function (ok) {
                    if (!ok) toast('Boot did not start — ' + (S.lastError || 'the shared document rejected the write'));
                }).catch(function (e) { toast('Boot AI write failed: ' + ((e && e.message) || e)); });
            });
        }
        var act = document.querySelector('#contentArea > .panel.active');
        var onOwnPanel = !!(act && act.id === 'panel-bootai');
        dock.style.display = (S.isAI && !onOwnPanel) ? 'flex' : 'none';
        var pill = $('baiLaunch');
        if (pill) pill.style.display = 'inline-flex';
        syncLauncher();
    }

    function hideLauncher() {
        var dock = $('baiDock');
        if (dock) dock.style.display = 'none';
    }

    function syncLauncher() {
        var dock = $('baiDock');
        if (!dock) return;
        var d = S.doc || {};
        var p = phaseOf(d);
        var prog = progressOf(d);
        var pill = $('baiLaunch');
        if (pill) pill.setAttribute('data-s', p === 'idle' ? '' : p);
        var st = $('baiDockState');
        if (st) st.textContent = p === 'idle' ? 'idle' : p === 'hold' ? 'holding every screen' : (prog >= 1 ? 'boot complete' : Math.round(prog * 100) + '%');
        var bar = $('baiDockBar');
        if (bar) bar.style.width = Math.round(prog * 100) + '%';
        var meta = $('baiDockMeta');
        if (meta && S.lastError) { meta.textContent = 'last write failed — ' + S.lastError; meta.style.color = '#ff9b8f'; }
        else if (meta) meta.textContent = p === 'idle' ? 'ready' : p === 'hold'
            ? 'every page parked since ' + (d.holdAt ? new Date(num(d.holdAt)).toLocaleTimeString() : 'now')
            : (num(d.duration) || 90) + 's run &middot; ' + ((d.nodes || []).length) + ' nodes';
        if (meta && !S.lastError) meta.style.color = '';
        var holdBtn = $('baiDockHold'), relBtn = $('baiDockRelease'), startBtn = $('baiDockStart');
        if (holdBtn) { holdBtn.disabled = !!(p === 'hold'); holdBtn.textContent = p === 'hold' ? 'Holding every screen' : 'Take every screen'; }
        if (relBtn) relBtn.disabled = !(p === 'hold' || p === 'boot');
        if (startBtn) startBtn.textContent = p === 'boot' ? 'Restart boot' : 'Start boot';
        if ($('baiDockDur') && !$('baiDockDur').value) $('baiDockDur').value = Math.round(num(d.duration) || 90);
    }

    /* the AI account lands on its own panel once per page load */
    function landOnBootAI() {
        if (!S.isAI || S.userNavigated) return;
        if (isPrimeConsole()) {
            ensureConsoleEntry();
            if (!$('baiConsoleHost') || !S.consoleOpen) mountConsolePanel(true);
            return;
        }
        var active = document.querySelector('#contentArea > .panel.active');
        if (active && active.id === 'panel-bootai') return;
        if (typeof window.showView === 'function') window.showView('bootai');
        else mountPanel();
    }

    function isPrimeConsole() {
        return !!(document.body.classList.contains('prime-console') || document.querySelector('.pp-console'));
    }

    function mountPanel() {
        if (!S.isAI) { unmountPanel(); return; }
        if (isPrimeConsole()) { ensureConsoleEntry(); mountConsolePanel(S.consoleOpen); return; }
        var host = $('contentArea') || $('panel-home') && $('panel-home').parentNode;
        if (!host) return;
        var panel = $('panel-bootai');
        if (!panel) {
            panel = document.createElement('div');
            panel.className = 'panel';
            panel.id = 'panel-bootai';
            host.appendChild(panel);
        }
        if (!S.panelMounted) {
            panel.innerHTML = '<div class="bai-panel"><div class="bai-wrap" id="baiPanelBody"></div></div>';
            S.panelMounted = true;
        }
        renderPanel();
    }

    /* the AI account only ever sees the Prime Console, and that layout hides every .panel */
    function ensureConsoleEntry() {
        var bar = document.querySelector('.pp-cbar');
        if (!bar) return;
        if ($('ppBootAI')) return;
        var b = document.createElement('button');
        b.id = 'ppBootAI';
        b.type = 'button';
        b.className = 'pp-chipbtn bai-chip';
        b.textContent = '\u25c8 Boot AI';
        b.title = 'Open the Boot AI control panel';
        b.addEventListener('click', function () { mountConsolePanel(!S.consoleOpen); });
        var ref = $('ppRefreshBtn');
        if (ref && ref.parentNode === bar) bar.insertBefore(b, ref);
        else bar.appendChild(b);
    }

    function mountConsolePanel(open) {
        S.consoleOpen = !!open;
        var host = $('baiConsoleHost');
        if (!host) {
            host = document.createElement('div');
            host.id = 'baiConsoleHost';
            host.className = 'bai-consolehost';
            host.innerHTML = '<button class="bai-consoleclose" id="baiConsoleClose" type="button">close \u2715</button>' +
                '<div class="bai-panel"><div class="bai-wrap" id="baiPanelBody"></div></div>';
            document.body.appendChild(host);
            $('baiConsoleClose').addEventListener('click', function () { mountConsolePanel(false); });
        }
        host.classList.toggle('on', !!open);
        /* only one #baiPanelBody may exist at a time */
        var normal = $('panel-bootai');
        if (normal && normal.parentNode) { normal.parentNode.removeChild(normal); S.panelMounted = false; }
        S.panelMounted = true;
        if (open) renderPanel();
        var chip = $('ppBootAI');
        if (chip) chip.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    function unmountPanel() {
        var ch = $('baiConsoleHost');
        if (ch) ch.classList.remove('on');
        S.consoleOpen = false;
        var p = $('panel-bootai');
        if (p && p.parentNode) p.parentNode.removeChild(p);
        S.panelMounted = false;
    }

    /* title patch: showView() knows no "bootai" name, so fix it after the call */
    function patchShowView() {
        if (typeof window.showView !== 'function' || window.showView.__bai) return;
        var orig = window.showView;
        var wrapped = function (view) {
            var out = orig.apply(this, arguments);
            if (String(view) === 'bootai') {
                var t = $('topbarTitle');
                if (t) t.textContent = 'Boot AI';
                mountPanel();
            }
            /* the launcher only exists to reach the panel from somewhere else */
            var dk = $('baiDock');
            if (dk) dk.style.display = (S.isAI && String(view) !== 'bootai') ? 'flex' : 'none';
            return out;
        };
        wrapped.__bai = true;
        window.showView = wrapped;
    }

    /* =================================================================
       4. ADMIN PANEL
       ================================================================= */
    function statusChip(d) {
        var p = phaseOf(d);
        var label = p === 'idle' ? 'Idle' : p === 'hold' ? 'Holding every screen' : 'Boot running';
        if (p === 'boot' && progressOf(d) >= 1) label = 'Boot complete';
        return '<span class="bai-pill" data-s="' + (p === 'idle' ? '' : p) + '"><i></i>' + esc(label) + '</span>';
    }

    function renderPanel() {
        var body = $('baiPanelBody');
        if (!body) return;
        var d = S.doc || {};
        var p = phaseOf(d);
        var prog = progressOf(d);
        var nodes = (d.nodes || []);
        var edges = (d.edges || []);
        var know = d.knowledge || {};
        var knowCount = Object.keys(know).length;

        body.innerHTML =
            '<div class="bai-hero">' +
            '<div class="bai-row" style="justify-content:space-between;align-items:flex-start;gap:14px;">' +
            '<div><div class="bai-kicker">Site control &middot; Aegis Prime</div>' +
            '<h1 class="bai-title">Boot <span>AI</span></h1>' +
            '<p class="bai-sub">Take every Sp1der page at once, then run one synced cold-boot sequence for everyone. Your own page stays usable — the boot only takes the users.</p></div>' +
            '<div style="text-align:right;display:flex;flex-direction:column;gap:8px;align-items:flex-end;"><span id="baiLiveChip">' + statusChip(d) + '</span>' +
            '<span class="bai-mini" id="baiLiveText">' + (p === 'boot' ? Math.round(prog * 100) + '% &middot; ' + fmtClock(Math.max(0, num(d.startAt) + num(d.duration) * 1000 - (d.paused ? num(d.pausedAt) : now()))) + ' left' : 'v' + VERSION) + '</span>' +
            '</div></div></div>' +

            '<div class="bai-tabs">' +
            tabBtn('sequence', 'Sequence') + tabBtn('brain', 'Brain map') + tabBtn('folders', 'Per-user folders') + tabBtn('log', 'State') +
            '</div>' +
            '<div id="baiTabBody"></div>';

        qsa('#baiPanelBody .bai-tab').forEach(function (b) { b.onclick = function () { S.adminTab = b.getAttribute('data-tab'); renderPanel(); }; });

        var tabBody = $('baiTabBody');
        if (!tabBody) return;
        if (S.adminTab === 'brain') tabBody.innerHTML = brainTab(d);
        else if (S.adminTab === 'folders') tabBody.innerHTML = foldersTab(d, know);
        else if (S.adminTab === 'log') tabBody.innerHTML = stateTab(d);
        else tabBody.innerHTML = sequenceTab(d, p, prog);

        wirePanel(d, p, know);
    }
    function qsa(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
    function tabBtn(id, text) {
        return '<button class="bai-tab' + (S.adminTab === id ? ' on' : '') + '" data-tab="' + id + '">' + text + '</button>';
    }

    /* ---------- tab 1: the two scenes ---------- */
    function sequenceTab(d, p, prog) {
        var holding = p === 'hold', booting = p === 'boot';
        return '<div class="bai-grid">' +

            /* scene one */
            '<div class="bai-card">' +
            '<h3><span class="bai-step">1</span>Scene one &middot; take every screen</h3>' +
            '<p class="bai-note">Puts every signed-in user on a single hold screen and locks the site. Nothing else runs while this is on.</p>' +
            '<details class="bai-details"><summary>Why the site has to stop</summary><div class="bai-dbody">' +
            'A cold boot happens <b>in the users\' browsers</b>, not on a server: every open tab has to allocate the map, the graph and the audio context at the same moment. ' +
            'If people keep chatting, every message wakes a listener and the boot loses frames — so the whole site is parked on one screen until it is over. ' +
            'Signed-out visitors are parked too, they just see the same screen. <b>Your own page is never taken.</b>' +
            '</div></details>' +
            '<div class="bai-field"><label>Headline shown on every screen</label>' +
            '<input id="baiHoldHead" maxlength="90" value="' + esc(d.headline || 'Aegis Prime is taking the whole server') + '"></div>' +
            '<div class="bai-field"><label>Reason shown under it</label>' +
            '<input id="baiHoldSub" maxlength="180" value="' + esc(d.subtitle || 'A cold boot needs every core. Hold tight — the site comes back the moment it is done.') + '"></div>' +
            '<div class="bai-row">' +
            '<button class="bai-btn gold" id="baiHoldOn"' + (holding ? ' disabled' : '') + '>' + (holding ? 'Holding every screen' : 'Scene one — take every screen') + '</button>' +
            '<button class="bai-btn danger" id="baiHoldOff"' + (holding || booting ? '' : ' disabled') + '>Release</button>' +
            '</div>' +
            (holding ? '<div class="bai-mini bai-warn" style="margin-top:10px">Holding since ' + (d.holdAt ? new Date(num(d.holdAt)).toLocaleTimeString() : 'now') + ' &middot; every user is parked.</div>' : '') +
            '</div>' +

            /* scene two */
            '<div class="bai-card">' +
            '<h3><span class="bai-step">2</span>Scene two &middot; start the boot</h3>' +
            '<p class="bai-note">You choose exactly how long it runs. Every user sees the brain map fill at that same speed.</p>' +
            '<div class="bai-field"><label>Boot length (seconds)</label>' +
            '<input id="baiDur" type="number" min="20" max="900" step="5" value="' + Math.round(num(d.duration) || 90) + '"></div>' +
            '<div class="bai-row" style="margin:-4px 0 12px;">' +
            [45, 90, 180, 300].map(function (s) { return '<button class="bai-btn" data-dur="' + s + '" style="padding:7px 11px;font-size:.74rem">' + (s < 60 ? s + 's' : (s / 60) + 'm') + '</button>'; }).join('') +
            '</div>' +
            '<div class="bai-row">' +
            '<button class="bai-btn primary" id="baiBootStart">' + (booting ? 'Restart boot' : 'Start boot sequence') + '</button>' +
            (booting ? '<button class="bai-btn" id="baiPause">' + (d.paused ? 'Resume' : 'Pause') + '</button>' +
                '<button class="bai-btn" id="baiPlus">+30s</button>' +
                '<button class="bai-btn danger" id="baiEnd">End now</button>' : '') +
            '</div>' +
            (booting ? '<div class="bai-bar" style="margin-top:14px"><i style="width:' + Math.round(prog * 100) + '%"></i></div>' +
                '<div class="bai-mini" style="margin-top:8px">' + Math.round(prog * 100) + '% &middot; ' + nodes(d) + ' nodes &middot; ' + (d.paused ? 'paused' : 'running') + '</div>' : '') +
            '<div class="bai-row" style="margin-top:12px"><button class="bai-btn" id="baiPreview">Preview on this device</button></div>' +
            '</div>' +

            '</div>' +

            '<div class="bai-card" style="margin-top:16px">' +
            '<h3>What every user sees</h3>' +
            '<div class="bai-grid4">' +
            '<div><div class="bai-mini bai-ok">SCENE ONE</div><p class="bai-note" style="margin:4px 0 0">A single hold screen: the AI\'s core, the reason, and a note that the site is paused for everyone. No way out until you release.</p></div>' +
            '<div><div class="bai-mini bai-ok">SCENE TWO</div><p class="bai-note" style="margin:4px 0 0">The brain map draws itself at your chosen speed, logging what it mounts as it goes.</p></div>' +
            '<div><div class="bai-mini bai-ok">PER-USER FOLDER</div><p class="bai-note" style="margin:4px 0 0">Around the 60% mark the camera pushes into that user\'s own folder and it opens with what Aegis actually knows about them.</p></div>' +
            '<div><div class="bai-mini bai-ok">END</div><p class="bai-note" style="margin:4px 0 0">At 100% the overlay finishes, hides itself, and every page goes back to normal. A reload resumes at the right frame.</p></div>' +
            '</div></div>';
    }
    function nodes(d) { return ((d && d.nodes) || []).length; }

    /* ---------- tab 2: brain map ---------- */
    function brainTab(d) {
        var list = ((d.nodes) || []).slice(-30).reverse();
        return '<div class="bai-grid">' +

            '<div class="bai-card">' +
            '<h3>Add to the brain map</h3>' +
            '<p class="bai-note">Anything you add here appears for every user on their next frame, drawn like the rest of the map. Pick a kind, then link it.</p>' +
            '<div class="bai-grid" style="grid-template-columns:1fr 1fr;gap:10px">' +
            '<div class="bai-field" style="grid-column:1/-1"><label>Label</label><input id="baiNodeLabel" maxlength="46" placeholder="e.g. nightly digest"></div>' +
            '<div class="bai-field"><label>Kind</label><select id="baiNodeKind">' +
            ['knowledge', 'memory', 'user', 'tool', 'event'].map(function (k) { return '<option value="' + k + '">' + k + '</option>'; }).join('') +
            '</select></div>' +
            '<div class="bai-field"><label>Connect to</label><input id="baiNodeLink" maxlength="46" placeholder="label of an existing node"></div>' +
            '</div>' +
            '<button class="bai-btn primary" id="baiNodeAdd">Add node</button>' +
            '</div>' +

            '<div class="bai-card">' +
            '<h3>Run JavaScript</h3>' +
            '<p class="bai-note">Write the map in code. The snippet gets a <b>boot</b> object and can call it as many times as it likes.</p>' +
            '<div class="bai-field"><label>boot API</label><textarea class="mono" id="baiJS" spellcheck="false">' +
            '// boot.add({label, kind, connect, x, y})\n' +
            '// boot.link(a, b)   boot.note(text)   boot.clear()\n\n' +
            'boot.add({ label: "last night\'s digest", kind: "memory", connect: "memory" });\n' +
            'boot.add({ label: "new signup pattern", kind: "knowledge", connect: "users" });\n' +
            'boot.link("users", "memory");' +
            '</textarea></div>' +
            '<div class="bai-row"><button class="bai-btn primary" id="baiJSRun">Run and publish</button>' +
            '<button class="bai-btn" id="baiJSClear">Clear map</button></div>' +
            '<div class="bai-console" id="baiJSOut">Ready.</div>' +
            '</div>' +

            '<div class="bai-card" style="grid-column:1/-1">' +
            '<h3>Map &middot; ' + nodes(d) + ' nodes &middot; ' + ((d.edges || []).length) + ' links</h3>' +
            '<p class="bai-note">Newest first. Removing a node removes its links too.</p>' +
            (list.length ? list.map(function (n) {
                return '<span class="bai-nodechip"><b>' + esc(n.label) + '</b> ' + esc(n.kind || 'knowledge') +
                    '<button data-del="' + esc(n.id) + '" title="Remove">&times;</button></span>';
            }).join('') : '<div class="bai-empty">The map starts from the built-in seed the first time you boot. Add your own above.</div>') +
            '</div>' +

            '</div>';
    }

    /* ---------- tab 3: per-user folders ---------- */
    function foldersTab(d, know) {
        var rows = S.usersCache.filter(function (u) {
            var q = S.search.toLowerCase();
            if (!q) return true;
            return [u.name, u.email, u.uid].some(function (v) { return String(v || '').toLowerCase().indexOf(q) >= 0; });
        }).slice(0, 40);
        var sel = S.selectedUid ? (know[S.selectedUid] || {}) : null;
        return '<div class="bai-card">' +
            '<h3>Per-user folders</h3>' +
            '<p class="bai-note">During the boot the camera pushes into each user\'s own folder. Write what Aegis knows about them here — that text is what they read. Leave it empty and they get the real data pulled from their account instead.</p>' +
            '<div class="bai-field"><label>Find a user</label><input id="baiUserSearch" placeholder="name, email or uid" value="' + esc(S.search) + '"></div>' +
            '<div style="max-height:210px;overflow:auto;margin-bottom:6px">' +
            (rows.length ? rows.map(function (u) {
                return '<div class="bai-userrow' + (u.uid === S.selectedUid ? ' on' : '') + '" data-uid="' + esc(u.uid) + '">' +
                    '<span><b>' + esc(u.name || 'member') + '</b></span>' +
                    '<span class="bai-u2">' + esc(u.email || u.uid) + (know[u.uid] ? ' &middot; note' : '') + '</span></div>';
            }).join('') : '<div class="bai-empty">' + (S.usersLoaded ? 'Nobody matches.' : 'Loading users… if the list stays empty, paste a uid below.') + '</div>') +
            '</div>' +
            '<div class="bai-field"><label>Or paste a uid</label><input id="baiUserUid" placeholder="firebase uid" value="' + esc(S.selectedUid) + '"></div>' +
            (S.selectedUid ? (
                '<div class="bai-field"><label>What Aegis knows about ' + esc(S.selectedUid.slice(0, 10)) + '…</label>' +
                '<textarea id="baiKnow" style="min-height:130px" maxlength="1200" placeholder="Real things only: what they build, how they talk, what they keep coming back to…">' + esc(sel && sel.text || '') + '</textarea></div>' +
                '<div class="bai-row"><button class="bai-btn primary" id="baiKnowSave">Save folder</button>' +
                '<button class="bai-btn danger" id="baiKnowDel">Clear</button>' +
                '<span class="bai-mini">' + knowCount(know) + ' folders written</span></div>'
            ) : '') +
            '</div>';
    }
    function knowCount(know) { return Object.keys(know).length; }

    /* ---------- tab 4: state ---------- */
    function stateTab(d) {
        return '<div class="bai-card">' +
            '<h3>Live state</h3>' +
            '<p class="bai-note">The raw document every page in the site is listening to: <code>system/bootAI</code>.</p>' +
            '<div class="bai-console" style="max-height:300px">' + esc(JSON.stringify({
                active: !!d.active, phase: d.phase || 'idle', runId: d.runId || '',
                duration: num(d.duration), startAt: num(d.startAt) ? new Date(num(d.startAt)).toISOString() : '',
                paused: !!d.paused, nodes: nodes(d), edges: (d.edges || []).length,
                folders: knowCount(d.knowledge || {}), startedBy: d.startedBy || '', updated: d.updatedAt ? new Date(num(d.updatedAt)).toISOString() : ''
            }, null, 2)) + '</div>' +
            '<div class="bai-row" style="margin-top:14px">' +
            '<button class="bai-btn" id="baiRefresh">Refresh</button>' +
            '<button class="bai-btn danger" id="baiReset">Reset everything</button></div>' +
            '<p class="bai-note" style="margin-top:14px">Reset clears the run, the hold and the timer. The map and folders stay for the next boot.</p>' +
            '</div>';
    }

    /* ---------- wiring ---------- */
    function wirePanel(d, p, know) {
        function on(id, fn) { var el = $(id); if (el) el.onclick = fn; }

        on('baiHoldOn', function () { sceneOne(d); });
        on('baiHoldOff', function () { release(); });
        on('baiBootStart', function () { sceneTwo(); });
        on('baiPause', function () { togglePause(d); });
        on('baiPlus', function () { extend(30, d); });
        on('baiEnd', function () { finish(); });
        on('baiPreview', function () { preview(); });
        on('baiRefresh', function () { renderPanel(); });
        on('baiReset', function () { resetAll(); });

        qsa('#baiPanelBody [data-dur]').forEach(function (b) {
            b.onclick = function () { var i = $('baiDur'); if (i) i.value = b.getAttribute('data-dur'); };
        });

        on('baiNodeAdd', function () { addNodeFromForm(); });
        on('baiJSRun', function () { runBrainJS(); });
        on('baiJSClear', function () { clearMap(); });
        qsa('#baiPanelBody [data-del]').forEach(function (b) {
            b.onclick = function () { removeNode(b.getAttribute('data-del')); };
        });

        var search = $('baiUserSearch');
        if (search) search.oninput = function () { S.search = search.value; renderPanel(); var s = $('baiUserSearch'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } };
        qsa('#baiPanelBody .bai-userrow').forEach(function (r) {
            r.onclick = function () { S.selectedUid = r.getAttribute('data-uid'); renderPanel(); };
        });
        var uidIn = $('baiUserUid');
        if (uidIn) uidIn.onchange = function () { S.selectedUid = uidIn.value.trim(); renderPanel(); };
        on('baiKnowSave', function () { saveKnow(); });
        on('baiKnowDel', function () { saveKnow(true); });
    }

    /* =================================================================
       5. ADMIN ACTIONS
       ================================================================= */
    async function sceneOne(d) {
        var head = ($('baiHoldHead') && $('baiHoldHead').value.trim()) || 'Aegis Prime is taking the whole server';
        var sub = ($('baiHoldSub') && $('baiHoldSub').value.trim()) || 'A cold boot needs every core. Hold tight — the site comes back the moment it is done.';
        var ok = await patch({
            active: true, phase: 'hold', holdAt: now(), headline: head, subtitle: sub,
            runId: 'b' + now(), startedBy: (S.me && (S.me.email || S.me.uid)) || 'aegis',
            paused: false, pausedAt: 0, startAt: 0, duration: num(d.duration) || 90,
            updatedAt: now()
        });
        if (ok) { toast('Scene one — every screen is held.'); renderPanel(); }
        else { toast('Scene one did not start — ' + (S.lastError || 'the shared document rejected the write')); renderPanel(); }
    }

    async function sceneTwo() {
        var dur = clamp(Math.round(num(($('baiDur') || {}).value) || 90), 20, 900);
        var ok = await startBoot(dur);
        if (ok) { toast('Scene two — boot started for ' + dur + 's.'); renderPanel(); }
        else { toast('Scene two did not start — ' + (S.lastError || 'the shared document rejected the write')); renderPanel(); }
    }

    async function release() {
        var ok = await patch({ active: false, phase: 'idle', holdAt: 0, startAt: 0, paused: false, updatedAt: now() });
        if (ok) { toast('Released — every screen is back.'); renderPanel(); }
    }
    async function finish() {
        var ok = await patch({
            startAt: now() - (num((S.doc || {}).duration) * 1000) - 100,
            paused: false, pausedAt: 0, updatedAt: now()
        });
        if (ok) { toast('Ending the boot now.'); setTimeout(function () { patch({ active: false, phase: 'idle', updatedAt: now() }); renderPanel(); }, 2500); }
    }
    async function togglePause(d) {
        if (d.paused) {
            var remain = Math.max(1000, num(d.startAt) + num(d.duration) * 1000 - num(d.pausedAt));
            await patch({ paused: false, pausedAt: 0, startAt: now(), duration: Math.max(20, Math.round(remain / 1000)), updatedAt: now() });
        } else {
            await patch({ paused: true, pausedAt: now(), updatedAt: now() });
        }
        renderPanel();
    }
    async function extend(sec, d) {
        var next = clamp(num(d.duration) + sec, 20, 900);
        await patch({ duration: next, updatedAt: now() });
        toast('Boot is now ' + next + 's total.');
        renderPanel();
    }
    async function resetAll() {
        if (!confirm('Clear the run, the hold and the timer for everyone?')) return;
        await patch({ active: false, phase: 'idle', startAt: 0, holdAt: 0, paused: false, pausedAt: 0, duration: 0, runId: '', updatedAt: now() });
        toast('Reset.');
        renderPanel();
    }

    /* ---------- brain map writes ---------- */
    async function addNodeFromForm() {
        var label = ($('baiNodeLabel') || {}).value || '';
        var kind = ($('baiNodeKind') || {}).value || 'knowledge';
        var link = ($('baiNodeLink') || {}).value || '';
        label = label.trim();
        if (!label) { toast('Give the node a label.'); return; }
        var d = S.doc || {};
        var list = (d.nodes || []).slice();
        var edges = (d.edges || []).slice();
        if (list.length >= MAX_NODES) { toast('Map is full (' + MAX_NODES + ' nodes).'); return; }
        var node = mkNode(label, kind, list);
        list.push(node);
        if (link.trim()) {
            var target = findNode(list, link.trim());
            if (target) edges.push([target.id, node.id]);
        }
        await patch({ nodes: list, edges: edges, updatedAt: now() });
        if ($('baiNodeLabel')) $('baiNodeLabel').value = '';
        if ($('baiNodeLink')) $('baiNodeLink').value = '';
        toast('Added "' + label + '".');
        renderPanel();
    }

    function mkNode(label, kind, list) {
        var i = list.length;
        var gold = 2.399963;
        var angle = i * gold;
        var radius = 0.1 + 0.34 * Math.sqrt((i + 1) / Math.max(6, list.length + 12));
        return {
            id: 'n' + now().toString(36) + Math.random().toString(36).slice(2, 6),
            label: label, kind: kind || 'knowledge',
            x: clamp(0.5 + Math.cos(angle) * radius, 0.06, 0.94),
            y: clamp(0.48 + Math.sin(angle) * radius, 0.06, 0.9)
        };
    }
    function findNode(list, term) {
        var t = String(term).toLowerCase().trim();
        for (var i = 0; i < list.length; i++) {
            if (String(list[i].id) === term) return list[i];
            if (String(list[i].label).toLowerCase() === t) return list[i];
        }
        for (var j = 0; j < list.length; j++) {
            if (String(list[j].label).toLowerCase().indexOf(t) >= 0) return list[j];
        }
        return null;
    }
    async function removeNode(id) {
        var d = S.doc || {};
        var list = (d.nodes || []).filter(function (n) { return n.id !== id; });
        var edges = (d.edges || []).filter(function (e) { return e[0] !== id && e[1] !== id; });
        await patch({ nodes: list, edges: edges, updatedAt: now() });
        renderPanel();
    }
    async function clearMap() {
        if (!confirm('Clear every node and link from the map? Folders are kept.')) return;
        await patch({ nodes: [], edges: [], updatedAt: now() });
        renderPanel();
    }

    function runBrainJS() {
        var out = $('baiJSOut');
        var code = ($('baiJS') || {}).value || '';
        var d = S.doc || {};
        var list = (d.nodes || []).slice();
        var edges = (d.edges || []).slice();
        var notes = [];
        var added = 0, linked = 0;
        if (!list.length) { list = seedNodes(); edges = seedEdges(); notes.push('seeded default map'); }

        var api = {
            add: function (spec) {
                spec = spec || {};
                if (list.length >= MAX_NODES) throw new Error('map full (' + MAX_NODES + ')');
                var label = String(spec.label || spec.name || '').trim();
                if (!label) throw new Error('boot.add needs a label');
                var node = mkNode(label, spec.kind || spec.type || 'knowledge', list);
                if (typeof spec.x === 'number') node.x = clamp(spec.x, 0.04, 0.96);
                if (typeof spec.y === 'number') node.y = clamp(spec.y, 0.04, 0.92);
                list.push(node); added++;
                var cons = spec.connect === undefined ? (spec.connectsTo || spec.link) : spec.connect;
                [].concat(cons || []).forEach(function (c) {
                    var t = findNode(list, c);
                    if (t && t.id !== node.id) { edges.push([t.id, node.id]); linked++; }
                });
                return node.id;
            },
            link: function (a, b) {
                var x = findNode(list, a), y = findNode(list, b);
                if (!x || !y) throw new Error('boot.link: one of "' + a + '" / "' + b + '" is not in the map');
                edges.push([x.id, y.id]); linked++;
            },
            note: function (t) { notes.push(String(t || '').slice(0, 120)); },
            clear: function () { list = []; edges = []; notes.push('map cleared'); }
        };

        try {
            (new Function('boot', '"use strict";\n' + code))(api);
        } catch (e) {
            if (out) { out.textContent = 'Error: ' + (e && e.message ? e.message : e); out.style.color = '#ff8ab0'; }
            return;
        }
        patch({ nodes: list, edges: edges, updatedAt: now() }).then(function (ok) {
            if (!ok) return;
            if (out) {
                out.style.color = '#8ff0d2';
                out.textContent = 'Published · +' + added + ' nodes, +' + linked + ' links · map now ' + list.length + ' nodes' +
                    (notes.length ? '\n' + notes.join('\n') : '');
            }
            S.doc = Object.assign({}, S.doc, { nodes: list, edges: edges });
            renderPanel();
        });
    }

    /* ---------- per-user knowledge ---------- */
    async function saveKnow(remove) {
        var uid = S.selectedUid;
        if (!uid) return;
        var d = S.doc || {};
        var know = Object.assign({}, d.knowledge || {});
        if (remove) delete know[uid];
        else {
            var txt = (($('baiKnow') || {}).value || '').trim();
            if (!txt) delete know[uid];
            else {
                var u = S.usersCache.filter(function (x) { return x.uid === uid; })[0] || {};
                know[uid] = { text: txt.slice(0, 1200), name: u.name || '', at: now() };
            }
        }
        var ok = await patch({ knowledge: know, updatedAt: now() });
        if (ok) { toast(remove ? 'Folder cleared.' : 'Folder saved.'); S.doc = Object.assign({}, S.doc, { knowledge: know }); renderPanel(); }
    }

    /* ---------- preview ---------- */
    async function preview() {
        var d = S.doc || {};
        var fake = Object.assign({}, d, {
            active: true, phase: 'boot', duration: 24, startAt: now(),
            paused: false, pausedAt: 0, runId: 'preview' + now(),
            nodes: (d.nodes && d.nodes.length) ? d.nodes : seedNodes(),
            edges: (d.edges && d.edges.length) ? d.edges : seedEdges(),
            headline: ($('baiHoldHead') && $('baiHoldHead').value) || d.headline,
            subtitle: ($('baiHoldSub') && $('baiHoldSub').value) || d.subtitle
        });
        S.preview = fake;
        S.previewUntil = now() + (24 * 1000) + 4000;
        showOverlay(fake);
    }

    /* =================================================================
       6. SEED MAP  (only what this site actually stores)
       ================================================================= */
    var SEED = [
        ['users', 'knowledge'], ['messages', 'memory'], ['channels', 'memory'],
        ['presence', 'event'], ['credits', 'tool'], ['tiers', 'tool'],
        ['arcade', 'tool'], ['clips', 'knowledge'], ['events', 'event'],
        ['staff', 'knowledge'], ['devices', 'knowledge'], ['notifications', 'tool'],
        ['security', 'knowledge'], ['updates', 'event'], ['voice', 'knowledge'],
        ['search', 'tool'], ['roles', 'knowledge'], ['runtime', 'tool']
    ];
    function seedNodes() {
        /* three elliptical rings around the core: wide enough that labels never collide */
        var rings = [
            { n: 6, rx: 0.150, ry: 0.112, off: -Math.PI / 2 },
            { n: 6, rx: 0.288, ry: 0.200, off: -Math.PI / 2 + 0.34 },
            { n: 6, rx: 0.386, ry: 0.268, off: -Math.PI / 2 + 0.14 }
        ];
        var out = [], k = 0;
        rings.forEach(function (r) {
            for (var i = 0; i < r.n && k < SEED.length; i++, k++) {
                var a = r.off + (i / r.n) * Math.PI * 2;
                out.push({
                    id: 'seed' + k, label: SEED[k][0], kind: SEED[k][1],
                    x: clamp(0.5 + Math.cos(a) * r.rx, 0.05, 0.95),
                    y: clamp(0.47 + Math.sin(a) * r.ry, 0.06, 0.9)
                });
            }
        });
        return out;
    }
    function seedEdges() {
        var N = seedNodes();
        var id = function (l) { for (var i = 0; i < N.length; i++) if (N[i].label === l) return N[i].id; return null; };
        var pairs = [
            ['users', 'messages'], ['messages', 'channels'], ['users', 'presence'],
            ['users', 'security'], ['users', 'roles'], ['credits', 'tiers'],
            ['credits', 'users'], ['arcade', 'clips'], ['arcade', 'users'],
            ['events', 'notifications'], ['staff', 'roles'], ['devices', 'presence'],
            ['updates', 'runtime'], ['voice', 'runtime'], ['search', 'runtime'],
            ['clips', 'events'], ['tiers', 'arcade'], ['notifications', 'users']
        ];
        return pairs.map(function (p) { return [id(p[0]), id(p[1])]; }).filter(function (e) { return e[0] && e[1]; });
    }

    /* =================================================================
       7. USER-SIDE OVERLAY
       ================================================================= */
    var LOG_STEPS = [
        [0.02, 'cold boot · allocating neural substrate'],
        [0.10, 'mounting knowledge graphs'],
        [0.22, 'indexing conversation memory'],
        [0.34, 'restoring user folders'],
        [0.46, 'linking tools · credits · presence'],
        [0.58, 'resolving you/'],
        [0.70, 'reading your folder'],
        [0.84, 'sealing state'],
        [0.94, 'boot complete']
    ];
    var FOLDER = { x: 0.855, y: 0.845 };

    function ensureOverlay() {
        if (S.overlay) return S.overlay;
        var root = document.createElement('div');
        root.id = 'baiRoot';
        root.innerHTML = [
            '<canvas id="baiCanvas"></canvas>',
            '<div class="bai-veil"></div>',
            '<div class="bai-hud">',
            '  <div class="bai-top">',
            '    <div class="bai-brand"><span class="bai-dot"></span><span>ATLAS//BOOT<small>aegis prime · initialization</small></span></div>',
            '    <div class="bai-meta" id="baiMeta">nodes <b>0</b><br>progress <b>0%</b></div>',
            '  </div>',
            '  <div class="bai-center" id="baiHold">',
            '    <div class="bai-eyebrow" id="baiHoldKicker">site paused · resource request</div>',
            '    <h1 class="bai-h1" id="baiHoldHead">Aegis Prime is taking the whole server</h1>',
            '    <p class="bai-lede" id="baiHoldSub">A cold boot needs every core. Hold tight — the site comes back the moment it is done.</p>',
            '    <div class="bai-holdstage">',
            '      <div class="bai-ring"></div><div class="bai-ring r2"></div><div class="bai-ring r3"></div>',
            '      <div class="bai-core"></div>',
            '    </div>',
            '    <div class="bai-holdline"><span>all users parked</span><span class="warn">write access paused</span><span id="baiHoldClock">standby · 0:00</span></div>',
            '    <div class="bai-holdnote">this screen is synced across every sp1der page · it clears itself</div>',
            '  </div>',
            '  <div class="bai-bottom">',
            '    <div class="bai-barrow"><span id="baiBarLeft">initializing</span><span id="baiBarRight"></span></div>',
            '    <div class="bai-bar"><i id="baiBar"></i></div>',
            '  </div>',
            '</div>',
            '<div class="bai-log" id="baiLog"></div>',
            '<div class="bai-folder" id="baiFolder">',
            '  <div class="bai-fh"><span>folder opened</span><span class="bai-ftab" id="baiFTab">you/</span></div>',
            '  <p class="bai-fpath" id="baiFPath">/users/you</p>',
            '  <p class="bai-fsub" id="baiFSub">what aegis prime holds about you</p>',
            '  <ul class="bai-facts" id="baiFFacts"></ul>',
            '  <div class="bai-notes" id="baiFNotes" style="display:none"><h5>in the ai\'s own words</h5><p id="baiFNoteText"></p></div>',
            '</div>',
            '<div class="bai-done" id="baiDone"><div><span id="baiDoneKicker">initialization complete</span><b id="baiDoneText">Aegis Prime is online.</b></div></div>'
        ].join('');
        document.body.appendChild(root);

        var logBox = root.querySelector('#baiLog');
        LOG_STEPS.forEach(function (s, i) {
            var line = document.createElement('div');
            line.setAttribute('data-i', i);
            line.textContent = '> ' + s[1];
            logBox.appendChild(line);
        });

        var cv = root.querySelector('#baiCanvas');
        S.overlay = {
            root: root, cv: cv, ctx: cv.getContext('2d'),
            hold: root.querySelector('#baiHold'),
            meta: root.querySelector('#baiMeta'),
            bar: root.querySelector('#baiBar'),
            barLeft: root.querySelector('#baiBarLeft'),
            barRight: root.querySelector('#baiBarRight'),
            log: logBox,
            folder: root.querySelector('#baiFolder'),
            fFacts: root.querySelector('#baiFFacts'),
            fNotes: root.querySelector('#baiFNotes'),
            fNoteText: root.querySelector('#baiFNoteText'),
            fPath: root.querySelector('#baiFPath'),
            fSub: root.querySelector('#baiFSub'),
            fTab: root.querySelector('#baiFTab'),
            done: root.querySelector('#baiDone'),
            doneText: root.querySelector('#baiDoneText'),
            holdClock: root.querySelector('#baiHoldClock'),
            doc: null, mode: '', raf: 0, prog: 0, shownP: -1,
            cam: { x: 0.5, y: 0.5, z: 1 },
            nodes: [], edges: [], facts: null, lastLog: -1, openedFor: ''
        };
        window.addEventListener('resize', sizeCanvas);
        sizeCanvas();
        return S.overlay;
    }

    function sizeCanvas() {
        var o = S.overlay; if (!o) return;
        var dpr = Math.min(window.devicePixelRatio || 1, 2);
        var w = o.root.clientWidth || window.innerWidth;
        var h = o.root.clientHeight || window.innerHeight;
        o.cv.width = Math.round(w * dpr);
        o.cv.height = Math.round(h * dpr);
        o.w = w; o.h = h; o.dpr = dpr;
    }

    function showOverlay(doc) {
        var o = ensureOverlay();
        o.doc = doc;
        o.root.classList.add('on');
        try { document.documentElement.style.overflow = 'hidden'; document.body.style.overflow = 'hidden'; document.body.classList.add('bai-lock'); } catch (e) { }
        sizeCanvas();
        var mode = phaseOf(doc) === 'boot' ? 'boot' : 'hold';
        if (o.mode !== mode) {
            o.mode = mode;
            o.root.setAttribute('data-mode', mode);
            o.hold.style.display = mode === 'hold' ? '' : 'none';
            o.log.style.display = mode === 'boot' ? '' : 'none';
            o.folder.classList.remove('on');
            o.fTab.textContent = 'you/';
            o.fPath.textContent = '/users/you';
            o.fSub.textContent = 'what aegis prime holds about you';
            o.fFacts.innerHTML = '';
            o.fNotes.style.display = 'none';
            o.done.classList.remove('on');
            o.openedFor = '';
        }
        if (mode === 'hold') {
            var hh = o.root.querySelector('#baiHoldHead');
            var hsub = o.root.querySelector('#baiHoldSub');
            if (hh) hh.textContent = doc.headline || 'Aegis Prime is taking the whole server';
            if (hsub) hsub.textContent = doc.subtitle || 'A cold boot needs every core. Hold tight — the site comes back the moment it is done.';
        } else {
            buildMap(doc);
            loadFacts(doc);
        }
        startEngine();
    }

    function hideOverlay(silent) {
        var o = S.overlay; if (!o) return;
        o.root.classList.remove('on');
        o.doc = null; o.mode = '';
        try { document.documentElement.style.overflow = ''; document.body.style.overflow = ''; document.body.classList.remove('bai-lock'); } catch (e) { }
        if (o.raf) { cancelAnimationFrame(o.raf); o.raf = 0; }
        o.folder.classList.remove('on');
        o.done.classList.remove('on');
        if (!silent) { /* nothing else to restore: the site was never unmounted */ }
    }

    /* ---------- map model ---------- */
    function buildMap(doc) {
        var o = S.overlay; if (!o) return;
        var raw = (doc.nodes && doc.nodes.length) ? doc.nodes : seedNodes();
        var edgesRaw = (doc.edges && doc.edges.length) ? doc.edges : seedEdges();
        var n = raw.length;
        var list = raw.slice(0, MAX_NODES).map(function (v, i) {
            var x = typeof v.x === 'number' ? v.x : 0.5 + Math.cos(i * 2.4) * 0.3;
            var y = typeof v.y === 'number' ? v.y : 0.48 + Math.sin(i * 2.4) * 0.28;
            return {
                id: String(v.id || ('n' + i)),
                label: String(v.label || 'node'),
                kind: String(v.kind || 'knowledge'),
                x: clamp(x, 0.04, 0.96), y: clamp(y, 0.04, 0.92),
                reveal: 0.03 + 0.52 * (n <= 1 ? 0 : i / (n - 1)),
                grow: 0
            };
        });
        var byId = {};
        list.forEach(function (v) { byId[v.id] = v; });
        var edges = [];
        edgesRaw.forEach(function (e) {
            if (!e || e.length < 2) return;
            var a = byId[e[0]], b = byId[e[1]];
            if (a && b) edges.push([a, b]);
        });
        /* hub: everything the map knows hangs off one core */
        var hub = { id: '__hub', label: 'AEGIS PRIME', kind: 'core', x: 0.5, y: 0.48, reveal: 0, grow: 1 };
        list.slice(0, 8).forEach(function (v) { edges.push([hub, v]); });
        o.nodes = list; o.edges = edges; o.hub = hub;
        o.prog = 0; o.shownP = -1; o.lastLog = -1;
        var lines = o.log.children;
        for (var i = 0; i < lines.length; i++) lines[i].classList.remove('on');
    }

    /* ---------- real per-user facts ---------- */
    async function loadFacts(doc) {
        var o = S.overlay; if (!o) return;
        var uid = (S.me && S.me.uid) || '';
        var know = (doc.knowledge || {})[uid] || null;
        var facts = [];
        var u = S.me || {};
        function add(k, v) { if (v) facts.push([k, String(v)]); }

        add('account', u.email || 'not signed in');
        if (u.displayName) add('display name', u.displayName);
        if (u.metadata && u.metadata.creationTime) {
            var c = new Date(u.metadata.creationTime);
            if (!isNaN(c.getTime())) add('signed up', c.toLocaleDateString());
        }

        var db = fdb();
        if (db && uid) {
            try {
                var snap = await db.collection('users').doc(uid).get();
                if (snap.exists) {
                    var p = snap.data() || {};
                    add('profile name', p.displayName || p.username || '');
                    add('role', p.role || p.title || '');
                    add('tier', p.tier || p.plan || '');
                    if (p.credits !== undefined) add('credits', num(p.credits).toLocaleString());
                    if (p.createdAt) {
                        var t = p.createdAt.toMillis ? p.createdAt.toMillis() : num(p.createdAt);
                        if (t) add('account age', Math.max(1, Math.round((now() - t) / 86400000)) + ' days');
                    }
                    if (p.lastActive) {
                        var la = p.lastActive.toMillis ? p.lastActive.toMillis() : num(p.lastActive);
                        if (la) add('last seen', new Date(la).toLocaleString());
                    }
                    if (p.arcadeTime || p.playTime) add('arcade time', Math.round(num(p.arcadeTime || p.playTime) / 60000) + ' min');
                }
            } catch (e) { /* rules may hide the profile — the sign-in record above still stands */ }
        }
        if (!facts.length) facts.push(['record', 'nothing yet beyond your sign-in']);

        o.facts = facts;
        o.know = know;
        o.fFacts.innerHTML = facts.map(function (f) {
            return '<li><span class="k">' + esc(f[0]) + '</span><span class="v">' + esc(f[1]) + '</span></li>';
        }).join('');
        var nm = (know && know.name) || (u.displayName || '') || (u.email ? String(u.email).split('@')[0] : 'guest');
        o.fTab.textContent = 'you/';
        o.fPath.textContent = '/users/' + String(nm).replace(/\s+/g, '-').toLowerCase();
        o.fSub.textContent = uid ? 'what aegis prime holds about you' : 'guest folder — nothing personal is stored';
        if (know && know.text) {
            o.fNotes.style.display = '';
            o.fNoteText.textContent = know.text;
        } else {
            o.fNotes.style.display = 'none';
        }
    }

    /* ---------- engine ---------- */
    function startEngine() {
        var o = S.overlay; if (!o || o.raf) return;
        var reduced = false;
        try { reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { }
        var loop = function (ts) {
            o.raf = requestAnimationFrame(loop);
            paint(ts || now(), reduced);
        };
        o.raf = requestAnimationFrame(loop);
    }

    function paint(ts, reduced) {
        var o = S.overlay; if (!o || !o.root.classList.contains('on')) return;
        var doc = o.doc; if (!doc) return;
        var p = progressOf(doc);

        if (o.mode === 'hold') {
            var holdAge = now() - num(doc.holdAt || now());
            if (o.holdClock) o.holdClock.textContent = 'standby · ' + fmtClock(holdAge);
            drawHoldField(o, ts, reduced);
            return;
        }

        o.prog = p;
        /* HUD */
        var revealed = 0;
        for (var i = 0; i < o.nodes.length; i++) if (o.nodes[i].reveal <= p) revealed++;
        var pct = Math.round(p * 100);
        if (o.shownP !== pct) {
            o.shownP = pct;
            if (o.meta) o.meta.innerHTML = 'nodes <b>' + revealed + '/' + o.nodes.length + '</b><br>progress <b>' + pct + '%</b>';
            if (o.bar) o.bar.style.width = pct + '%';
            if (o.barRight) o.barRight.textContent = doc.paused ? 'paused' : pct + '%';
            if (o.barLeft) o.barLeft.textContent = p >= 1 ? 'online' : doc.paused ? 'holding' : 'initializing';
        }
        /* log */
        var step = -1;
        for (var j = 0; j < LOG_STEPS.length; j++) if (p >= LOG_STEPS[j][0]) step = j;
        if (step !== o.lastLog) {
            o.lastLog = step;
            var kids = o.log.children;
            for (var k = 0; k < kids.length; k++) kids[k].classList.toggle('on', k <= step && k > step - 4);
        }

        drawMap(o, p, ts, reduced);

        var open = p >= 0.62 && p <= 0.86;
        if (open !== o.folder.classList.contains('on')) {
            o.folder.classList.toggle('on', open);
            o.root.setAttribute('data-folder', open ? '1' : '0');
        }

        if (p >= 1) {
            if (!o.done.classList.contains('on')) {
                o.done.classList.add('on');
                o.folder.classList.remove('on');
                var dd = o.doneText;
                if (dd) dd.textContent = 'Aegis Prime is online.';
                setTimeout(function () {
                    if (o.doc && progressOf(o.doc) >= 1) hideOverlay();
                }, 2600);
            }
        }
    }

    function drawHoldField(o, ts, reduced) {
        var ctx = o.ctx; if (!ctx) return;
        var w = o.w, h = o.h;
        ctx.setTransform(o.dpr, 0, 0, o.dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        var g = ctx.createRadialGradient(w / 2, h * 0.42, 0, w / 2, h * 0.42, Math.max(w, h) * 0.75);
        g.addColorStop(0, '#08201b'); g.addColorStop(0.55, '#050f12'); g.addColorStop(1, '#02070a');
        ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
        /* drifting particles */
        var n = reduced ? 20 : 46, t = ts * 0.00004;
        ctx.fillStyle = 'rgba(53,240,176,.5)';
        for (var i = 0; i < n; i++) {
            var a = i * 2.399 + t * (1 + (i % 5) * 0.2);
            var r = 40 + (i * 37 % Math.max(60, Math.min(w, h) * 0.42));
            var x = w / 2 + Math.cos(a) * r;
            var y = h * 0.42 + Math.sin(a) * r * 0.62;
            var s = 0.6 + (i % 3) * 0.5;
            ctx.globalAlpha = 0.18 + 0.35 * ((Math.sin(a * 2 + ts * 0.001) + 1) / 2);
            ctx.beginPath(); ctx.arc(x, y, s, 0, 6.2832); ctx.fill();
        }
        ctx.globalAlpha = 1;
    }

    function project(o, nx, ny, z, cx, cy) {
        var base = Math.min(o.w / 1180, o.h / 800) * 1.05;
        var s = base * z;
        return { x: o.w / 2 + (nx - cx) * 1000 * s, y: o.h / 2 + (ny - cy) * 1000 * s, s: s };
    }

    function drawMap(o, p, ts, reduced) {
        var ctx = o.ctx; if (!ctx) return;
        var w = o.w, h = o.h;

        /* camera target */
        var zoom = 1, cx = 0.5, cy = 0.48;
        if (p > 0.54) {
            var zT = p < 0.64 ? ease((p - 0.54) / 0.10) : p < 0.86 ? 1 : 1 - ease((p - 0.86) / 0.09);
            zoom = 1 + 2.2 * clamp(zT, 0, 1);
            cx = 0.5 + (FOLDER.x - 0.5) * clamp(zT, 0, 1);
            cy = 0.48 + (FOLDER.y - 0.48) * clamp(zT, 0, 1);
        }
        if (!reduced) {
            zoom += Math.sin(ts * 0.0006) * 0.012;
            cx += Math.sin(ts * 0.00021) * 0.006;
            cy += Math.cos(ts * 0.00017) * 0.005;
        }
        o.cam.x += (cx - o.cam.x) * 0.07;
        o.cam.y += (cy - o.cam.y) * 0.07;
        o.cam.z += (zoom - o.cam.z) * 0.07;

        ctx.setTransform(o.dpr, 0, 0, o.dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        var bg = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.8);
        bg.addColorStop(0, '#071c19'); bg.addColorStop(0.6, '#04100f'); bg.addColorStop(1, '#020809');
        ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h);

        /* lattice backdrop */
        var z = o.cam.z, cxx = o.cam.x, cyy = o.cam.y;
        var bscale = Math.min(w / 1180, h / 800) * 1.05;
        var sp = 64 * bscale * z;
        var ox = (-cxx * 1000 * bscale * z + w / 2) % sp;
        var oy = (-cyy * 1000 * bscale * z + h / 2) % sp;
        ctx.strokeStyle = 'rgba(53,240,176,.055)'; ctx.lineWidth = 1;
        ctx.beginPath();
        for (var gx = ox; gx < w; gx += sp) { ctx.moveTo(gx, 0); ctx.lineTo(gx, h); }
        for (var gy = oy; gy < h; gy += sp) { ctx.moveTo(0, gy); ctx.lineTo(w, gy); }
        ctx.stroke();

        var i, e;
        /* hub */
        var hub = o.hub || { x: 0.5, y: 0.48, kind: 'core' };
        var hubP = project(o, hub.x, hub.y, z, cxx, cyy);
        var hubR = Math.max(14, Math.min(34, 16 * (0.7 + z * 0.3)));
        var halo = ctx.createRadialGradient(hubP.x, hubP.y, 0, hubP.x, hubP.y, hubR * 5);
        halo.addColorStop(0, 'rgba(53,240,176,.30)'); halo.addColorStop(0.5, 'rgba(53,240,176,.08)'); halo.addColorStop(1, 'rgba(53,240,176,0)');
        ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(hubP.x, hubP.y, hubR * 5, 0, 6.2832); ctx.fill();

        /* edges */
        for (i = 0; i < o.edges.length; i++) {
            e = o.edges[i];
            var a = e[0], b = e[1];
            var show = (a.kind === 'core' ? b.reveal : Math.max(a.reveal, b.reveal));
            if (p < show) continue;
            var A = project(o, a.x, a.y, z, cxx, cyy);
            var B = project(o, b.x, b.y, z, cxx, cyy);
            var alpha = clamp((p - show) / 0.06, 0, 1) * 0.5;
            var mx = (A.x + B.x) / 2 + (B.y - A.y) * 0.12;
            var my = (A.y + B.y) / 2 - (B.x - A.x) * 0.12;
            var lg = ctx.createLinearGradient(A.x, A.y, B.x, B.y);
            lg.addColorStop(0, 'rgba(53,240,176,' + (alpha * 0.9) + ')');
            lg.addColorStop(1, b.kind === 'user' ? 'rgba(255,200,97,' + alpha + ')' : 'rgba(53,240,176,' + (alpha * 0.35) + ')');
            ctx.strokeStyle = lg; ctx.lineWidth = 1.1;
            ctx.beginPath(); ctx.moveTo(A.x, A.y); ctx.quadraticCurveTo(mx, my, B.x, B.y); ctx.stroke();

            if (!reduced && alpha > 0.15) {
                var u = ((ts * 0.00016) + i * 0.37) % 1;
                var q = 1 - u;
                var px = q * q * A.x + 2 * q * u * mx + u * u * B.x;
                var py = q * q * A.y + 2 * q * u * my + u * u * B.y;
                ctx.fillStyle = 'rgba(185,255,233,' + (0.55 * alpha + 0.2) + ')';
                ctx.beginPath(); ctx.arc(px, py, 1.6, 0, 6.2832); ctx.fill();
            }
        }

        /* nodes */
        for (i = 0; i < o.nodes.length; i++) {
            var nd = o.nodes[i];
            var grow = ease(clamp((p - nd.reveal) / 0.05, 0, 1));
            if (grow <= 0.001) continue;
            var P = project(o, nd.x, nd.y, z, cxx, cyy);
            if (P.x < -80 || P.x > w + 80 || P.y < -80 || P.y > h + 80) continue;
            var base = nd.kind === 'user' ? 9 : nd.kind === 'memory' ? 6.4 : nd.kind === 'tool' ? 5.6 : 7;
            var r = base * (0.55 + z * 0.45) * grow;
            var col = nd.kind === 'user' ? '255,200,97' : nd.kind === 'event' ? '120,220,255' : nd.kind === 'tool' ? '190,160,255' : '53,240,176';

            ctx.globalAlpha = 0.20 * grow;
            ctx.fillStyle = 'rgba(' + col + ',1)';
            ctx.beginPath(); ctx.arc(P.x, P.y, r * 3.4, 0, 6.2832); ctx.fill();
            ctx.globalAlpha = 1;
            ctx.fillStyle = 'rgba(' + col + ',0.92)';
            ctx.beginPath(); ctx.arc(P.x, P.y, r, 0, 6.2832); ctx.fill();
            ctx.strokeStyle = 'rgba(255,255,255,' + (0.35 * grow) + ')';
            ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(P.x, P.y, r, 0, 6.2832); ctx.stroke();

            if (grow > 0.45) {
                var fs = clamp(11 * (0.9 + z * 0.12), 10, 15);
                ctx.font = '600 ' + fs.toFixed(1) + 'px ui-monospace, Consolas, monospace';
                ctx.fillStyle = 'rgba(214,247,238,' + (0.5 + 0.35 * grow) + ')';
                ctx.textBaseline = 'middle';
                var flip = P.x > w - 150;
                ctx.textAlign = flip ? 'right' : 'left';
                ctx.fillText(nd.label, P.x + (flip ? -r - 7 : r + 7), P.y + (i % 2 ? -6 : 0));
            }
        }

        /* hub label */
        ctx.font = '800 10px ui-monospace, Consolas, monospace';
        ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillStyle = 'rgba(185,255,233,.85)';
        ctx.fillText('AEGIS PRIME', hubP.x, hubP.y - hubR - 8);

        /* the user's own folder */
        if (p >= 0.5) {
            var fg = ease(clamp((p - 0.5) / 0.06, 0, 1));
            var F = project(o, FOLDER.x, FOLDER.y, z, cxx, cyy);
            var fr = (13 + 4 * Math.sin(ts * 0.002)) * (0.7 + z * 0.3);
            ctx.globalAlpha = fg;
            var fhal = ctx.createRadialGradient(F.x, F.y, 0, F.x, F.y, fr * 4);
            fhal.addColorStop(0, 'rgba(255,200,97,.35)'); fhal.addColorStop(1, 'rgba(255,200,97,0)');
            ctx.fillStyle = fhal; ctx.beginPath(); ctx.arc(F.x, F.y, fr * 4, 0, 6.2832); ctx.fill();
            /* folder shape */
            ctx.fillStyle = 'rgba(255,200,97,.95)';
            ctx.beginPath();
            ctx.moveTo(F.x - fr, F.y - fr * 0.75);
            ctx.lineTo(F.x - fr * 0.15, F.y - fr * 0.75);
            ctx.lineTo(F.x + fr * 0.1, F.y - fr * 0.35);
            ctx.lineTo(F.x + fr, F.y - fr * 0.35);
            ctx.lineTo(F.x + fr, F.y + fr * 0.8);
            ctx.lineTo(F.x - fr, F.y + fr * 0.8);
            ctx.closePath(); ctx.fill();
            ctx.font = '700 11px ui-monospace, Consolas, monospace';
            ctx.fillStyle = 'rgba(255,214,140,.95)';
            ctx.textAlign = 'center'; ctx.textBaseline = 'top';
            ctx.fillText('you/', F.x, F.y + fr + 7);
            ctx.globalAlpha = 1;
        }

        /* scan sweep */
        if (!reduced) {
            var sy = ((ts * 0.05) % (h + 200)) - 100;
            var sg = ctx.createLinearGradient(0, sy - 60, 0, sy + 60);
            sg.addColorStop(0, 'rgba(53,240,176,0)');
            sg.addColorStop(0.5, 'rgba(53,240,176,.055)');
            sg.addColorStop(1, 'rgba(53,240,176,0)');
            ctx.fillStyle = sg; ctx.fillRect(0, sy - 60, w, 120);
        }
    }

    /* =================================================================
       8. SYNC + LIFECYCLE
       ================================================================= */
    function isAIAccount(user, profile) {
        if (!user) return false;
        var email = String(user.email || '').toLowerCase().trim();
        if (AI_EMAILS.indexOf(email) !== -1) return true;
        try {
            if (window.isAegisUser && window.isAegisUser()) return true;
        } catch (e) { }
        var role = String((profile && (profile.role || profile.rank)) || '').toLowerCase();
        return role === 'aegis' || role === 'aegis-prime' || role === 'prime';
    }

    function handleDoc(raw) {
        var doc = fromStore(raw || {});
        S.doc = doc;
        if (S.previewUntil && now() < S.previewUntil) return;
        if (S.isAI) { if (S.overlay) hideOverlay(true); updateLiveBits(); return; }
        var p = phaseOf(doc);
        if (p === 'idle') { if (S.overlay && S.overlay.root.classList.contains('on')) hideOverlay(); return; }
        if (p === 'hold' && num(doc.holdAt) && now() - num(doc.holdAt) > HOLD_MAX_MS) return;
        if (p === 'boot' && progressOf(doc) >= 1) {
            if (S.overlay && S.overlay.root.classList.contains('on')) { /* let the finish flash play */ }
        }
        showOverlay(doc);
        updateLiveBits();
    }

    function updateLiveBits() {
        var d = S.doc || {};
        syncLauncher();
        var chip = $('baiLiveChip');
        if (chip) chip.innerHTML = statusChip(d);
        var bar = $('baiLiveBar');
        if (bar) {
            var p = progressOf(d);
            bar.style.width = Math.round(p * 100) + '%';
            var t = $('baiLiveText');
            if (t) t.textContent = phaseOf(d) === 'boot'
                ? Math.round(p * 100) + '% · ' + fmtClock(Math.max(0, num(d.startAt) + num(d.duration) * 1000 - (d.paused ? num(d.pausedAt) : now()))) + ' left'
                : phaseOf(d) === 'hold' ? 'holding every screen' : 'idle';
        }
    }

    /* ---------- public actions (also callable from the console) ---------- */
    async function startHold(head, sub) {
        var d = S.doc || {};
        return patch({
            active: true, phase: 'hold', holdAt: now(),
            headline: head || d.headline || 'Aegis Prime is taking the whole server',
            subtitle: sub || d.subtitle || 'A cold boot needs every core. Hold tight — the site comes back the moment it is done.',
            runId: 'b' + now(), startedBy: (S.me && (S.me.email || S.me.uid)) || 'aegis',
            paused: false, pausedAt: 0, startAt: 0, duration: num(d.duration) || 90, updatedAt: now()
        });
    }

    async function startBoot(seconds) {
        var d = S.doc || {};
        var dur = clamp(Math.round(num(seconds) || num(d.duration) || 90), 20, 900);
        var ok = await patch({
            active: true, phase: 'boot', duration: dur, startAt: now(), runId: 'b' + now(),
            paused: false, pausedAt: 0, holdAt: 0,
            startedBy: (S.me && (S.me.email || S.me.uid)) || 'aegis', updatedAt: now(),
            nodes: (d.nodes && d.nodes.length) ? d.nodes : seedNodes(),
            edges: (d.edges && d.edges.length) ? d.edges : seedEdges()
        });
        return ok;
    }

    function addNode(label, kind, connect) {
        var d = S.doc || {};
        var list = (d.nodes || []).slice();
        var edges = (d.edges || []).slice();
        var node = mkNode(String(label || 'node'), kind || 'knowledge', list);
        list.push(node);
        [].concat(connect || []).forEach(function (c) {
            var t = findNode(list, c);
            if (t) edges.push([t.id, node.id]);
        });
        return patch({ nodes: list, edges: edges, updatedAt: now() }).then(function () { return node.id; });
    }

    function setKnowledge(uid, text) {
        var d = S.doc || {};
        var know = Object.assign({}, d.knowledge || {});
        if (!text) delete know[uid];
        else know[uid] = { text: String(text).slice(0, 1200), at: now() };
        return patch({ knowledge: know, updatedAt: now() });
    }

    /* ---------- one-time wiring ---------- */
    async function refreshIdentity(user) {
        S.me = user || null;
        var profile = null;
        if (user) {
            var db = fdb();
            if (db) {
                try {
                    var snap = await db.collection('users').doc(user.uid).get();
                    if (snap.exists) profile = snap.data() || {};
                } catch (e) { }
            }
        }
        S.isAI = isAIAccount(user, profile);
        ensureNav();
        mountPanel();
        if (S.isAI && (!S.usersLoaded || !S.usersCache.length)) loadUsers();
        if (S.isAI && !S.autoLanded) {
            S.autoLanded = true;
            setTimeout(landOnBootAI, 900);
            setTimeout(landOnBootAI, 2600);
        }
        if (!S.isAI) {
            unmountPanel();
            /* anything still on screen from a previous account? */
            if (S.overlay && S.overlay.root.classList.contains('on') && phaseOf(S.doc) === 'idle') hideOverlay();
        }
    }

    async function loadUsers() {
        var db = fdb(); if (!db) return;
        try {
            var snap = await db.collection('users').limit(60).get();
            S.usersCache = snap.docs.map(function (d) {
                var v = d.data() || {};
                return {
                    uid: d.id,
                    name: v.displayName || v.username || v.name || '',
                    email: v.email || ''
                };
            });
            S.usersLoaded = true;
            if (S.adminTab === 'folders') renderPanel();
        } catch (e) { S.usersLoaded = true; }
    }

    function attachAuth() {
        var auth = fauth();
        if (!auth) return false;
        auth.onAuthStateChanged(function (u) {
            refreshIdentity(u);
            ensureNav();
            if (!demoMode) {
                try { if (window.matchMedia && document.hidden) { } } catch (e) { }
            }
        });
        return true;
    }

    var demoMode = false;
    function attachSnapshot() {
        var ref = docRef();
        if (!ref) return false;
        try {
            if (S.unsub) S.unsub();
            S.unsub = ref.onSnapshot(function (snap) {
                handleDoc(snap.exists ? snap.data() : {});
            }, function () { });
        } catch (e) { return false; }
        return true;
    }

    function teardownChrome() {
        var b = $('navBootAI'); if (b) b.remove();
        var p = $('panel-bootai'); if (p) p.remove();
        S.panelMounted = false;
    }

    function init() {
        injectCSS();
        patchShowView();
        document.addEventListener('click', function (ev) {
            var t = ev.target;
            if (!t || !t.closest) return;
            var item = t.closest('#navList .nav-item, #navList button');
            if (item && item.id !== 'navBootAI') S.userNavigated = true;
        }, true);
        ensureNav();
        mountPanel();
        var tries = 0;
        (function ready() {
            var gotAuth = attachAuth();
            var gotSnap = attachSnapshot();
            if ((!gotAuth || !gotSnap) && tries++ < 40) setTimeout(ready, 700);
        })();
        /* the AI page closes its own run when the timer is done */
        setInterval(function () {
            if (!S.isAI) return;
            var d = S.doc || {};
            if (phaseOf(d) === 'boot' && progressOf(d) >= 1 && d.active) {
                patch({ active: false, phase: 'idle', endedAt: now(), updatedAt: now() });
            }
        }, 4000);
        /* heartbeat: the app re-renders its sidebar and panels, so keep our bits alive */
        setInterval(function () {
            updateLiveBits();
            if (!S.isAI) return;
            ensureNav();
            if (!$('baiDock')) ensureLauncher();
            if (isPrimeConsole()) { ensureConsoleEntry(); if (S.consoleOpen && !$('baiConsoleHost')) mountConsolePanel(true); }
            else if (!$('panel-bootai')) { S.panelMounted = false; mountPanel(); }
        }, 1000);
    }

    window.BootAI = {
        version: VERSION,
        whoami: function () { return { email: (S.me && S.me.email) || null, isAI: !!S.isAI, emails: AI_EMAILS.slice() }; },
        panel: mountPanel,
        render: renderPanel,
        hold: startHold,
        start: startBoot,
        release: release,
        finish: finish,
        addNode: addNode,
        setKnowledge: setKnowledge,
        pause: function () { return patch({ paused: true, pausedAt: now(), updatedAt: now() }); },
        resume: togglePause,
        show: function () { return showOverlay(S.preview || S.doc || {}); },
        hide: hideOverlay,
        preview: preview,
        state: S,
        doc: function () { return S.doc; },
        seed: function () { return { nodes: seedNodes(), edges: seedEdges() }; },
        /* demo hook: lets a harness drive the UI without Firestore */
        __demo: function (d, ai) { demoMode = true; S.isAI = !!ai; S.doc = d || {}; ensureNav(); mountPanel(); handleDoc(d || {}); }
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
