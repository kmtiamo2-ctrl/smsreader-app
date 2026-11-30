// 입금 읽어주기 관리자 화면 — 브라우저 쪽 심부름꾼.
//
// 계산·화면 구성·비밀번호 확인은 전부 Rust(core.wasm)가 한다. 여기서는 브라우저만 할 수 있는 일만 한다:
//   1) 누른 것·자료 도착·타이머를 Rust에 "사건"으로 넘긴다
//   2) Rust가 돌려준 화면(HTML)을 그대로 보여 준다
//   3) Rust가 시킨 일(자료 받기, 이 브라우저에 저장, 타이머, 주소창 정리)을 한다
// 판단은 여기서 하지 않는다. 어디서 무엇을 받을지도 Rust가 정한 주소 그대로 쓴다.
(() => {
  'use strict';

  const root = document.getElementById('app');
  const VERSION = '12';

  function fail(text) {
    root.textContent = '';
    const p = document.createElement('p');
    p.className = 'boot';
    p.textContent = text;
    root.appendChild(p);
  }

  // 다른 사이트가 이 화면을 자기 화면 안에 끼워 넣었으면 열지 않는다 (가짜 화면으로 누르게 만드는 속임수 방지)
  if (window.top !== window.self) {
    fail('이 화면은 다른 사이트 안에서는 열리지 않습니다.');
    return;
  }

  // 이 브라우저에만 남기는 값들 (가게 주소, 비밀번호 지문 등)
  const store = {
    get(k) {
      try {
        return localStorage.getItem('sr.' + k) || '';
      } catch (e) {
        return '';
      }
    },
    set(k, v) {
      try {
        localStorage.setItem('sr.' + k, String(v));
      } catch (e) { /* 저장이 막힌 브라우저(사생활 보호 창 등)에서는 그냥 넘어간다 */ }
    },
    drop(k) {
      try {
        localStorage.removeItem('sr.' + k);
      } catch (e) { /* 위와 같음 */ }
    },
  };

  let wasm = null;
  let timer = 0;
  let shown = null;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  // Rust에 JSON 하나를 넘기고 JSON 하나를 받는다
  function call(ev) {
    const input = enc.encode(JSON.stringify(ev));
    const p = wasm.sr_alloc(input.length);
    if (!p) throw new Error('memory');
    new Uint8Array(wasm.memory.buffer, p, input.length).set(input);
    const r = wasm.sr_call(p, input.length);
    wasm.sr_free(p, input.length);
    if (!r) throw new Error('memory');
    const n = new DataView(wasm.memory.buffer).getUint32(r, true);
    const text = dec.decode(new Uint8Array(wasm.memory.buffer, r + 4, n));
    wasm.sr_free(r, n + 4);
    return JSON.parse(text);
  }

  function send(ev) {
    if (!wasm) return;
    ev.now_ms = Date.now();
    let out;
    try {
      out = call(ev);
    } catch (e) {
      wasm = null;
      clearTimeout(timer);
      fail('화면에 문제가 생겼습니다. 새로 고침해 주세요.');
      return;
    }
    // 찾기 칸에 글을 치거나 날짜를 고르는 동안에는, 뒤에서 일어난 일(30초마다의 확인, 자료 도착)로는 화면을 다시 그리지 않는다.
    // 다시 그리면 치던 칸이 사라져 자판이 닫히기 때문이다. 바뀐 내용은 칸에서 손을 떼면 바로 나온다.
    // 잠금 화면으로 넘어가는 것은 Rust가 soft로 표시하지 않으므로 언제나 바로 그린다.
    if (out.html !== shown && !(out.soft && typing())) {
      shown = out.html;
      root.innerHTML = out.html;
    }
    for (const f of out.fx) run(f);
  }

  function typing() {
    const el = document.activeElement;
    return !!el && el.tagName === 'INPUT' && root.contains(el);
  }

  function run(f) {
    switch (f.fx) {
      case 'fetch':
        get(f.key, f.url);
        break;
      case 'save':
        store.set(f.k, f.v);
        break;
      case 'drop':
        store.drop(f.k);
        break;
      case 'timer':
        clearTimeout(timer);
        timer = f.ms > 0 ? setTimeout(() => send({ t: 'tick' }), f.ms) : 0;
        break;
      case 'hash':
        // 주소창에 남은 비밀 주소를 지운다 (방문 기록·화면 캡처에 남지 않게)
        try {
          history.replaceState(null, '', location.pathname + location.search);
        } catch (e) { /* 못 지워도 동작에는 지장 없다 */ }
        break;
      case 'top':
        window.scrollTo(0, 0);
        break;
      case 'download': {
        // Rust가 만든 글을 파일로 내려 준다 (이 브라우저 안에서만 만들어지고, 어디에도 올라가지 않는다)
        try {
          const url = URL.createObjectURL(new Blob([f.text], { type: f.mime || 'text/plain' }));
          const a = document.createElement('a');
          a.href = url;
          a.download = f.name || 'download.txt';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 30000);
        } catch (e) { /* 내려받기를 막아 둔 브라우저에서는 아무 일도 일어나지 않는다 */ }
        break;
      }
      case 'print':
        try { window.print(); } catch (e) { /* 인쇄를 못 하는 브라우저 */ }
        break;
    }
  }

  // 자료 받기. 성공하든 실패하든 반드시 결과를 Rust에 알린다 (실패는 status 0)
  async function get(key, url) {
    let status = 0;
    let body = '';
    const ctl = new AbortController();
    const giveUp = setTimeout(() => ctl.abort(), 15000);
    try {
      const r = await fetch(url, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctl.signal });
      status = r.status;
      body = await r.text();
    } catch (e) {
      status = 0;
      body = '';
    }
    clearTimeout(giveUp);
    send({ t: 'fetched', key, status, body });
  }

  // 누를 수 있는 곳에는 Rust가 data-ev에 사건을 적어 둔다. 그대로 넘긴다.
  root.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-ev]') : null;
    if (!el || el.disabled) return;
    let ev;
    try {
      ev = JSON.parse(el.getAttribute('data-ev'));
    } catch (err) {
      return;
    }
    if (ev && typeof ev === 'object') send(ev);
  });

  // 꾹 누르는 곳에는 Rust가 data-hold에 사건을 적어 둔다. 0.55초 누르고 있으면 그대로 넘긴다.
  // (그 사이에 손가락이 움직이거나 화면이 밀리면 그만둔다 — 화면을 내리려던 것이다)
  let holdTimer = 0;
  let holdFrom = null;
  let holdDone = false; // 이번 누름에서 꾹 누르기가 일어났는지
  function holdFire(el) {
    holdDone = true;
    let ev;
    try {
      ev = JSON.parse(el.getAttribute('data-hold'));
    } catch (err) {
      return;
    }
    if (ev && typeof ev === 'object') send(ev);
  }
  function holdCancel() {
    clearTimeout(holdTimer);
    holdTimer = 0;
    holdFrom = null;
  }
  function holdEnd() {
    holdCancel();
    // 손을 뗀 직후에 따라오는 "누름"까지만 막고 곧 푼다 (아래의 click 처리)
    if (holdDone) setTimeout(() => { holdDone = false; }, 350);
  }
  root.addEventListener('pointerdown', (e) => {
    holdCancel();
    holdDone = false;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = e.target instanceof Element ? e.target.closest('[data-hold]') : null;
    if (!el) return;
    holdFrom = { x: e.clientX, y: e.clientY };
    holdTimer = setTimeout(() => {
      holdTimer = 0;
      holdFire(el);
    }, 550);
  });
  root.addEventListener('pointermove', (e) => {
    if (holdTimer && holdFrom && (Math.abs(e.clientX - holdFrom.x) > 10 || Math.abs(e.clientY - holdFrom.y) > 10)) holdCancel();
  });
  document.addEventListener('pointerup', holdEnd);
  document.addEventListener('pointercancel', holdEnd);
  window.addEventListener('scroll', holdCancel, { passive: true });
  // 꾹 누르면 브라우저가 띄우는 메뉴(글자 고르기 등)는 그 줄에서는 띄우지 않는다. 컴퓨터에서는 마우스 오른쪽 단추가 꾹 누르기를 대신한다.
  root.addEventListener('contextmenu', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-hold]') : null;
    if (!el) return;
    e.preventDefault();
    holdCancel();
    holdFire(el);
  });
  // 꾹 누른 손을 뗄 때 브라우저가 "누름"을 한 번 더 보내는 경우가 있다. 그 누름은 버린다 —
  // 안 그러면 손가락 밑에 방금 뜬 것(물음의 바깥)이 눌려 물음이 뜨자마자 닫힌다.
  document.addEventListener('click', (e) => {
    if (!holdDone) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  // 좌우로 밀기 (사용자 요청): 오늘·날짜 화면에서 전날/다음 날. 어디로 갈지는 Rust가 정한다.
  // 옆으로 충분히(화면 폭의 6분의 1, 60px 이상) 그리고 위아래보다 두 배 넘게 옆으로 갔을 때만 — 화면을 내리던 손가락은 넘기지 않는다.
  let swipeFrom = null;
  root.addEventListener('touchstart', (e) => {
    swipeFrom = null;
    if (e.touches.length !== 1) return;
    const el = e.target instanceof Element ? e.target : null;
    if (el && el.closest('input, select, textarea, .holdbox, .veil, .pinpage, svg.chart, .tabs')) return;
    const t = e.touches[0];
    swipeFrom = { x: t.clientX, y: t.clientY, at: Date.now() };
  }, { passive: true });
  root.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 1) swipeFrom = null;
  }, { passive: true });
  root.addEventListener('touchcancel', () => { swipeFrom = null; }, { passive: true });
  root.addEventListener('touchend', (e) => {
    const from = swipeFrom;
    swipeFrom = null;
    if (!from || holdDone || e.changedTouches.length !== 1 || Date.now() - from.at > 900) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - from.x;
    const dy = t.clientY - from.y;
    if (Math.abs(dx) < Math.max(60, window.innerWidth / 6) || Math.abs(dx) < Math.abs(dy) * 2) return;
    send({ t: 'swipe', v: dx > 0 ? -1 : 1 });
  }, { passive: true });

  // 고르는 칸(날짜 등)에는 Rust가 data-ch에 사건을 적어 둔다. 고른 값을 붙여 넘긴다.
  root.addEventListener('change', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-ch]') : null;
    if (!el) return;
    let ev;
    try {
      ev = JSON.parse(el.getAttribute('data-ch'));
    } catch (err) {
      return;
    }
    if (ev && typeof ev === 'object') {
      ev.v = String(el.value || '').slice(0, 40);
      send(ev);
    }
  });

  // 글을 넣는 칸(찾기)은 묶음(form)에 data-sub로 사건을 적어 둔다. "찾기"를 누르거나 자판의 검색을 누르면 넣은 글을 붙여 넘긴다.
  // (글자를 칠 때마다 넘기지 않는다 — 화면을 다시 그리면 치던 칸이 사라지기 때문이다)
  root.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target instanceof Element ? e.target.closest('form[data-sub]') : null;
    if (!form) return;
    let ev;
    try {
      ev = JSON.parse(form.getAttribute('data-sub'));
    } catch (err) {
      return;
    }
    const input = form.querySelector('input');
    if (ev && typeof ev === 'object') {
      ev.v = String((input && input.value) || '').slice(0, 60);
      if (input) input.blur();
      send(ev);
    }
  });

  // 칸에서 손을 떼면, 미뤄 둔 화면이 있을 때 바로 그린다.
  // 조금 기다렸다가 한다: "찾기" 단추를 누르려고 칸을 떠난 것이라면 그 누름이 먼저 처리되어야 한다.
  root.addEventListener('focusout', (e) => {
    if (e.target instanceof Element && e.target.tagName === 'INPUT') setTimeout(() => send({ t: 'tick' }), 300);
  });

  // 컴퓨터에서는 자판 숫자로도 비밀번호를 누를 수 있다
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || !root.querySelector('.pinpage')) return;
    if (/^[0-9]$/.test(e.key)) send({ t: 'digit', d: e.key });
    else if (e.key === 'Backspace') send({ t: 'back' });
  });

  document.addEventListener('visibilitychange', () => send({ t: 'visible', v: !document.hidden }));

  // 화면을 열어 둔 채로 QR을 다시 찍으면 주소(# 뒤)만 바뀐다. 처음부터 다시 연다.
  window.addEventListener('hashchange', () => {
    if (location.hash.indexOf('s=') >= 0) location.reload();
  });

  function randomText() {
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  }

  async function boot() {
    try {
      const r = await fetch('core.wasm?v=' + VERSION, { credentials: 'omit' });
      if (!r.ok) throw new Error('http ' + r.status);
      const mod = await WebAssembly.instantiate(await r.arrayBuffer(), {});
      wasm = mod.instance.exports;
    } catch (e) {
      fail('화면을 열지 못했습니다. 인터넷 연결을 확인하고 새로 고침해 주세요.');
      return;
    }
    send({
      t: 'init',
      tz_min: -new Date().getTimezoneOffset(),
      hash: location.hash,
      visible: !document.hidden,
      salt: randomText(),
      stored: {
        shop: store.get('shop'),
        pin_hash: store.get('pin_hash'),
        pin_salt: store.get('pin_salt'),
        fails: store.get('fails'),
        lock_until: store.get('lock_until'),
        cut: store.get('cut'),
        remember: store.get('remember'),
        rule: store.get('rule'),
      },
    });
  }

  boot();
})();
