'use strict';

/* =====================================================================
 * MD 리더 — 마크다운 이북 리더 + 간단 서식 편집 (PWA)
 *  - 서식은 원본 마크다운 소스에 그대로 기록됩니다.
 *    굵게 **…**, 기울임 *…*, 취소선 ~~…~~, 밑줄 <u>…</u>, 형광펜 <mark style="…">…</mark>
 * ===================================================================== */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------------------------------------------------------------------
 * 저장소 (IndexedDB: 서재 문서 / localStorage: 보기 설정)
 * ------------------------------------------------------------------- */
const DB = {
  _db: null,
  async open() {
    if (this._db) return this._db;
    return (this._db = await new Promise((res, rej) => {
      const r = indexedDB.open('md-reader', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('docs', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  },
  async run(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction('docs', mode);
      const rq = fn(t.objectStore('docs'));
      t.oncomplete = () => res(rq && rq.result);
      t.onerror = t.onabort = () => rej(t.error);
    });
  },
  all() { return this.run('readonly', s => s.getAll()); },
  put(d) { return this.run('readwrite', s => s.put(d)); },
  del(id) { return this.run('readwrite', s => s.delete(id)); },
};

const DEF_SETTINGS = { mode: 'page', theme: 'auto', font: 'serif', size: 19, lh: 1.85, width: 38 };
const loadSettings = () => {
  try { return { ...DEF_SETTINGS, ...JSON.parse(localStorage.getItem('mdr.settings')) }; }
  catch { return { ...DEF_SETTINGS }; }
};

const S = {
  doc: null,        // 열려 있는 문서 (서재 레코드)
  src: '',          // 편집 중인 마크다운 원문
  history: [],      // 되돌리기 스택
  pending: [],      // 현재 선택 영역 설명자
  settings: loadSettings(),
};
const isDirty = () => !!S.doc && S.src !== S.doc.content;

/* ---------------------------------------------------------------------
 * UI 유틸: 토스트 / 모달
 * ------------------------------------------------------------------- */
let toastTimer;
function toast(msg, action, ms = 4500) {
  const t = $('#toast');
  t.replaceChildren(Object.assign(document.createElement('span'), { textContent: msg }));
  if (action) {
    const b = Object.assign(document.createElement('button'), { textContent: action.label });
    b.onclick = () => { t.hidden = true; action.fn(); };
    t.append(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

function ask(title, msg, buttons) {
  return new Promise(res => {
    const m = $('#modal');
    const box = document.createElement('div'); box.className = 'box';
    const h = Object.assign(document.createElement('h3'), { textContent: title });
    const p = Object.assign(document.createElement('p'), { textContent: msg });
    const btns = document.createElement('div'); btns.className = 'btns';
    for (const b of buttons) {
      const e = Object.assign(document.createElement('button'), { textContent: b.label, className: b.cls || '' });
      e.onclick = () => { m.hidden = true; res(b.value); };
      btns.append(e);
    }
    box.append(h, p, btns);
    m.replaceChildren(box);
    m.hidden = false;
  });
}

/* ---------------------------------------------------------------------
 * 보기 설정
 * ------------------------------------------------------------------- */
function applySettings() {
  const s = S.settings, r = document.documentElement;
  const dark = s.theme === 'dark' || (s.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  r.dataset.theme = s.theme === 'auto' ? (dark ? 'dark' : 'light') : s.theme;
  r.dataset.font = s.font;
  r.style.setProperty('--fs', s.size + 'px');
  r.style.setProperty('--lh', s.lh);
  r.style.setProperty('--w', s.width + 'rem');
  $('meta[name=theme-color]').content = getComputedStyle(r).getPropertyValue('--bg').trim();
  for (const [id, key] of [['#set-mode', 'mode'], ['#set-theme', 'theme'], ['#set-font', 'font']])
    $$('button', $(id)).forEach(b => b.classList.toggle('on', b.dataset.v === String(s[key])));
  $('#set-size').value = s.size; $('#set-lh').value = s.lh; $('#set-width').value = s.width;
  localStorage.setItem('mdr.settings', JSON.stringify(s));
  syncMode();
}

/* ---------------------------------------------------------------------
 * 마크다운 렌더링 (+ 소스 줄 번호 기록, 안전하게 정리)
 * ------------------------------------------------------------------- */
const md = window.markdownit({ html: true, linkify: true, typographer: false, breaks: false });
md.disable('code');   // 공백 4칸 들여쓰기를 코드 블록으로 보지 않는다 (모바일에서 들여쓰기 없이 읽기)
md.core.ruler.push('srcmap', state => {
  for (const t of state.tokens)
    if (t.map && ['paragraph_open', 'heading_open', 'list_item_open', 'table_open'].includes(t.type)) {
      t.attrSet('data-ls', String(t.map[0]));
      t.attrSet('data-le', String(t.map[1]));
    }
});

const SAFE_STYLE = /^\s*background:\s*#[0-9a-f]{3,8};\s*color:\s*#[0-9a-f]{3,8};?\s*$/i;
function sanitize(html) {
  const t = document.createElement('template');
  t.innerHTML = html;
  t.content.querySelectorAll('script,iframe,object,embed,style,link,meta,base,form,svg,math').forEach(e => e.remove());
  t.content.querySelectorAll('*').forEach(e => {
    for (const a of [...e.attributes]) {
      const n = a.name.toLowerCase();
      if (n.startsWith('on')) e.removeAttribute(a.name);
      else if (['href', 'src', 'xlink:href', 'action', 'formaction'].includes(n) && /^\s*(javascript|data:text\/html)/i.test(a.value)) e.removeAttribute(a.name);
      else if (n === 'style' && !(e.tagName === 'MARK' && SAFE_STYLE.test(a.value))) e.removeAttribute(a.name);
    }
    if (e.tagName === 'A' && /^https?:/i.test(e.getAttribute('href') || '')) { e.target = '_blank'; e.rel = 'noopener noreferrer'; }
  });
  return t.content;
}

function render() {
  const content = $('#content');
  content.replaceChildren(sanitize(md.render(S.src)));
  S.pending = [];
  hideBar(true);
  buildToc();
}

function buildToc() {
  const hs = $$('h1,h2,h3,h4', $('#content'));
  const list = $('#toc-list');
  list.replaceChildren();
  if (!hs.length) { list.append(Object.assign(document.createElement('li'), { textContent: '제목이 없는 문서예요', style: 'color:var(--muted);padding:.5rem' })); return; }
  hs.forEach(h => {
    const li = document.createElement('li'); li.className = 'l' + h.tagName[1];
    const b = Object.assign(document.createElement('button'), { textContent: h.textContent });
    b.onclick = () => { closeSheets(); if (isPaged()) goPage(pageOf(h)); else h.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    li.append(b); list.append(li);
  });
}

/* ---------------------------------------------------------------------
 * 편집 엔진: 화면에서 선택한 글자 → 마크다운 원문 위치로 되짚어 가서 서식 삽입
 * ------------------------------------------------------------------- */
const HL = { yellow: '#fff176', orange: '#ffb74d', green: '#aed581', blue: '#81d4fa', pink: '#f8bbd0' };
const hlOpen = c => `<mark style="background:${HL[c]};color:#111">`;

// 렌더된 텍스트 사이에 끼어 있을 수 있는 원문 기호들
const JUNK = /(?:\*\*|__|~~|[*_`]|<\/?[A-Za-z][^>]*>|!\[[^\]]*\]\([^)]*\)|\]\([^)]*\)|\]\[[^\]]*\]|[\[\]]|(?: {2,}|\\)\n[ \t>]*)/y;
// 텍스트로 취급하면 안 되는 원문 구간(태그, 링크 주소, 줄머리 기호)
const MASK = /!\[[^\]]*\]\([^)]*\)|<\/?[A-Za-z][^>]*>|\]\([^)]*\)|^[ \t]*(?:>[ \t]*)*(?:(?:#{1,6}|[-*+]|\d{1,9}[.)])(?=[ \t]))?/gm;
const ENT = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', ' ': '&nbsp;' };

function chLen(s, p, c) {
  if (s[p] === c) return 1;
  if (s[p] === '\\' && s[p + 1] === c) return 2;
  const e = ENT[c];
  if (e && s.startsWith(e, p)) return e.length;
  return 0;
}

// 위치 i에서 시작해 want(화면 글자)과 일치하는 원문 구간들(줄마다 하나의 run)을 찾는다
function matchAt(src, masked, i, want) {
  const runs = []; let cur = null, p = i, j = 0, g = 0;
  const brk = () => { if (cur) { runs.push(cur); cur = null; } };
  const begin = () => { cur = { start: p, end: p, g }; };
  while (j < want.length) {
    const c = want[j];
    if (/\s/.test(c)) {
      let q = p; while (q < src.length && /[ \t]/.test(src[q])) q++;
      let hit = true;
      if (src[q] === '\n') { brk(); g++; q++; while (q < src.length && /[ \t>]/.test(src[q])) q++; p = q; }
      else if (q > p) { if (!cur) begin(); cur.end = q; p = q; }
      else hit = false;
      if (hit) { j++; while (j < want.length && /\s/.test(want[j])) j++; continue; }
      if (j === 0) return null;
      // 공백이 바로 안 나오면 아래에서 ** 같은 기호를 건너뛰어 본다
    } else {
      const n = chLen(masked, p, c);
      if (n) { if (!cur) begin(); p += n; cur.end = p; j++; continue; }
      if (j === 0) return null;
    }
    JUNK.lastIndex = p;
    const m = JUNK.exec(src);
    if (m && m.index === p && m[0].length) { brk(); if (m[0].includes('\n')) g++; p += m[0].length; continue; }
    return null;
  }
  brk();
  // 줄 양끝 공백 제거
  for (const r of runs) {
    while (r.start < r.end && /[ \t]/.test(src[r.start])) r.start++;
    while (r.end > r.start && /[ \t]/.test(src[r.end - 1])) r.end--;
  }
  const ok = runs.filter(r => r.end > r.start);
  return ok.length ? mergeRuns(src, ok) : null;
}

// 같은 줄 안에서 **굵게** 같은 기호만 사이에 끼어 있고 짝이 맞으면 하나의 구간으로 합친다
function balanced(sub) {
  const cnt = re => (sub.match(re) || []).length;
  if (cnt(/\*\*/g) % 2 || cnt(/~~/g) % 2) return false;
  // lookbehind(?<!)는 iOS 16.4 미만 Safari에서 문법 오류라 쓰지 않는다
  if ((sub.match(/\*+/g) || []).filter(r => r.length === 1).length % 2) return false;
  if (cnt(/\[/g) - cnt(/!\[/g) !== cnt(/\]\(/g) + cnt(/\]\[/g)) return false;
  const stack = [];
  for (const m of sub.matchAll(/<(\/?)([a-z]+)[^>]*>/gi)) {
    const name = m[2].toLowerCase();
    if (!m[1]) stack.push(name); else if (stack.pop() !== name) return false;
  }
  return !stack.length;
}
function mergeRuns(src, runs) {
  const out = [];
  for (let i = 0; i < runs.length;) {
    let best = i;                                   // i부터 같은 줄에서 짝이 맞는 가장 긴 구간
    for (let j = i + 1; j < runs.length && runs[j].g === runs[i].g; j++)
      if (balanced(src.slice(runs[i].start, runs[j].end))) best = j;
    out.push({ start: runs[i].start, end: runs[best].end, g: runs[i].g });
    i = best + 1;
  }
  return out;
}

const lineStarts = src => { const a = [0]; for (let i = 0; i < src.length; i++) if (src[i] === '\n') a.push(i + 1); return a; };

function locate(src, ls, it) {
  const B = it.block, sl = +B.dataset.ls;
  let endLine = +B.dataset.le;
  const child = B.querySelector('[data-ls]');
  if (child && +child.dataset.ls > sl) endLine = Math.min(endLine, +child.dataset.ls);
  const from = ls[sl] ?? 0, to = ls[endLine] ?? src.length;
  const slice = src.slice(from, to);
  const masked = slice.replace(MASK, m => '\0'.repeat(m.length));
  const want = it.T.slice(it.a, it.b);
  let k = 0, ix = -1;
  while ((ix = it.T.indexOf(want, ix + 1)) !== -1 && ix < it.a) k++;   // 앞에 같은 글자가 몇 번 나왔는지
  let seen = 0;
  for (let i = 0; i < slice.length; i++) {
    const runs = matchAt(slice, masked, i, want);
    if (runs && seen++ === k) return runs.map(r => ({ start: r.start + from, end: r.end + from }));
  }
  return null;
}

// 각 서식의 마크다운/HTML 표기
const WRAPS = {
  bold:      { md: ['**', '**'], html: [['<b>', '</b>'], ['<strong>', '</strong>']] },
  italic:    { md: ['*', '*'],   html: [['<i>', '</i>'], ['<em>', '</em>']] },
  strike:    { md: ['~~', '~~'], html: [['<s>', '</s>'], ['<del>', '</del>'], ['<strike>', '</strike>']] },
  underline: { md: null,        html: [['<u>', '</u>']] },
};
const LETTER = /[\p{L}\p{N}]/u;   // 양끝이 글자/숫자일 때만 ** 같은 기호가 안전 (한글+괄호 조합 문제 회피)

// run 바로 바깥을 감싼 같은 종류 표기를 찾는다
function findWrap(src, r, style) {
  const before = src.slice(Math.max(0, r.start - 200), r.start);
  if (style.startsWith('hl:')) {
    const m = /<mark\b[^>]*>$/i.exec(before);
    if (m && src.slice(r.end, r.end + 7).toLowerCase() === '</mark>')
      return { open: { pos: r.start - m[0].length, len: m[0].length, text: m[0] }, close: { pos: r.end, len: 7 } };
    return null;
  }
  const w = WRAPS[style];
  const pairs = [...(w.md ? [w.md] : []), ...w.html];
  for (const [o, c] of pairs) {
    if (!before.toLowerCase().endsWith(o) || src.slice(r.end, r.end + c.length).toLowerCase() !== c) continue;
    if (o === '*' && (src[r.start - 2] === '*' || src[r.end + 1] === '*')) continue;
    return { open: { pos: r.start - o.length, len: o.length }, close: { pos: r.end, len: c.length } };
  }
  return null;
}

const ALL_TAGS = /<\/?(?:mark|u|s|del|strike|b|strong|i|em)\b[^>]*>/gi;

function opsFor(style, src, runs) {
  const ops = [];
  if (style === 'clear') {
    const lo0 = runs[0].start, hi0 = runs[runs.length - 1].end;
    const inner = src.slice(lo0, hi0);
    for (const m of inner.matchAll(ALL_TAGS)) ops.push({ pos: lo0 + m.index, del: m[0].length, ins: '' });
    for (const tok of ['**', '~~']) {                    // 범위 안의 짝이 맞는 기호만 제거
      const ms = [...inner.matchAll(new RegExp(tok.replace(/\*/g, '\\*'), 'g'))];
      if (ms.length % 2 === 0) ms.forEach(m => ops.push({ pos: lo0 + m.index, del: tok.length, ins: '' }));
    }
    let lo = lo0, hi = hi0, found = true;
    while (found) {                                      // 바로 바깥을 감싼 서식 벗기기
      found = false;
      for (const st of ['hl:x', 'bold', 'italic', 'strike', 'underline']) {
        const w = findWrap(src, { start: lo, end: hi }, st);
        if (w) {
          ops.push({ pos: w.open.pos, del: w.open.len, ins: '' }, { pos: w.close.pos, del: w.close.len, ins: '' });
          lo = w.open.pos; hi = w.close.pos + w.close.len; found = true; break;
        }
      }
    }
    return ops;
  }
  const isHl = style.startsWith('hl:');
  const open = isHl ? hlOpen(style.slice(3)) : null;
  const wraps = runs.map(r => findWrap(src, r, style));
  const same = w => w && (!isHl || w.open.text === open);
  if (wraps.every(same)) {                               // 이미 전부 적용됨 → 해제(토글)
    wraps.forEach(w => ops.push({ pos: w.open.pos, del: w.open.len, ins: '' }, { pos: w.close.pos, del: w.close.len, ins: '' }));
    return ops;
  }
  runs.forEach((r, i) => {
    const w = wraps[i];
    if (isHl) {
      if (w) ops.push({ pos: w.open.pos, del: w.open.len, ins: open });          // 색만 교체
      else ops.push({ pos: r.start, del: 0, ins: open }, { pos: r.end, del: 0, ins: '</mark>' });
    } else if (!w) {
      const def = WRAPS[style];
      const safe = def.md && LETTER.test(src[r.start]) && LETTER.test(src[r.end - 1]) && !/[*_~`<]/.test(src.slice(r.start, r.end))
        && !/[*_~]/.test(src[r.start - 1] || '') && !/[*_~]/.test(src[r.end] || '');   // 이웃한 기호와 붙으면 HTML 태그로
      const [o, c] = safe ? def.md : def.html[0];
      ops.push({ pos: r.start, del: 0, ins: o }, { pos: r.end, del: 0, ins: c });
    }
  });
  return ops;
}

// 선택 영역 설명자 → 새 원문. 적용하지 못한 블록 수도 함께 반환
function applyStyle(style, items) {
  const src = S.src, ls = lineStarts(src), ops = [];
  let failed = 0;
  for (const it of items) {
    const runs = locate(src, ls, it);
    if (!runs) { failed++; continue; }
    ops.push(...opsFor(style, src, runs));
  }
  if (!ops.length) return { src: null, failed };
  const order = ops.map((o, i) => [o, i]).sort((a, b) => b[0].pos - a[0].pos || b[1] - a[1]);
  let out = src;
  for (const [o] of order) out = out.slice(0, o.pos) + o.ins + out.slice(o.pos + o.del);
  return { src: out, failed };
}

/* ---------------------------------------------------------------------
 * 선택 영역 → 설명자 (블록별 텍스트와 오프셋)
 * ------------------------------------------------------------------- */
function ownTextNodes(B) {
  const out = [], w = document.createTreeWalker(B, NodeFilter.SHOW_TEXT);
  for (let n; (n = w.nextNode());) if (n.parentElement.closest('[data-ls]') === B) out.push(n);
  return out;
}

function describeRange(range) {
  const items = [];
  for (const B of $$('[data-ls]', $('#content'))) {
    if (!range.intersectsNode(B)) continue;
    let T = '', a = -1, b = -1;
    for (const n of ownTextNodes(B)) {
      const r2 = document.createRange(); r2.selectNodeContents(n);
      const overlap = range.compareBoundaryPoints(Range.END_TO_START, r2) < 0 && range.compareBoundaryPoints(Range.START_TO_END, r2) > 0;
      if (overlap) {
        const from = n === range.startContainer ? range.startOffset : 0;
        const to = n === range.endContainer ? range.endOffset : n.data.length;
        if (a < 0) a = T.length + from;
        b = T.length + to;
      }
      T += n.data;
    }
    if (a < 0) continue;
    while (a < b && /\s/.test(T[a])) a++;
    while (b > a && /\s/.test(T[b - 1])) b--;
    if (b > a) items.push({ block: B, T, a, b });
  }
  return items;
}

/* ---------------------------------------------------------------------
 * 서식 바 / 선택 처리
 * ------------------------------------------------------------------- */
let hideTimer, holdUntil = 0;
function showBar() { clearTimeout(hideTimer); $('#fmtbar').hidden = false; placeBar(); }

// 서식 바를 선택 영역 근처에 띄운다. 시스템 팝업(복사하기·찾아보기…)이 선택 바로 위나 아래에 뜨므로
// 그만큼(GAP) 떨어뜨려서, 어느 쪽에 뜨든 겹치지 않게 한다. 공간이 더 넓은 쪽(기본 아래)에 둔다.
function placeBar() {
  const bar = $('#fmtbar'), sel = getSelection();
  if (bar.hidden || !sel.rangeCount || sel.isCollapsed) return;
  const r = sel.getRangeAt(0).getBoundingClientRect();
  if (!r.width && !r.height) return;
  const GAP = 64, M = 10, bw = bar.offsetWidth, bh = bar.offsetHeight;
  const topLimit = 56, botLimit = innerHeight - 24;            // 상단 바·홈 인디케이터 영역은 피한다
  const below = r.bottom + GAP, above = r.top - GAP - bh;
  const roomBelow = botLimit - below - bh, roomAbove = above - topLimit;
  let y = (roomBelow >= 0 || roomBelow >= roomAbove) ? below : above;
  y = Math.max(topLimit, Math.min(y, botLimit - bh));
  const cx = r.left + r.width / 2;
  const x = Math.max(M, Math.min(cx - bw / 2, innerWidth - bw - M));
  Object.assign(bar.style, { left: x + 'px', top: y + 'px', bottom: 'auto', transform: 'none' });
}
addEventListener('scroll', () => requestAnimationFrame(placeBar), { passive: true });
addEventListener('resize', () => requestAnimationFrame(placeBar));
function hideBar(force) {
  clearTimeout(hideTimer);
  if (!force && Date.now() < holdUntil) return;
  $('#fmtbar').hidden = true;
}

document.addEventListener('selectionchange', () => {
  if (!S.doc) return;
  const sel = getSelection();
  if (!sel.rangeCount || sel.isCollapsed || !$('#content').contains(sel.getRangeAt(0).commonAncestorContainer)) {
    clearTimeout(hideTimer); hideTimer = setTimeout(() => hideBar(), 250); return;
  }
  S.pending = describeRange(sel.getRangeAt(0));
  if (S.pending.length) showBar(); else hideBar(true);
});

const fmtbar = $('#fmtbar');
fmtbar.addEventListener('mousedown', e => e.preventDefault());            // 데스크톱: 선택 유지
fmtbar.addEventListener('pointerdown', () => { clearTimeout(hideTimer); holdUntil = Date.now() + 900; });
fmtbar.addEventListener('click', e => {
  const b = e.target.closest('[data-f]');
  if (b) formatSelection(b.dataset.f);
});

function pushHistory() { S.history.push(S.src); if (S.history.length > 100) S.history.shift(); }

function formatSelection(style) {
  if (!S.pending.length) return;
  const { src, failed } = applyStyle(style, S.pending);
  if (src == null) { toast('이 부분에는 서식을 적용할 수 없어요 (코드 블록 등)'); return; }
  if (src !== S.src) {
    pushHistory(); S.src = src; onEdited();
  }
  withPos(render);
  getSelection().removeAllRanges();
  if (failed) toast(`${failed}곳은 적용하지 못했어요`);
  else if (src !== S.history[S.history.length - 1]) toast('서식을 적용했어요', { label: '되돌리기', fn: undo }, 3500);
}

function undo() {
  if (!S.history.length) { toast('되돌릴 내용이 없어요'); return; }
  S.src = S.history.pop(); onEdited();
  withPos(render);
}

function onEdited() {
  updateDirtyUI();
  if (!S.doc) return;
  if (isDirty()) S.doc.draft = S.src; else delete S.doc.draft;
  DB.put(S.doc).catch(() => {});
}
function updateDirtyUI() { $('#btn-save .dot').hidden = !isDirty(); }

// 하이라이트·밑줄·취소선을 탭하면 그 부분 전체가 선택되어 → 같은 버튼으로 해제
$('#content').addEventListener('click', e => {
  if (!getSelection().isCollapsed) return;
  const m = e.target.closest('mark,u,s,del');
  if (m && !m.closest('a')) {
    const r = document.createRange(); r.selectNodeContents(m);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    return;
  }
  if (e.target.closest('a')) return;
  tapZone(e);
});

/* ---------------------------------------------------------------------
 * 저장 / 내보내기
 * ------------------------------------------------------------------- */
async function save() {
  const doc = S.doc; if (!doc) return false;
  doc.content = S.src; doc.updatedAt = Date.now(); delete doc.draft;
  let wrote = false;
  if (doc.handle) {
    try {
      let perm = await doc.handle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') perm = await doc.handle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') throw new Error('denied');
      const w = await doc.handle.createWritable();
      await w.write(S.src); await w.close();
      wrote = true;
    } catch (err) { console.warn('원본 파일 쓰기 실패', err); }
  }
  await DB.put(doc);
  updateDirtyUI();
  if (wrote) toast('원본 파일에 저장했어요');
  else toast(doc.handle ? '원본 파일에는 쓰지 못해 앱에만 저장했어요' : '앱 서재에 저장했어요', { label: '파일로 내보내기', fn: exportFile }, 7000);
  return true;
}

async function exportFile() {
  const name = S.doc.name.replace(/(\.(md|markdown|mdown|txt))?$/i, '.md');
  const file = new File([S.src], name, { type: 'text/markdown' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); return; }
  } catch (err) { if (err.name === 'AbortError') return; }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* ---------------------------------------------------------------------
 * 화면 전환: 서재 ↔ 리더
 * ------------------------------------------------------------------- */
const fmtDate = t => new Date(t).toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' });
const titleOf = d => d.name.replace(/\.(md|markdown|mdown|txt)$/i, '');

async function refreshLibrary() {
  const docs = (await DB.all()).sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0));
  const ul = $('#doc-list'); ul.replaceChildren();
  if (!docs.length) ul.append(Object.assign(document.createElement('li'), { textContent: '아직 문서가 없어요. “파일 열기”로 마크다운 파일을 불러오세요.', style: 'padding:1rem;color:var(--muted)' }));
  for (const d of docs) {
    const li = document.createElement('li');
    const open = document.createElement('button'); open.className = 'open';
    const name = Object.assign(document.createElement('div'), { className: 'name', textContent: titleOf(d) });
    const meta = document.createElement('div'); meta.className = 'meta';
    const pct = Math.round((d.progress || 0) * 100);
    const bar = document.createElement('span'); bar.className = 'bar'; bar.append(document.createElement('i')); bar.firstChild.style.width = pct + '%';
    meta.append(bar, `${pct}%`, fmtDate(d.updatedAt || d.openedAt || Date.now()));
    if (d.draft != null && d.draft !== d.content) meta.append(Object.assign(document.createElement('span'), { className: 'unsaved', textContent: '● 저장 안 된 편집' }));
    open.append(name, meta);
    open.onclick = () => openDoc(d);
    const del = Object.assign(document.createElement('button'), { className: 'del', textContent: '✕', title: '서재에서 삭제' });
    del.onclick = async () => {
      const a = await ask('서재에서 삭제할까요?', `“${titleOf(d)}”을(를) 이 앱의 서재에서만 지웁니다. 원본 파일은 그대로 남아요.`, [{ label: '삭제', value: 'del', cls: 'danger' }, { label: '취소', value: 'no' }]);
      if (a === 'del') { await DB.del(d.id); refreshLibrary(); }
    };
    li.append(open, del); ul.append(li);
  }
}

async function openDoc(doc) {
  S.doc = doc; S.src = doc.content; S.history = [];
  if (doc.draft != null && doc.draft !== doc.content) {
    const a = await ask('저장하지 않은 편집이 있어요', '지난번에 저장하지 않고 닫은 변경 내용이 남아 있어요. 이어서 편집할까요?', [{ label: '이어서 편집', value: 'keep', cls: 'primary' }, { label: '버리기', value: 'drop', cls: 'danger' }]);
    if (a === 'keep') S.src = doc.draft; else delete doc.draft;
  }
  doc.openedAt = Date.now(); DB.put(doc).catch(() => {});
  $('#library').hidden = true; $('#reader').hidden = false;
  $('#doc-title').textContent = titleOf(doc);
  $('#topbar').classList.remove('away');
  updateDirtyUI(); render();
  history.pushState({ reader: 1 }, '', '#reader');
  scrollTo(0, 0);
  syncMode();
  if (isPaged()) {
    setTimeout(() => { if (S.doc === doc) $('#topbar').classList.add('away'); }, 2200);
    if (!localStorage.getItem('mdr.hint')) { localStorage.setItem('mdr.hint', '1'); toast('화면 오른쪽·왼쪽을 누르거나 밀어서 페이지를 넘겨요. 가운데를 누르면 메뉴가 나와요.', null, 5000); }
  }
  if (!isPaged()) requestAnimationFrame(() => scrollTo(0, (doc.progress || 0) * Math.max(0, document.documentElement.scrollHeight - innerHeight)));
}

async function closeReader() {
  if (!S.doc) return;
  saveProgress(true);
  closeSheets();
  S.doc = null; S.pending = [];
  $('#reader').hidden = true; $('#library').hidden = false;
  syncMode();
  scrollTo(0, 0);
  await refreshLibrary();
}

// 서재로 나가기 전에: 편집했다면 저장 여부를 묻는다. 계속 나가면 true
async function confirmLeave() {
  if (!isDirty()) return true;
  const a = await ask('변경 내용을 저장할까요?', '밑줄·형광펜 같은 편집 내용이 아직 저장되지 않았어요.', [
    { label: '저장', value: 'save', cls: 'primary' }, { label: '저장 안 함', value: 'discard', cls: 'danger' }, { label: '취소', value: 'cancel' }]);
  if (a === 'save') return save();
  if (a === 'discard') { delete S.doc.draft; S.src = S.doc.content; await DB.put(S.doc); return true; }
  return false;
}

$('#btn-back').onclick = () => history.back();
window.addEventListener('popstate', async () => {
  if (!S.doc) return;
  if (await confirmLeave()) closeReader();
  else history.pushState({ reader: 1 }, '', '#reader');
});
window.addEventListener('beforeunload', e => { if (isDirty()) { e.preventDefault(); e.returnValue = ''; } });

/* ---------------------------------------------------------------------
 * 읽기 진행률 / 상단 바 자동 숨김
 * ------------------------------------------------------------------- */
let lastY = 0, progTimer;
function curProgress() {
  if (isPaged()) return S.pages > 1 ? S.page / (S.pages - 1) : 0;
  const max = document.documentElement.scrollHeight - innerHeight;
  return max > 0 ? Math.min(1, Math.max(0, scrollY / max)) : 0;
}
function saveProgress(now) {
  if (!S.doc) return;
  S.doc.progress = curProgress();
  clearTimeout(progTimer);
  const w = () => S.doc && DB.put(S.doc).catch(() => {});
  if (now) w(); else progTimer = setTimeout(w, 900);
}
addEventListener('scroll', () => {
  if (!S.doc || isPaged()) return;
  const max = document.documentElement.scrollHeight - innerHeight;
  $('#progress i').style.width = (max > 0 ? Math.min(100, scrollY / max * 100) : 0) + '%';
  const y = scrollY;
  if (y > lastY + 8 && y > 80) $('#topbar').classList.add('away');
  else if (y < lastY - 8) $('#topbar').classList.remove('away');
  lastY = y;
  saveProgress(false);
}, { passive: true });

/* ---------------------------------------------------------------------
 * 페이지 넘김 모드: 본문을 화면 크기의 가로 단(column)으로 나누고 한 단씩 보여준다
 * ------------------------------------------------------------------- */
S.page = 0; S.pages = 1; S.pw = 1;
const isPaged = () => S.settings.mode === 'page';
const overlayOpen = () => !$('#modal').hidden || !$('#scrim').hidden;

function withPos(fn) {   // 다시 그린 뒤에도 보던 위치 유지
  if (S.doc && isPaged()) { const p = S.page; fn(); layoutPaged(p); }
  else { const y = scrollY; fn(); scrollTo(0, y); }
}

function syncMode() {
  const on = !!S.doc && isPaged();
  document.documentElement.classList.toggle('paged', on);
  $('#reader').classList.toggle('paged', on);
  const c = $('#content');
  if (on) { layoutPaged(); return; }
  c.style.width = c.style.columnWidth = c.style.columnGap = '';
  c.scrollLeft = 0;
  if (S.doc) requestAnimationFrame(() => scrollTo(0, (S.doc.progress || 0) * Math.max(0, document.documentElement.scrollHeight - innerHeight)));
}

function layoutPaged(page) {
  const c = $('#content');
  c.style.width = c.style.columnWidth = c.style.columnGap = '';
  const W = Math.floor(c.getBoundingClientRect().width);
  if (W < 50) return;                                  // 아직 화면에 없음
  const cs = getComputedStyle(c), pad = parseFloat(cs.paddingLeft) || 0;
  c.style.width = W + 'px';
  c.style.columnWidth = (W - 2 * pad) + 'px';
  c.style.columnGap = (2 * pad) + 'px';
  c.style.setProperty('--ph', Math.max(100, c.clientHeight) + 'px');
  S.pw = W;
  S.pages = Math.max(1, Math.ceil((c.scrollWidth - 2) / W));
  const p = page != null ? page : Math.round((S.doc.progress || 0) * (S.pages - 1));
  S.page = -1;                                         // 강제로 갱신
  goPage(p, true);
}

function goPage(n, quiet) {
  n = Math.max(0, Math.min(S.pages - 1, n));
  const c = $('#content');
  if (n !== S.page && !quiet) { getSelection().removeAllRanges(); hideBar(true); $('#topbar').classList.add('away'); }
  S.page = n;
  c.scrollLeft = n * S.pw;
  $('#pageno').textContent = `${n + 1} / ${S.pages}`;
  $('#progress i').style.width = (S.pages > 1 ? n / (S.pages - 1) * 100 : 100) + '%';
  if (!quiet) saveProgress(false);
}

function pageOf(el) {
  const c = $('#content');
  return Math.floor((el.getBoundingClientRect().left - c.getBoundingClientRect().left + c.scrollLeft) / S.pw);
}

// 화면 왼쪽 30% = 이전, 오른쪽 30% = 다음, 가운데 = 메뉴 표시/숨김
function tapZone(e) {
  if (isPaged()) {
    const f = e.clientX / innerWidth;
    if (f < 0.3) return goPage(S.page - 1);
    if (f > 0.7) return goPage(S.page + 1);
  }
  $('#topbar').classList.toggle('away');
}
document.addEventListener('click', e => {      // 데스크톱처럼 본문 바깥 여백을 눌렀을 때
  if (S.doc && isPaged() && (e.target === document.body || e.target === document.documentElement)) tapZone(e);
});

let swipe = null;
$('#content').addEventListener('touchstart', e => {
  swipe = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
}, { passive: true });
$('#content').addEventListener('touchend', e => {
  const s = swipe; swipe = null;
  if (!s || !isPaged() || !getSelection().isCollapsed) return;
  const t = e.changedTouches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) goPage(S.page + (dx < 0 ? 1 : -1));
}, { passive: true });

addEventListener('keydown', e => {
  if (!S.doc || !isPaged() || overlayOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  if (k === 'ArrowRight' || k === 'PageDown' || (k === ' ' && !e.shiftKey)) goPage(S.page + 1);
  else if (k === 'ArrowLeft' || k === 'PageUp' || (k === ' ' && e.shiftKey)) goPage(S.page - 1);
  else return;
  e.preventDefault();
});

let wheelLock = 0;
addEventListener('wheel', e => {                // 마우스 휠·트랙패드: 한 번에 한 페이지
  if (!S.doc || !isPaged() || overlayOpen()) return;
  e.preventDefault();
  const d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
  const now = Date.now(), locked = now < wheelLock;
  wheelLock = now + 160;
  if (!locked && Math.abs(d) >= 4) goPage(S.page + (d > 0 ? 1 : -1));
}, { passive: false });

let relayoutTimer;
const relayout = () => { clearTimeout(relayoutTimer); relayoutTimer = setTimeout(() => { if (S.doc && isPaged()) layoutPaged(); }, 120); };
addEventListener('resize', relayout);
$('#content').addEventListener('load', relayout, true);   // 이미지가 늦게 로드될 때
if (document.fonts) { document.fonts.ready.then(relayout); document.fonts.addEventListener('loadingdone', relayout); }

/* ---------------------------------------------------------------------
 * 시트(목차/설정/메뉴)
 * ------------------------------------------------------------------- */
function openSheet(id) { closeSheets(); $(id).hidden = false; $('#scrim').hidden = false; }
function closeSheets() { for (const id of ['#toc', '#settings', '#menu']) $(id).hidden = true; $('#scrim').hidden = true; }
$('#scrim').onclick = closeSheets;
$('#btn-toc').onclick = () => openSheet('#toc');
$('#btn-aa').onclick = () => openSheet('#settings');
$('#btn-more').onclick = () => openSheet('#menu');
$('#btn-save').onclick = () => { if (!isDirty()) toast('저장할 변경 내용이 없어요'); else save(); };
$('#m-undo').onclick = () => { closeSheets(); undo(); };
$('#m-export').onclick = () => { closeSheets(); exportFile(); };

for (const [id, key] of [['#set-mode', 'mode'], ['#set-theme', 'theme'], ['#set-font', 'font']])
  $(id).addEventListener('click', e => { const b = e.target.closest('button'); if (b) { S.settings[key] = b.dataset.v; applySettings(); } });
for (const [id, key] of [['#set-size', 'size'], ['#set-lh', 'lh'], ['#set-width', 'width']])
  $(id).addEventListener('input', e => { S.settings[key] = +e.target.value; applySettings(); });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applySettings);

/* ---------------------------------------------------------------------
 * 파일 열기 (파일 선택 / 드래그 앤 드롭 / 데스크톱 "연결 프로그램")
 * ------------------------------------------------------------------- */
async function importFile(file, handle, openAfter = true) {
  const text = await file.text();
  if (text.includes('\u0000')) { toast('텍스트(마크다운) 파일만 열 수 있어요'); return null; }
  const docs = await DB.all();
  let doc = docs.find(d => d.name === file.name && d.content === text);
  if (doc) { if (handle) doc.handle = handle; }
  else doc = { id: uid(), name: file.name, content: text, progress: 0, updatedAt: Date.now(), openedAt: Date.now(), handle: handle || undefined };
  await DB.put(doc);
  if (openAfter) await openDoc(doc);
  return doc;
}

async function pickFiles() {
  if (window.showOpenFilePicker) {
    try {
      const hs = await showOpenFilePicker({ multiple: true, types: [{ description: '마크다운 / 텍스트', accept: { 'text/markdown': ['.md', '.markdown', '.mdown'], 'text/plain': ['.txt'] } }] });
      await importMany(await Promise.all(hs.map(async h => [await h.getFile(), h])));
    } catch (err) { if (err.name !== 'AbortError') toast('파일을 열지 못했어요'); }
  } else $('#file-input').click();
}
async function importMany(pairs) {
  let last = null;
  for (const [f, h] of pairs) last = await importFile(f, h, false);
  if (pairs.length === 1 && last) await openDoc(last); else await refreshLibrary();
}
$('#btn-open').onclick = pickFiles;
$('#file-input').onchange = async e => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) await importMany(fs.map(f => [f, null])); };

let dragDepth = 0;
addEventListener('dragenter', e => { if (!S.doc && e.dataTransfer?.types.includes('Files')) { dragDepth++; $('#drop-hint').hidden = false; } });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop-hint').hidden = true; } });
addEventListener('dragover', e => { if (!S.doc) e.preventDefault(); });
addEventListener('drop', async e => {
  e.preventDefault(); dragDepth = 0; $('#drop-hint').hidden = true;
  if (S.doc) return;
  const pairs = [];
  for (const it of e.dataTransfer.items) {
    if (it.kind !== 'file') continue;
    const h = it.getAsFileSystemHandle ? await it.getAsFileSystemHandle().catch(() => null) : null;
    const f = h && h.kind === 'file' ? await h.getFile() : it.getAsFile();
    if (f) pairs.push([f, h && h.kind === 'file' ? h : null]);
  }
  if (pairs.length) await importMany(pairs);
});

if ('launchQueue' in window) {
  launchQueue.setConsumer(async p => {
    if (p.files?.length) await importMany(await Promise.all(p.files.map(async h => [await h.getFile(), h])));
  });
}

/* ---------------------------------------------------------------------
 * 시작
 * ------------------------------------------------------------------- */
const SAMPLE = `# MD 리더 사용법

이 앱은 마크다운 문서를 **이북처럼** 편하게 읽고, 읽으면서 바로 표시할 수 있게 만든 리더예요.

## 문서 불러오기

- 서재 위쪽의 **파일 열기**로 폰·패드·컴퓨터에 있는 \`.md\` 파일을 고르세요.
- 컴퓨터에서는 파일을 서재 화면에 **끌어다 놓아도** 됩니다.
- 한 번 연 문서는 서재에 남고, 읽던 위치도 기억해요.

## 읽는 중에 표시하기

글자를 길게 눌러(마우스는 드래그) 선택하면 아래에 도구 막대가 나타나요.

1. 노랑·주황·초록·파랑·분홍 **형광펜**
2. <u>밑줄</u>, ~~취소선~~, **굵게**, *기울임*
3. “지우기”로 서식 제거

이미 칠한 형광펜이나 밑줄을 **한 번 탭**하면 그 부분이 선택돼요. 같은 버튼을 다시 누르면 해제되고, 다른 색을 누르면 색이 바뀝니다.

> 서식은 마크다운 파일 안에 그대로 기록돼서, 다른 마크다운 앱에서 열어도 유지돼요.

## 저장

편집하면 위쪽 저장 버튼에 빨간 점이 생겨요. 서재로 나갈 때 **저장할지 물어봅니다.**
저장하지 않고 앱이 닫혀도 편집 내용은 임시로 남아 있다가, 다시 열 때 이어서 편집할 수 있어요.

| 환경 | 저장 위치 |
|---|---|
| 컴퓨터 크롬/엣지 | 원본 파일에 바로 덮어쓰기 |
| 아이폰·아이패드·안드로이드 | 앱 서재에 저장 + “파일로 내보내기” |

## 보기 설정

위쪽 **Aa** 버튼에서 밝게·세피아·어둡게, 명조/고딕, 글자 크기, 줄 간격, 본문 너비를 바꿀 수 있어요.
`;

async function start() {
  applySettings();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  if (!localStorage.getItem('mdr.seeded')) {
    localStorage.setItem('mdr.seeded', '1');
    if (!(await DB.all()).length) await DB.put({ id: uid(), name: '사용법.md', content: SAMPLE, progress: 0, updatedAt: Date.now(), openedAt: Date.now() });
  }
  await refreshLibrary();
}
start();
