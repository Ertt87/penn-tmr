'use strict';
/* Регрессионные тесты 2.3.15 (V04, V11, V19, V22, V24) на настоящих модулях и реальных экранах UI. */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const STATIC_DIR = path.join(__dirname, '..', 'static');

function readStatic(name) {
  return fs.readFileSync(path.join(STATIC_DIR, name + '.js'), 'utf8');
}

/* ---------- Минимальный полнофункциональный DOM для запуска неизменённых views-*.js ---------- */
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function decodeEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, '\u00A0')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function encodeEntities(str) {
  return String(str ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function toCamel(attr) {
  return attr.replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function toKebab(prop) {
  return prop.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
}

class MiniNode {
  constructor(ownerDocument) {
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get lastElementChild() {
    for (let i = this.childNodes.length - 1; i >= 0; i--) {
      if (this.childNodes[i].nodeType === 1) return this.childNodes[i];
    }
    return null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1] : null;
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument || cur === this.ownerDocument.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(child) {
    return this.insertBefore(child, null);
  }
  insertBefore(child, refNode) {
    if (!child) return child;
    if (child.nodeType === 11) {
      const list = child.childNodes.slice();
      child.childNodes.length = 0;
      for (const c of list) this.insertBefore(c, refNode);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!refNode) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(refNode);
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
    }
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  replaceChildren(...nodes) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    for (const n of nodes) this.appendChild(n);
  }
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class MiniText extends MiniNode {
  constructor(text, doc) {
    super(doc);
    this.nodeType = 3;
    this._text = String(text ?? '');
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v ?? ''); }
  serialize() { return encodeEntities(this._text); }
}

class MiniFragment extends MiniNode {
  constructor(doc) {
    super(doc);
    this.nodeType = 11;
  }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) {
    this.replaceChildren();
    if (v !== '' && v != null) this.appendChild(new MiniText(String(v), this.ownerDocument));
  }
  get innerHTML() { return this.childNodes.map((c) => c.serialize()).join(''); }
  set innerHTML(html) {
    this.replaceChildren();
    parseHtmlInto(String(html ?? ''), this, this.ownerDocument);
  }
  querySelector(sel) { return queryAll(this, sel, true)[0] || null; }
  querySelectorAll(sel) { return queryAll(this, sel, false); }
}

class MiniElement extends MiniNode {
  constructor(tagName, doc) {
    super(doc);
    this.nodeType = 1;
    this.tagName = String(tagName || 'DIV').toUpperCase();
    this._attrs = new Map();
    this._listeners = new Map();
    this.style = {
      setProperty(k, v) { this[k] = String(v ?? ''); },
      getPropertyValue(k) { return this[k] || ''; },
      removeProperty(k) { delete this[k]; }
    };
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.clientWidth = 960;
    this.scrollWidth = 960;
    this.offsetWidth = 240;
    this.offsetHeight = 120;
    this.offsetLeft = 0;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this._value = undefined;
    this._checked = undefined;
    this.open = false;
    if (this.tagName === 'TEMPLATE') {
      this.content = new MiniFragment(doc);
    }
    const self = this;
    this.dataset = new Proxy({}, {
      get(_, prop) {
        if (typeof prop !== 'string') return undefined;
        const val = self._attrs.get('data-' + toKebab(prop));
        return val === undefined ? undefined : val;
      },
      set(_, prop, val) {
        self.setAttribute('data-' + toKebab(String(prop)), String(val));
        return true;
      },
      deleteProperty(_, prop) {
        self.removeAttribute('data-' + toKebab(String(prop)));
        return true;
      },
      ownKeys() {
        const keys = [];
        for (const k of self._attrs.keys()) {
          if (k.startsWith('data-')) keys.push(toCamel(k.slice(5)));
        }
        return keys;
      },
      getOwnPropertyDescriptor(_, prop) {
        if (typeof prop === 'string' && self._attrs.has('data-' + toKebab(prop))) {
          return { enumerable: true, configurable: true, value: self._attrs.get('data-' + toKebab(prop)) };
        }
        return undefined;
      }
    });
    this.classList = {
      _set() { return new Set((self.className || '').split(/\s+/).filter(Boolean)); },
      _write(s) { self.className = [...s].join(' '); },
      add(...names) { const s = this._set(); names.forEach((n) => n && s.add(n)); this._write(s); },
      remove(...names) { const s = this._set(); names.forEach((n) => s.delete(n)); this._write(s); },
      contains(n) { return this._set().has(n); },
      toggle(n, force) {
        const s = this._set();
        const on = force !== undefined ? Boolean(force) : !s.has(n);
        if (on) s.add(n); else s.delete(n);
        this._write(s);
        return on;
      }
    };
  }
  get id() { return this._attrs.get('id') || ''; }
  set id(v) { if (v === '' || v == null) this.removeAttribute('id'); else this.setAttribute('id', String(v)); }
  get className() { return this._attrs.get('class') || ''; }
  set className(v) { if (!v) this.removeAttribute('class'); else this.setAttribute('class', String(v)); }
  get hidden() { return this._attrs.has('hidden'); }
  set hidden(v) { if (v) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
  get disabled() { return this._attrs.has('disabled'); }
  set disabled(v) { if (v) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
  get checked() {
    return this._checked !== undefined ? this._checked : this._attrs.has('checked');
  }
  set checked(v) { this._checked = Boolean(v); }
  get options() {
    return this.tagName === 'SELECT' ? queryAll(this, 'option', false) : [];
  }
  get value() {
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'SELECT') {
      const opts = this.options;
      const sel = opts.find((o) => o._attrs.has('selected')) || opts[0];
      return sel ? (sel._attrs.has('value') ? sel._attrs.get('value') : sel.textContent) : '';
    }
    if (this.tagName === 'OPTION') {
      return this._attrs.has('value') ? this._attrs.get('value') : this.textContent;
    }
    return this._attrs.get('value') || '';
  }
  set value(v) {
    this._value = String(v ?? '');
  }
  get placeholder() { return this._attrs.get('placeholder') || ''; }
  set placeholder(v) { this.setAttribute('placeholder', String(v ?? '')); }
  get title() { return this._attrs.get('title') || ''; }
  set title(v) { this.setAttribute('title', String(v ?? '')); }
  get href() { return this._attrs.get('href') || ''; }
  set href(v) { this.setAttribute('href', String(v ?? '')); }

  getAttribute(name) {
    const k = String(name).toLowerCase();
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  hasAttribute(name) { return this._attrs.has(String(name).toLowerCase()); }
  setAttribute(name, val) {
    const k = String(name).toLowerCase();
    const s = String(val ?? '');
    this._attrs.set(k, s);
    if (k === 'open') this.open = true;
    if (k === 'value' && this._value === undefined) this._value = s;
  }
  removeAttribute(name) {
    const k = String(name).toLowerCase();
    this._attrs.delete(k);
    if (k === 'open') this.open = false;
  }
  get textContent() {
    if (this.tagName === 'TEMPLATE') return this.content.textContent;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.replaceChildren();
    if (v !== '' && v != null) this.appendChild(new MiniText(String(v), this.ownerDocument));
  }
  get innerHTML() {
    if (this.tagName === 'TEMPLATE') return this.content.innerHTML;
    return this.childNodes.map((c) => c.serialize()).join('');
  }
  set innerHTML(html) {
    if (this.tagName === 'TEMPLATE') {
      this.content.innerHTML = html;
      return;
    }
    this.replaceChildren();
    parseHtmlInto(String(html ?? ''), this, this.ownerDocument);
  }
  serialize() {
    const tag = this.tagName.toLowerCase();
    let attrs = '';
    for (const [k, v] of this._attrs.entries()) {
      attrs += v === '' ? ` ${k}` : ` ${k}="${encodeEntities(v)}"`;
    }
    if (VOID_TAGS.has(tag)) return `<${tag}${attrs}>`;
    return `<${tag}${attrs}>${this.innerHTML}</${tag}>`;
  }
  querySelector(sel) { return queryAll(this, sel, true)[0] || null; }
  querySelectorAll(sel) { return queryAll(this, sel, false); }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelectorGroup(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
    if (typeof this.onfocus === 'function') this.onfocus({ target: this, currentTarget: this });
  }
  blur() {
    if (typeof this.onblur === 'function') this.onblur({ target: this, currentTarget: this });
  }
  select() {}
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 960, bottom: 400, width: 960, height: 400 }; }
  getContext() { return null; }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this._listeners.get(type);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  dispatchEvent(ev) {
    const e = Object.assign({
      target: this, currentTarget: this, detail: 1,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._stopped = true; }
    }, ev);
    let cur = this;
    while (cur && !e._stopped) {
      e.currentTarget = cur;
      const prop = 'on' + e.type;
      if (typeof cur[prop] === 'function') cur[prop](e);
      const list = cur._listeners && cur._listeners.get(e.type);
      if (list) for (const fn of list.slice()) fn.call(cur, e);
      cur = e.bubbles === false ? null : cur.parentNode;
    }
    return !e.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', bubbles: true });
  }
}

function parseAttrs(rawAttrs, el) {
  const re = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(rawAttrs))) {
    const name = m[1];
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    el.setAttribute(name, decodeEntities(val));
  }
}

function parseHtmlInto(html, rootNode, doc) {
  const stack = [rootNode];
  const tokenRe = /<!--[\s\S]*?-->|<\/([A-Za-z0-9-]+)\s*>|<([A-Za-z0-9-]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(html))) {
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const el = new MiniElement(tag, doc);
      if (m[3]) parseAttrs(m[3], el);
      stack[stack.length - 1].appendChild(el);
      if (!m[4] && !VOID_TAGS.has(tag)) {
        stack.push(el.tagName === 'TEMPLATE' ? el.content : el);
      }
    } else if (m[5]) {
      stack[stack.length - 1].appendChild(new MiniText(decodeEntities(m[5]), doc));
    }
  }
}

function splitTopComma(sel) {
  const out = [];
  let depth = 0, cur = '', quote = '';
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) {
      cur += ch;
      if (ch === quote && sel[i - 1] !== '\\') quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '[' || ch === '(') {
      depth++;
      cur += ch;
    } else if (ch === ']' || ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function splitDescendantParts(singleSel) {
  const parts = [];
  let depth = 0, cur = '', quote = '';
  for (let i = 0; i < singleSel.length; i++) {
    const ch = singleSel[i];
    if (quote) {
      cur += ch;
      if (ch === quote && singleSel[i - 1] !== '\\') quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '[' || ch === '(') {
      depth++;
      cur += ch;
    } else if (ch === ']' || ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (/\s/.test(ch) && depth === 0) {
      if (cur) { parts.push(cur); cur = ''; }
    } else if (ch === '>' && depth === 0) {
      if (cur) { parts.push(cur); cur = ''; }
      parts.push('>');
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

function matchesCompound(el, compound) {
  if (!el || el.nodeType !== 1) return false;
  let rest = compound;
  // :not(...)
  const nots = [];
  rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner) => {
    nots.push(inner);
    return '';
  });
  for (const n of nots) {
    if (matchesCompound(el, n)) return false;
  }
  // [attr...]
  const attrs = [];
  rest = rest.replace(/\[([A-Za-z0-9_:-]+)(?:([~|^$*]?=)(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\]]*)))?\]/g,
    (_, name, op, v1, v2, v3) => {
      const val = (v1 !== undefined ? v1 : (v2 !== undefined ? v2 : (v3 || ''))).replace(/\\(["'\\])/g, '$1');
      attrs.push({ name: name.toLowerCase(), op, val });
      return '';
    });
  for (const a of attrs) {
    const has = el._attrs.has(a.name);
    if (!a.op) {
      if (!has) return false;
    } else {
      if (!has) return false;
      const cur = el._attrs.get(a.name);
      if (a.op === '=' && cur !== a.val) return false;
      if (a.op === '^=' && !cur.startsWith(a.val)) return false;
      if (a.op === '$=' && !cur.endsWith(a.val)) return false;
      if (a.op === '*=' && !cur.includes(a.val)) return false;
    }
  }
  // #id and .class and tag
  let tag = '';
  const ids = [], classes = [];
  const tokRe = /^([A-Za-z0-9*-]+)|#([A-Za-z0-9_:-]+)|\.([A-Za-z0-9_:-]+)/g;
  let m;
  while ((m = tokRe.exec(rest))) {
    if (m[1]) tag = m[1].toUpperCase();
    else if (m[2]) ids.push(m[2]);
    else if (m[3]) classes.push(m[3]);
  }
  if (tag && tag !== '*' && el.tagName !== tag) return false;
  for (const id of ids) if (el.id !== id) return false;
  if (classes.length) {
    const set = new Set((el.className || '').split(/\s+/).filter(Boolean));
    for (const c of classes) if (!set.has(c)) return false;
  }
  return true;
}

function matchesChain(el, parts) {
  let idx = parts.length - 1;
  if (!matchesCompound(el, parts[idx])) return false;
  idx--;
  let cur = el;
  while (idx >= 0) {
    if (parts[idx] === '>') {
      idx--;
      cur = cur.parentNode;
      if (!cur || cur.nodeType !== 1 || !matchesCompound(cur, parts[idx])) return false;
      idx--;
    } else {
      const target = parts[idx];
      cur = cur.parentNode;
      while (cur && cur.nodeType === 1 && !matchesCompound(cur, target)) cur = cur.parentNode;
      if (!cur || cur.nodeType !== 1) return false;
      idx--;
    }
  }
  return true;
}

function matchesSelectorGroup(el, selector) {
  const groups = splitTopComma(selector);
  return groups.some((g) => matchesChain(el, splitDescendantParts(g)));
}

function queryAll(rootNode, selector, firstOnly) {
  const groups = splitTopComma(selector).map(splitDescendantParts);
  const out = [];
  function walk(node) {
    for (const ch of node.childNodes) {
      if (ch.nodeType === 1) {
        if (groups.some((parts) => matchesChain(ch, parts))) {
          out.push(ch);
          if (firstOnly) return true;
        }
        if (walk(ch)) return true;
      }
    }
    return false;
  }
  walk(rootNode);
  return out;
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    _map: map
  };
}

async function createAppEnv(opts = {}) {
  const fixedToday = opts.today || '2030-01-24';
  const localStorage = opts.localStorage || makeMemoryStorage();
  const toasts = [];
  const doc = {
    nodeType: 9,
    hidden: false,
    activeElement: null,
    _listeners: new Map(),
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    },
    removeEventListener() {},
    createElement(tag) { return new MiniElement(tag, doc); },
    getElementById(id) { return queryAll(doc.body, '#' + id, true)[0] || null; },
    querySelector(sel) { return queryAll(doc.body, sel, true)[0] || null; },
    querySelectorAll(sel) { return queryAll(doc.body, sel, false); }
  };
  doc.ownerDocument = doc;
  doc.body = new MiniElement('body', doc);
  const view = new MiniElement('main', doc);
  view.id = 'view';
  const toastEl = new MiniElement('div', doc);
  toastEl.id = 'toast';
  Object.defineProperty(toastEl, 'textContent', {
    get() { return this._toastText || ''; },
    set(v) { this._toastText = String(v ?? ''); toasts.push(this._toastText); }
  });
  const chartTip = new MiniElement('div', doc);
  chartTip.id = 'chart-tip';
  chartTip.hidden = true;
  doc.body.appendChild(view);
  doc.body.appendChild(toastEl);
  doc.body.appendChild(chartTip);

  const fixedMs = Date.parse(fixedToday + 'T12:00:00Z');
  class FixedDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(fixedMs);
      else super(...args);
    }
    static now() { return fixedMs; }
  }

  const win = {
    console,
    Date: FixedDate,
    Math, JSON, Object, Array, String, Number, Boolean, RegExp, Map, Set, Promise, Error, TypeError,
    parseFloat, parseInt, isFinite, isNaN, encodeURIComponent, decodeURIComponent,
    Uint8Array,
    crypto: { getRandomValues: (arr) => crypto.randomFillSync(arr) },
    AbortController,
    performance: { now: () => 0 },
    innerWidth: 1280,
    innerHeight: 800,
    isSecureContext: false,
    navigator: {},
    location: { hash: '#/intake' },
    history: { replaceState() {} },
    localStorage,
    document: doc,
    confirm: opts.confirm || (() => true),
    prompt: opts.prompt || (() => ''),
    alert() {},
    scrollTo() {},
    scrollBy() {},
    getComputedStyle: () => ({ fontFamily: 'sans-serif' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: opts.fetch || (async () => { throw new Error('offline'); })
  };
  win.window = win;
  win.globalThis = win;
  vm.createContext(win);

  const modules = [
    'core', 'storage', 'store', 'dairyplan', 'ui', 'charts',
    'views-common', 'views-dairyplan', 'views-intake', 'views-home', 'views-analytics', 'views-compare'
  ];
  for (const name of modules) {
    vm.runInContext(readStatic(name), win, { filename: name + '.js' });
  }
  await win.Store.ready;
  win.UI.todayIso = () => fixedToday;
  const identity = opts.identity || { dbId: 'db-test', epoch: '1', rev: 10 };
  Object.assign(win.Store.state, {
    dbId: identity.dbId,
    epoch: String(identity.epoch),
    rev: identity.rev,
    user: 'Зоотехник',
    info: { dbId: identity.dbId, epoch: String(identity.epoch), version: win.Store.NEED_SERVER, kepler: true, pilotReceiver: true }
  });
  return { win, doc, view, toasts, localStorage };
}

function normText(str) {
  return String(str || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseRuFloat(str) {
  if (str == null) return null;
  const m = String(str).replace(/\u00A0/g, ' ').replace(/−/g, '-').match(/-?\d+(?:[.,]\d+)?/);
  return m ? Number(m[0].replace(',', '.')) : null;
}

/* ---------- Извлечение показателей со всех 6 реальных экранов для заданной (date, group) ---------- */
async function collectAllScreensForRow(env, date, group, recId) {
  const { win, view } = env;
  const { Store: S, Views: V } = win;

  // 1. Суточная ведомость + 2. Последние записи под ней
  V.setIntakeMode('sheet');
  V._.setWorkDate('intake', date);
  V.viewIntake();
  await win.DairyPlan.refresh();
  if (V.refreshDairyPlanIntake) V.refreshDairyPlanIntake();

  let sheetFe = null, sheetDmi = null, sheetInputFed = null, sheetInputMilk = null, sheetText = '';
  for (const tr of view.querySelectorAll('#is-card tr[data-is-row]')) {
    const grpName = normText(tr.querySelector('.is-grp-cell b')?.textContent);
    if (grpName === group) {
      const fedInp = tr.querySelector('input[data-is-field="fed"]');
      const milkInp = tr.querySelector('input[data-is-field="milk"]');
      sheetInputFed = parseRuFloat(fedInp?.value);
      sheetInputMilk = milkInp && milkInp.value !== '' ? parseRuFloat(milkInp.value) : null;
      const dmiCell = tr.querySelector('.is-cell-dmi');
      sheetText = normText(dmiCell?.textContent);
      const bEl = dmiCell?.querySelector('b');
      sheetDmi = bEl ? parseRuFloat(bEl.textContent) : null;
      const feMatch = sheetText.match(/FE\s+(\d+[.,]\d+)/);
      sheetFe = feMatch ? Number(feMatch[1].replace(',', '.')) : null;
    }
  }

  let recentFe = null, recentDmi = null, recentText = '';
  for (const tr of view.querySelectorAll('#i-list-card tbody tr')) {
    const tds = tr.querySelectorAll('td');
    if (tds.length >= 6 && normText(tds[0].textContent) === win.TMR.ruDate(date) && normText(tds[1].textContent) === group) {
      recentText = normText(tds[5].textContent);
      const tagEl = tds[5].querySelector('.tag');
      recentDmi = tagEl ? parseRuFloat(tagEl.textContent) : null;
      const feMatch = recentText.match(/FE\s+(\d+[.,]\d+)/);
      recentFe = feMatch ? Number(feMatch[1].replace(',', '.')) : null;
      recentText += ' | fedCol: ' + normText(tds[3].textContent);
    }
  }

  // 3. Одиночный ввод (открытие сохранённой строки на правку)
  V._.pendingEdit = { kind: 'intake', id: recId };
  V.viewIntake();
  await win.DairyPlan.refresh();
  if (V.refreshDairyPlanIntake) V.refreshDairyPlanIntake();
  const singleFedInp = view.querySelector('input[data-i="fed"]');
  const singleMilkInp = view.querySelector('input[data-i="milk"]');
  const singleInputFed = parseRuFloat(singleFedInp?.value);
  const singleInputMilk = singleMilkInp && singleMilkInp.value !== '' ? parseRuFloat(singleMilkInp.value) : null;
  const liveBox = view.querySelector('#i-live');
  const liveText = normText(liveBox?.textContent);
  let singleDmi = null, singleFe = null;
  for (const rowEl of liveBox ? liveBox.querySelectorAll('.live-row') : []) {
    const txt = normText(rowEl.textContent);
    if (txt.startsWith('Потребление СВ')) {
      const m = txt.match(/([0-9]+[.,][0-9]+)\s*кг на голову/);
      singleDmi = m ? Number(m[1].replace(',', '.')) : null;
    }
    if (txt.startsWith('Надой / конверсия (FE)')) {
      const m = txt.match(/FE\s+([0-9]+[.,][0-9]+)/);
      singleFe = m ? Number(m[1].replace(',', '.')) : null;
    }
  }

  // 4. Журнал (история потребления)
  V.setHistoryTab('intake');
  V.viewHistory();
  await win.DairyPlan.refresh();
  if (V.refreshDairyPlanJournal) V.refreshDairyPlanJournal();
  let journalFe = null, journalDmi = null, journalText = '';
  for (const tr of view.querySelectorAll('#h-tbody tr')) {
    const tds = tr.querySelectorAll('td');
    if (tds.length >= 6 && normText(tds[0].textContent) === win.TMR.ruDate(date) && normText(tds[1].textContent) === group) {
      journalText = normText(tds[5].textContent);
      const tagEl = tds[5].querySelector('.tag');
      journalDmi = tagEl ? parseRuFloat(tagEl.textContent) : null;
      const feMatch = journalText.match(/FE\s+(\d+[.,]\d+)/);
      journalFe = feMatch ? Number(feMatch[1].replace(',', '.')) : null;
    }
  }

  // 5. Карточка группы (viewTrends + groupPicture)
  V.setTrendGroup(group);
  V.viewTrends();
  await win.DairyPlan.refresh();
  V.viewTrends();
  let cardDmi = null, cardFe = null, cardText = '';
  for (const tile of view.querySelectorAll('#grp-sec-chain .tile')) {
    const tName = normText(tile.querySelector('.tile-t')?.textContent);
    const tDate = tile.getAttribute('data-intake-date');
    if (tName === 'Потребление' && (!tDate || tDate === date)) {
      cardText = normText(tile.textContent);
      const bTxt = normText(tile.querySelector('b')?.textContent);
      const dmM = bTxt.match(/([0-9]+[.,][0-9]+)\s*кг СВ/);
      cardDmi = dmM ? Number(dmM[1].replace(',', '.')) : null;
      const feM = cardText.match(/FE\s+([0-9]+[.,][0-9]+)/);
      cardFe = feM ? Number(feM[1].replace(',', '.')) : null;
    }
  }

  // 6. Сравнение групп (метрики fe и dmi через реальные элементы управления экрана)
  const allGroupsMap = {};
  S.settings().groups.concat([group]).forEach((g, idx) => { if (g && !(g in allGroupsMap)) allGroupsMap[g] = idx; });
  S.LS.set('tmr.compare', { metric: 'fe', preset: 'all', groups: allGroupsMap, avg: false });
  V.resetEditState();
  V.viewCompare();
  await win.DairyPlan.refresh();
  const switchCompareMetric = (metricId) => {
    const sel = view.querySelector('#cmp-metric');
    if (sel && sel.value !== metricId) {
      sel.value = metricId;
      if (typeof sel.onchange === 'function') sel.onchange({ target: sel });
      else sel.dispatchEvent({ type: 'change', bubbles: true });
    } else {
      V.viewCompare();
    }
  };
  switchCompareMetric('fe');
  let compareFe = null;
  for (const tr of view.querySelectorAll('#cmp-tbl tbody tr')) {
    if (tr.getAttribute('data-key') === group) {
      const dayTd = tr.querySelector('td[data-day="' + date + '"]') || tr.querySelector('td.cmp-first');
      const valTxt = normText(dayTd?.textContent);
      compareFe = !dayTd || valTxt === '—' ? null : parseRuFloat(valTxt);
    }
  }
  switchCompareMetric('dmi');
  let compareDmi = null, compareCardFe = null;
  for (const tr of view.querySelectorAll('#cmp-tbl tbody tr')) {
    if (tr.getAttribute('data-key') === group) {
      const dayTd = tr.querySelector('td[data-day="' + date + '"]') || tr.querySelector('td.cmp-first');
      const valTxt = normText(dayTd?.textContent);
      compareDmi = !dayTd || valTxt === '—' ? null : parseRuFloat(valTxt);
      const cellBtn = dayTd ? dayTd.querySelector('button.cmp-cell') : null;
      if (cellBtn) {
        cellBtn.click();
        const cardFeTxt = normText(view.querySelector('#cmp-card .cmp-day-fe')?.textContent);
        const feM = cardFeTxt.match(/FE\s+([0-9]+[.,][0-9]+)/);
        compareCardFe = feM ? Number(feM[1].replace(',', '.')) : null;
      }
    }
  }

  // Дополнительно: Главная (лента «Последние записи»)
  V.viewHome();
  await win.DairyPlan.refresh();
  V.viewHome();
  let homeFe = undefined;
  for (const itemEl of view.querySelectorAll('a.item')) {
    const titleTxt = normText(itemEl.querySelector('.item-title')?.textContent);
    const metaTxt = normText(itemEl.querySelector('.item-meta')?.textContent);
    if (titleTxt === group && metaTxt.includes(win.TMR.ruDate(date) + ' · Потребление')) {
      const feM = metaTxt.match(/FE\s+([0-9]+[.,][0-9]+)/);
      homeFe = feM ? Number(feM[1].replace(',', '.')) : null;
    }
  }

  const calc = S.intakeCalcOf(S.getRec(recId), win.UI.todayIso());
  return {
    storeFe: calc && win.TMR.isNum(calc.fe) ? Number(calc.fe.toFixed(2)) : null,
    storeConsumed: calc && calc.fePair ? calc.fePair[1] : (calc && win.TMR.isNum(calc.dmi) ? calc.dmi * calc.row.heads : null),
    storeDmi1: calc && win.TMR.isNum(calc.dmi) ? Number(calc.dmi.toFixed(1)) : null,
    storedFed: S.getRec(recId).data.fed,
    storedMilk: S.getRec(recId).data.milk ?? null,
    sheet: { fe: sheetFe, dmi: sheetDmi, inputFed: sheetInputFed, inputMilk: sheetInputMilk, text: sheetText },
    recent: { fe: recentFe, dmi: recentDmi, text: recentText },
    single: { fe: singleFe, dmi: singleDmi, inputFed: singleInputFed, inputMilk: singleInputMilk, text: liveText },
    journal: { fe: journalFe, dmi: journalDmi, text: journalText },
    card: { fe: cardFe, dmi: cardDmi, text: cardText },
    compare: { fe: compareFe, dmi: compareDmi, cardFe: compareCardFe, homeFe }
  };
}

/* ---------- Режим моста для Python-теста test_fe_2315.py ---------- */
if (process.argv.includes('--bridge')) {
  (async () => {
    const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (payload.mode === 'warehouse') {
      const T = require(path.join(STATIC_DIR, 'core.js'));
      const out = {};
      for (const name of payload.names) out[name] = T.isKeplerWarehouseName(name);
      process.stdout.write(JSON.stringify(out));
      return;
    }
    if (payload.mode === 'kepler_day') {
      const T = require(path.join(STATIC_DIR, 'core.js'));
      const built = T.buildKeplerDayData(payload.raw, payload.settings || {}, []);
      const issue = T.keplerDayIssue(payload.raw, payload.settings || {}, []);
      process.stdout.write(JSON.stringify({ built, issue }));
      return;
    }
    const { records, projection, today } = payload;
    const env = await createAppEnv({
      today,
      identity: { dbId: projection.dbId, epoch: projection.epoch, rev: projection.rev }
    });
    const { Store: S, DairyPlan } = env.win;
    for (const r of records) S.state.recs[r.id] = r;
    S.api = async (url) => {
      if (url.startsWith('/api/dairyplan/days')) return projection;
      throw new Error('Unexpected API call: ' + url);
    };
    await DairyPlan.refresh();
    const intakes = records.filter((r) => r.kind === 'intake' && !r.deleted);
    const results = [];
    for (const rec of intakes) {
      const screens = await collectAllScreensForRow(env, rec.data.date, rec.data.group, rec.id);
      results.push({ id: rec.id, date: rec.data.date, group: rec.data.group, ...screens });
    }
    process.stdout.write(JSON.stringify(results));
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
} else {
  /* ---------- Автономные тесты node:test ---------- */

  test('V04: паритет FE и расхода СВ на всех 6 экранах (600→1500 даёт FE 1,35; unknown — нет FE; сырой вес и ручной надой сохранены; предв. подписи при правке)', async () => {
    const date = '2030-01-19', today = '2030-01-24';
    for (const milkMode of ['manual', 'auto']) {
      const env = await createAppEnv({ today, identity: { dbId: 'db1', epoch: '1', rev: 8 } });
      const { win, view } = env;
      const { Store: S, DairyPlan, TMR: T, Views: V } = win;
      const st = T.defaults();
      st.groups = ['Коррекция', 'Неизвестный', 'Штатный'];
      st.groupTypes = { 'Коррекция': 'lact', 'Неизвестный': 'lact', 'Штатный': 'lact' };
      st.mixers = ['M'];
      st.mixerSpecs = { M: { maxKg: 6000 } };
      S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };

      const mkRec = (id, group, fed, ref) => ({
        id, rev: 7, kind: 'intake',
        data: { date, group, heads: 50, fed, dm: 50, ref, ...(milkMode === 'manual' ? { milk: 20 } : {}) }
      });
      S.state.recs.i1 = mkRec('i1', 'Коррекция', 600, 15);
      S.state.recs.i2 = mkRec('i2', 'Неизвестный', 1800, 200);
      S.state.recs.i3 = mkRec('i3', 'Штатный', 1500, 15);
      S.state.recs['kp_' + date] = {
        id: 'kp_' + date, rev: 7, kind: 'kepler_day',
        data: {
          date, groups: [],
          batches: [
            { pid: 'p1', mx: 'M', loadKg: 1500, unlKg: 600, effUnlKg: 600, t1: '08:00', grps: [{ g: 'Коррекция', rawKg: 600, effKg: 600, planKg: 1500, est: false, t: '08:00' }] },
            { pid: 'p2', mx: 'M', loadKg: 7000, unlKg: 1800, effUnlKg: 1800, t1: '09:00', grps: [{ g: 'Неизвестный', rawKg: 1800, effKg: 1800, planKg: 1800, est: false, t: '09:00' }] },
            { pid: 'p3', mx: 'M', loadKg: 1500, unlKg: 1500, effUnlKg: 1500, t1: '10:00', grps: [{ g: 'Штатный', rawKg: 1500, effKg: 1500, planKg: 1500, est: false, t: '10:00' }] }
          ]
        }
      };

      const dpDays = ['Коррекция', 'Неизвестный', 'Штатный'].map((g, idx) => ({
        date, group: g, complete: true, kg: 1000, heads: 50,
        source: milkMode === 'manual' ? 'manual' : 'dairyplan',
        manualMilk: milkMode === 'manual' ? 20 : null,
        autoMilk: 20, intakeId: 'i' + (idx + 1), intakeRev: 7
      }));
      S.api = async () => ({
        ok: true, dbId: 'db1', epoch: '1', rev: 8, mode: 'live', fresh: true,
        paused: false, reason: null, ttlSeconds: 60, config: { version: 1, offset: '+07:00', dayStart: '04:00' }, days: dpDays
      });
      await DairyPlan.refresh();

      // 1) 600 -> 1500: расход СВ = 742,5 кг (14.85 кг/гол -> (14.85).toFixed(1) === '14.8'), FE = 1,35 на всех 6 экранах
      const loadRes = await collectAllScreensForRow(env, date, 'Коррекция', 'i1');
      assert.equal(loadRes.storeConsumed, 742.5);
      assert.equal(loadRes.storeFe, 1.35);
      for (const screenName of ['sheet', 'recent', 'single', 'journal', 'card', 'compare']) {
        assert.equal(loadRes[screenName].fe, 1.35, `${milkMode} / ${screenName} FE`);
        assert.equal(loadRes[screenName].dmi, Number((14.85).toFixed(1)), `${milkMode} / ${screenName} DMI`);
      }
      assert.equal(loadRes.compare.cardFe, 1.35, `${milkMode} / compare day card FE`);
      assert.equal(loadRes.compare.homeFe, 1.35, `${milkMode} / home recent FE`);
      // Введённый вес 600 и ручной надой 20 не затёрты, есть явная подпись скорректированного и сырого веса
      assert.equal(loadRes.storedFed, 600);
      assert.equal(loadRes.sheet.inputFed, 600);
      assert.equal(loadRes.single.inputFed, 600);
      if (milkMode === 'manual') {
        assert.equal(loadRes.storedMilk, 20);
        assert.equal(loadRes.sheet.inputMilk, 20);
        assert.equal(loadRes.single.inputMilk, 20);
      }
      assert.match(loadRes.sheet.text, /скорр\.\s*1\s*500\s*кг\s*·\s*введ\.\s*600/);
      assert.match(loadRes.recent.text, /скорр\. Kepler · введ\. 600/);
      assert.match(loadRes.single.text, /Расчёт сохранённой записи/);
      assert.match(loadRes.single.text, /Расчётная раздача \(скорр\. Kepler\).*1 500 кг/);
      assert.match(loadRes.single.text, /Введено в форме \(сырой вес\).*600 кг/);

      // 2) Неизвестный вес (7000 > предела): FE отсутствует везде, сырой вес 1800 сохранён
      const unkRes = await collectAllScreensForRow(env, date, 'Неизвестный', 'i2');
      assert.equal(unkRes.storeFe, null);
      assert.equal(unkRes.compare.cardFe, null, `${milkMode} / unknown compare day card FE`);
      assert.equal(unkRes.compare.homeFe, null, `${milkMode} / unknown home recent FE`);
      for (const screenName of ['sheet', 'recent', 'single', 'journal', 'card', 'compare']) {
        assert.equal(unkRes[screenName].fe, null, `${milkMode} / ${screenName} unknown FE must be null`);
        assert.equal(unkRes[screenName].dmi, null, `${milkMode} / ${screenName} unknown DMI must be null`);
      }
      assert.equal(unkRes.sheet.inputFed, 1800);
      assert.equal(unkRes.single.inputFed, 1800);
      assert.match(unkRes.single.text, /FE нет — Вес раздачи группы по Kepler неизвестен/);

      // 3) Во время редактирования несохранённой правки: явная подпись «предв.» / «Предварительный расчёт»
      if (milkMode === 'manual') {
        V._.pendingEdit = { kind: 'intake', id: 'i1' };
        V.viewIntake();
        const refInp = view.querySelector('input[data-i="ref"]');
        refInp.value = '25';
        refInp.oninput();
        const previewTxt = normText(view.querySelector('#i-live').textContent);
        assert.match(previewTxt, /Предварительный расчёт \(запись ещё не сохранена\)/);
        assert.match(previewTxt, /Предв\. FE 1,36/);

        // При правке строки с неизвестным весом даже во время редактирования ложный FE не появляется
        V.resetEditState();
        V._.pendingEdit = { kind: 'intake', id: 'i2' };
        V.viewIntake();
        const refInp2 = view.querySelector('input[data-i="ref"]');
        refInp2.value = '100';
        refInp2.oninput();
        const unkPreviewTxt = normText(view.querySelector('#i-live').textContent);
        assert.match(unkPreviewTxt, /Предварительный расчёт/);
        assert.doesNotMatch(unkPreviewTxt, /Предв\. FE\s+\d/);
        assert.match(unkPreviewTxt, /FE нет — Вес раздачи группы по Kepler неизвестен/);
      }
    }
  });

  test('V11: черновик ведомости не теряет fed/heads при росте ревизии (отложенный ответ и чужая правка), даёт разрешить расхождение и игнорирует чужую базу', async () => {
    const date = '2026-12-25';
    const ls = makeMemoryStorage();

    // Сценарий 1: та же ревизия (10 === 10) — 4200 переносится сразу
    {
      const env = await createAppEnv({ today: date, localStorage: ls, identity: { dbId: 'A', epoch: '1', rev: 10 } });
      const { Store: S, Views: V, TMR: T } = env.win;
      const st = T.defaults();
      st.groups = ['A'];
      S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
      const fresh = { date, group: 'A', heads: 100, fed: 4000, dm: 50, ref: 150 };
      S.state.recs.i = { id: 'i', kind: 'intake', rev: 10, updatedAt: 'same', data: fresh };
      S.writeIntakeDraft('sheet', {
        date,
        rows: [{ ...fresh, existingId: 'i', fed: 4200, baseRev: 10, baseUpdatedAt: 'same', dirtyFields: { fed: true } }]
      }, S.intakeBase());

      V.setIntakeMode('sheet');
      V._.setWorkDate('intake', date);
      V.viewIntake();
      assert.equal(env.view.querySelector('input[data-is-field="fed"]').value, '4200');
      assert.ok(env.view.querySelector('#is-draft-banner'));
      assert.equal(env.view.querySelector('#is-draft-conflicts'), null);
    }

    // Сценарий 2: ревизия выросла 10 -> 11 при той же метке времени (отложенный ответ) — ввод 4200 и 105 гол. не теряются
    const ls2 = makeMemoryStorage();
    {
      const env = await createAppEnv({ today: date, localStorage: ls2, identity: { dbId: 'A', epoch: '1', rev: 11 } });
      const { Store: S, Views: V, TMR: T } = env.win;
      const st = T.defaults();
      st.groups = ['A'];
      S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
      const fresh = { date, group: 'A', heads: 100, fed: 4000, dm: 50, ref: 150 };
      S.state.recs.i = { id: 'i', kind: 'intake', rev: 11, updatedAt: 'same', data: fresh };
      S.writeIntakeDraft('sheet', {
        date,
        rows: [{ ...fresh, existingId: 'i', heads: 105, headsEdited: true, fed: 4200, fedEdited: true, baseRev: 10, baseUpdatedAt: 'same', dirtyFields: { fed: true, heads: true } }]
      }, S.intakeBase());

      V.setIntakeMode('sheet');
      V._.setWorkDate('intake', date);
      V.viewIntake();

      // Обманчивый баннер «Восстановлен черновик» не показан, показан блок расхождений с обеими величинами
      assert.equal(env.view.querySelector('#is-draft-banner'), null);
      const cfBox = env.view.querySelector('#is-draft-conflicts');
      assert.ok(cfBox, 'Должен отображаться блок расхождений черновика');
      const cfTxt = normText(cfBox.textContent);
      assert.match(cfTxt, /в черновике 4200.*в базе 4000/);
      assert.match(cfTxt, /в черновике 105.*в базе 100/);
      assert.equal(V.isDirty(), true);

      // Попытка сохранить ведомость до решения оператора НЕ стирает черновик
      env.view.querySelector('#is-save').click();
      assert.ok(env.toasts.some((m) => m.includes('Разрешите расхождение черновика')));
      assert.ok(S.intakeDraft('sheet'), 'Черновик должен сохраниться до решения оператора');

      // Переоткрытие вкладки (F5) сохраняет расхождение черновика
      const envReload = await createAppEnv({ today: date, localStorage: ls2, identity: { dbId: 'A', epoch: '1', rev: 11 } });
      envReload.win.Store.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
      envReload.win.Store.state.recs.i = { id: 'i', kind: 'intake', rev: 11, updatedAt: 'same', data: fresh };
      envReload.win.Views.setIntakeMode('sheet');
      envReload.win.Views._.setWorkDate('intake', date);
      envReload.win.Views.viewIntake();
      assert.ok(envReload.view.querySelector('#is-draft-conflicts'));

      // Оператор выбирает «взять из черновика» для fed (4200) и «оставить из базы» для heads (100)
      envReload.view.querySelector('[data-draft-pick="draft"][data-draft-fk="fed"]').click();
      envReload.view.querySelector('[data-draft-pick="server"][data-draft-fk="heads"]').click();
      assert.equal(envReload.view.querySelector('#is-draft-conflicts'), null);
      assert.equal(envReload.view.querySelector('input[data-is-field="fed"]').value, '4200');
      assert.equal(envReload.view.querySelector('input[data-is-field="heads"]').value, '100');

      // Теперь сохранение штатно записывает 4200 с baseRev=11 и fedManual=true
      envReload.view.querySelector('#is-save').click();
      const saved = envReload.win.Store.getRec('i');
      assert.equal(saved.data.fed, 4200);
      assert.equal(saved.data.fedManual, true);
      assert.equal(saved.data.heads, 100);
      assert.equal(envReload.win.Store.intakeDraft('sheet'), null);
    }

    // Сценарий 3: чужая правка (4100 в базе, 4200 в черновике) и черновик другой базы
    {
      const lsOther = makeMemoryStorage();
      let env = await createAppEnv({ today: date, localStorage: lsOther, identity: { dbId: 'db-OLD', epoch: '1', rev: 5 } });
      const fresh = { date, group: 'A', heads: 100, fed: 4100, dm: 50, ref: 150 };
      env.win.Store.writeIntakeDraft('sheet', {
        date,
        rows: [{ ...fresh, fed: 9999, dirtyFields: { fed: true } }]
      }, env.win.Store.intakeBase());

      // Переключились на другую базу db-NEW: черновик db-OLD не применяется, ушёл в архив
      env = await createAppEnv({ today: date, localStorage: lsOther, identity: { dbId: 'db-NEW', epoch: '1', rev: 11 } });
      const st = env.win.TMR.defaults();
      st.groups = ['A'];
      env.win.Store.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
      env.win.Store.state.recs.i = { id: 'i', kind: 'intake', rev: 11, updatedAt: 'other-op', data: fresh };
      env.win.Views.setIntakeMode('sheet');
      env.win.Views._.setWorkDate('intake', date);
      env.win.Views.viewIntake();
      assert.equal(env.view.querySelector('input[data-is-field="fed"]').value, '4100');
      assert.equal(env.view.querySelector('#is-draft-conflicts'), null);
      assert.equal(env.win.Store.intakeDraftArchives().length, 1);
      assert.equal(env.win.Store.intakeDraftArchives()[0].draft.rows[0].fed, 9999);
    }
  });

  test('V19: оценка 900 и ручное подтверждение 1050 на доле правильной загрузки 5000/4100 не подменяются оценкой и повторной загрузкой Kepler', async () => {
    const day = '2030-02-10', today = '2030-02-11';
    const env = await createAppEnv({ today, identity: { dbId: 'db19', epoch: '1', rev: 5 } });
    const { Store: S, Views: V, TMR: T, DairyPlan } = env.win;
    const cfg = T.defaults();
    cfg.groups = ['A', 'B'];
    cfg.groupTypes = { A: 'lact', B: 'lact' };
    cfg.keplerGroups = { gA: { name: 'A', localGroup: 'A', enabled: true }, gB: { name: 'B', localGroup: 'B', enabled: true } };
    S.state.recs.settings = { id: 'settings', kind: 'settings', data: cfg, rev: 1 };
    S.state.info.pilotReceiver = false;

    const kd = {
      date: day,
      batches: [{
        pid: 'm', mx: 'M', loadKg: 5000, unlKg: 4100, effUnlKg: 5000, t1: '08:00',
        grps: [
          { gid: 'gA', g: 'A', kn: 'A', effKg: 4100, planKg: 4000, rawKg: 4100, est: false, t: '08:00' },
          { gid: 'gB', g: 'B', kn: 'B', effKg: 900, rawKg: 0, planKg: 1000, est: true, t: '08:15' }
        ]
      }]
    };
    S.state.recs['kp_' + day] = { id: 'kp_' + day, kind: 'kepler_day', data: kd, rev: 2 };

    // 1) Без явного подтверждения (просто расхождение чисел 1050 vs 900) — НЕ считается подтверждённым
    S.state.recs.iB = {
      id: 'iB', kind: 'intake', rev: 3,
      data: { date: day, group: 'B', heads: 50, dm: 50, fed: 1050, ref: 20, milk: 28 }
    };
    let unconfirmed = await collectAllScreensForRow(env, day, 'B', 'iB');
    assert.equal(unconfirmed.storeFe, null);
    assert.equal(unconfirmed.storeDmi1, 8.8);
    assert.equal(unconfirmed.sheet.fe, null);
    assert.equal(unconfirmed.journal.fe, null);
    assert.equal(unconfirmed.compare.fe, null);

    // 2) Оператор вручную подтверждает 1050 кг в суточной ведомости и сохраняет
    V.setIntakeMode('sheet');
    V._.setWorkDate('intake', day);
    V.viewIntake();
    const fedInput = env.view.querySelector('input[data-grp="B"][data-is-field="fed"]');
    fedInput.focus();
    fedInput.value = '1050';
    fedInput.oninput();

    // Повторная загрузка Kepler до и после сохранения НЕ затирает подтверждённые 1050 кг оценкой 900 кг
    const rawUnloads = {
      date: day, tier: 'A',
      items: [
        { groupId: 'gA', keplerName: 'A', fedKg: 4100, unloadCount: 1, bodies: 50, bodiesSource: 'snapshot' },
        { groupId: 'gB', keplerName: 'B', fedKg: 900, unloadCount: 1, estimatedCount: 1, estimatedKg: 900, bodies: 50, bodiesSource: 'snapshot' }
      ],
      batches: [{
        processId: 'm', mixerName: 'M', loadKg: 5000, rawUnloadedKg: 4100, unloadedKg: 5000, firstAt: '08:00',
        groupDeliveries: [
          { groupId: 'gA', keplerName: 'A', rawKg: 4100, effKg: 4100, plannedKg: 4000, estimated: false, time: '08:00' },
          { groupId: 'gB', keplerName: 'B', rawKg: 0, effKg: 900, plannedKg: 1000, estimated: true, time: '08:15' }
        ]
      }]
    };
    S.api = async (url) => {
      if (url.startsWith('/api/kepler/unloads')) return rawUnloads;
      if (url.startsWith('/api/dairyplan/days')) {
        return { ok: true, dbId: 'db19', epoch: '1', rev: S.state.rev, mode: 'shadow', fresh: true, ttlSeconds: 60, days: [] };
      }
      throw new Error('Unexpected ' + url);
    };
    await DairyPlan.refresh();

    env.view.querySelector('#is-pull').click();
    await new Promise((r) => setImmediate(r));
    assert.equal(env.view.querySelector('input[data-grp="B"][data-is-field="fed"]').value, '1050', 'Повторная загрузка не должна затирать ручной ввод');
    assert.match(normText(env.view.querySelector('#is-card').textContent), /Kepler:\s*900/);

    env.view.querySelector('#is-save').click();
    const savedRec = S.getRec('iB');
    assert.equal(savedRec.data.fed, 1050);
    assert.equal(savedRec.data.fedManual, true);
    assert.equal(savedRec.data.fedEstimated, undefined);

    // Проверяем все 6 экранов после сохранения: DMI = 10,3 (515 кг СВ), FE = 2,72
    const confirmed = await collectAllScreensForRow(env, day, 'B', 'iB');
    assert.equal(confirmed.storeConsumed, 515);
    assert.equal(confirmed.storeFe, 2.72);
    for (const screenName of ['sheet', 'recent', 'single', 'journal', 'card', 'compare']) {
      assert.equal(confirmed[screenName].dmi, 10.3, `${screenName} confirmed DMI`);
      assert.equal(confirmed[screenName].fe, 2.72, `${screenName} confirmed FE`);
    }
  });

  test('V22: длинные идентификаторы Kepler отклоняются до обрезки с понятной причиной в UI, склады согласованы', async () => {
    const day = '2026-12-29';
    const env = await createAppEnv({ today: day, identity: { dbId: 'db22', epoch: '1', rev: 3 } });
    const { Store: S, Views: V, TMR: T } = env.win;
    S.state.info.pilotReceiver = false;
    const st = T.defaults();
    st.groups = ['A', 'B'];
    S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };

    const prefix = 'D'.repeat(40);
    const badGroupRaw = {
      date: day,
      items: ['A', 'B'].map((i) => ({ groupId: prefix + i, keplerName: i, unloadCount: 1, fedKg: 1300 }))
    };
    assert.equal(T.buildKeplerDayData(badGroupRaw, st, []), null);
    assert.match(T.keplerDayIssue(badGroupRaw, st, []), /Идентификатор группы Kepler превышает 40 символов/);

    const badBatchRaw = {
      date: day,
      items: [{ groupId: 'D'.repeat(40), keplerName: 'A', unloadCount: 1, fedKg: 1300 }],
      batches: [{ processId: 'P'.repeat(81), mixerName: 'M1', loadKg: 1300, unloadedKg: 1300, groupDeliveries: [] }]
    };
    assert.equal(T.buildKeplerDayData(badBatchRaw, st, []), null);
    assert.match(T.keplerDayIssue(badBatchRaw, st, []), /Идентификатор замеса Kepler превышает 80 символов/);

    // Граничные допустимые длины 40 и 80 проходят без обрезки
    const boundaryOk = {
      date: day,
      items: [{ groupId: 'G'.repeat(40), keplerName: 'A', unloadCount: 1, fedKg: 1300 }],
      batches: [{
        processId: 'P'.repeat(80), mixerName: 'M1', loadKg: 1300, unloadedKg: 1300,
        groupDeliveries: [{ groupId: 'G'.repeat(40), keplerName: 'A', rawKg: 1300, effKg: 1300 }]
      }]
    };
    const builtOk = T.buildKeplerDayData(boundaryOk, st, []);
    assert.ok(builtOk);
    assert.equal(builtOk.groups[0].gid.length, 40);
    assert.equal(builtOk.batches[0].pid.length, 80);

    // Проверка показа понятной причины в интерфейсе при нажатии «Подтянуть раздачи из Kepler»
    S.api = async (url) => {
      if (url.startsWith('/api/kepler/unloads')) return badGroupRaw;
      throw new Error('Unexpected ' + url);
    };
    V.setIntakeMode('sheet');
    V._.setWorkDate('intake', day);
    V.viewIntake();
    env.view.querySelector('#is-pull').click();
    await new Promise((r) => setImmediate(r));
    assert.ok(env.toasts.some((m) => m.includes('Идентификатор группы Kepler превышает 40 символов')));

    // Классификация складов
    for (const wh of ['ВР Склад', 'ВР-Склад', 'Склад1', 'Комбикорм', 'Зерно', 'Шрот', 'Премикс', 'Цех (премикс)']) {
      assert.equal(T.isKeplerWarehouseName(wh), true, wh);
    }
    for (const nonWh of ['гр 2 ВР', 'Дойные 1', 'Секция 14-1', 'Зерносенаж']) {
      assert.equal(T.isKeplerWarehouseName(nonWh), false, nonWh);
    }
  });

  test('V24: подсказка в views-intake.js при редактировании строки с подтверждением DairyPlan (комментарий vs значимые поля, без блокировки)', async () => {
    const date = '2030-01-19';
    const env = await createAppEnv({ today: date, identity: { dbId: 'db24', epoch: '1', rev: 5 } });
    const { Store: S, Views: V, TMR: T, DairyPlan } = env.win;
    const st = T.defaults();
    st.groups = ['A'];
    S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
    S.state.recs.i1 = {
      id: 'i1', kind: 'intake', rev: 4,
      data: { date, group: 'A', heads: 50, fed: 1500, dm: 50, ref: 30, milk: 22, comment: 'Исходный' }
    };
    S.api = async () => ({
      ok: true, dbId: 'db24', epoch: '1', rev: 5, mode: 'live', fresh: true, paused: false, ttlSeconds: 60,
      config: { version: 1, offset: '+07:00', dayStart: '04:00' },
      days: [{ date, group: 'A', complete: true, kg: 1100, heads: 50, source: 'manual', manualMilk: 22, autoMilk: 22, intakeId: 'i1', intakeRev: 4 }]
    });
    await DairyPlan.refresh();

    // 1. Одиночный ввод: исходное состояние -> правка только комментария -> правка остатка -> сохранение не блокируется
    V._.pendingEdit = { kind: 'intake', id: 'i1' };
    V.viewIntake();
    await DairyPlan.refresh();
    V.refreshDairyPlanIntake();
    assert.equal(env.view.querySelector('[data-dp-heads-hint]')?.getAttribute('data-dp-heads-hint'), 'active');

    const commentInp = env.view.querySelector('#i-comment');
    commentInp.value = 'Только примечание';
    commentInp.oninput({ target: commentInp });
    const commentHint = env.view.querySelector('[data-dp-heads-hint]');
    assert.equal(commentHint?.getAttribute('data-dp-heads-hint'), 'comment');
    assert.match(normText(commentHint.textContent), /Изменён только комментарий.*подтверждение поголовья не снимается/);

    const refInp = env.view.querySelector('input[data-i="ref"]');
    refInp.value = '40';
    refInp.oninput();
    const resetHint = env.view.querySelector('[data-dp-heads-hint]');
    assert.equal(resetHint?.getAttribute('data-dp-heads-hint'), 'reset');
    assert.match(normText(resetHint.textContent), /Сохранение изменений значимых полей.*снимет подтверждение/);

    // 2. Суточная ведомость: при правке значимого поля появляется #is-dp-heads-warn, сохранение проходит без блокировки
    V.resetEditState();
    V.setIntakeMode('sheet');
    V._.setWorkDate('intake', date);
    V.viewIntake();
    await DairyPlan.refresh();
    V.refreshDairyPlanIntake();
    assert.equal(env.view.querySelector('#is-dp-heads-warn').hidden, true);

    const sheetRef = env.view.querySelector('input[data-grp="A"][data-is-field="ref"]');
    sheetRef.focus();
    sheetRef.value = '45';
    sheetRef.oninput();
    const sheetWarn = env.view.querySelector('#is-dp-heads-warn');
    assert.equal(sheetWarn.hidden, false);
    assert.match(normText(sheetWarn.textContent), /снимет подтверждение.*ручной надой не изменится/);

    env.view.querySelector('#is-save').click();
    assert.equal(S.getRec('i1').data.ref, 45);
    assert.equal(S.getRec('i1').data.milk, 22);

    // 3. Строка без ключа milk: пустое сохранение (#i-save без правок) не дописывает milk: null и не создаёт лишнюю ревизию;
    //    правка только комментария тоже не превращает отсутствующий milk в null;
    //    а смена типа группы (stage) в настройках переводит подсказку в 'reset' даже при правке одного комментария.
    const date2 = '2030-01-20';
    S.state.outbox = [];
    S.state.recs.i_nomilk = {
      id: 'i_nomilk', kind: 'intake', rev: 6,
      data: { date: date2, group: 'A', stage: 'lact', heads: 50, fed: 1500, dm: 50, ref: 30, refdm: null, comment: '' }
    };
    S.api = async () => ({
      ok: true, dbId: 'db24', epoch: '1', rev: 7, mode: 'live', fresh: true, paused: false, ttlSeconds: 60,
      config: { version: 1, offset: '+07:00', dayStart: '04:00' },
      days: [{ date: date2, group: 'A', complete: true, kg: 1100, heads: 50, source: 'dairyplan', autoMilk: 22, intakeId: 'i_nomilk', intakeRev: 6 }]
    });
    await DairyPlan.refresh();

    // 3a. Сохранение без правок не пушит запись и не дописывает milk: null
    V._.pendingEdit = { kind: 'intake', id: 'i_nomilk' };
    V.viewIntake();
    await DairyPlan.refresh();
    V.refreshDairyPlanIntake();
    env.toasts.length = 0;
    env.view.querySelector('#i-save').click();
    assert.equal(S.state.outbox.includes('i_nomilk'), false, 'Пустое сохранение без правок не должно пушить строку');
    assert.equal(Object.prototype.hasOwnProperty.call(S.getRec('i_nomilk').data, 'milk'), false);
    assert.ok(env.toasts.some((m) => m.includes('Изменений нет')));

    // 3b. Смена типа группы (lact -> dry) в настройках: даже при правке комментария dpHeadsEditNotice обязан показывать reset
    S.setGroupType('A', 'dry');
    V._.pendingEdit = { kind: 'intake', id: 'i_nomilk' };
    V.viewIntake();
    await DairyPlan.refresh();
    V.refreshDairyPlanIntake();
    assert.equal(env.view.querySelector('[data-dp-heads-hint]')?.getAttribute('data-dp-heads-hint'), 'reset');
    const cInp2 = env.view.querySelector('#i-comment');
    cInp2.value = 'Смена стадии + примечание';
    cInp2.oninput({ target: cInp2 });
    assert.equal(env.view.querySelector('[data-dp-heads-hint]')?.getAttribute('data-dp-heads-hint'), 'reset');

    // 3c. Возвращаем тип группы lact и сохраняем только комментарий: отсутствующий milk не превращается в null
    S.setGroupType('A', 'lact');
    V._.pendingEdit = { kind: 'intake', id: 'i_nomilk' };
    V.viewIntake();
    await DairyPlan.refresh();
    V.refreshDairyPlanIntake();
    const cInp3 = env.view.querySelector('#i-comment');
    cInp3.value = 'Чистый комментарий';
    cInp3.oninput({ target: cInp3 });
    assert.equal(env.view.querySelector('[data-dp-heads-hint]')?.getAttribute('data-dp-heads-hint'), 'comment');
    env.view.querySelector('#i-save').click();
    assert.equal(S.getRec('i_nomilk').data.comment, 'Чистый комментарий');
    assert.equal(Object.prototype.hasOwnProperty.call(S.getRec('i_nomilk').data, 'milk'), false, 'Отсутствующий milk не должен превращаться в null');
  });

  test('V07: views-intake.js сохраняет исходную ревизию kp_<date> с момента запроса (включая отсутствие, _preserveRev) и не даёт позднему ответу перетереть свежий снимок', async () => {
    const date = '2030-01-20';
    const kpDay = (n) => ({
      date, tier: 'B',
      groups: [{ gid: '1', kn: 'GrpA', g: 'A', fed: 1000 * n, n }],
      batches: Array.from({ length: n }, (_, i) => ({
        pid: 'p' + i, loadKg: 1000, unlKg: 1000, effUnlKg: 1000,
        grps: [{ gid: '1', kn: 'GrpA', g: 'A', rawKg: 1000, effKg: 1000 }]
      }))
    });
    const unloadsN = (n) => ({
      date, tier: 'B', totalUnloads: n, snapshots: {},
      items: [{ groupId: '1', keplerName: 'GrpA', fedKg: 1000 * n, unloadCount: n }],
      batches: kpDay(n).batches
    });

    // Сценарий 1: kp_<date> существовал с rev=2 на момент #is-pull, затем фоновая синхронизация принесла rev=4 (3 замеса)
    {
      const env = await createAppEnv({ today: date, identity: { dbId: 'db7', epoch: '1', rev: 2 } });
      const { Store: S, Views: V, TMR: T } = env.win;
      const st = T.defaults();
      st.groups = ['A'];
      st.keplerGroups = { '1': { name: 'GrpA', localGroup: 'A', enabled: true } };
      S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
      S.state.recs['kp_' + date] = { id: 'kp_' + date, kind: 'kepler_day', rev: 2, data: kpDay(2) };
      S.state.recs.i_kp = { id: 'i_kp', kind: 'intake', rev: 2, data: { date, group: 'A', heads: 50, fed: 2000, dm: 50, ref: 100, milk: 20 } };
      S.state.info.pilotReceiver = false;
      S.state.info.kepler = true;
      S.api = async (url) => url.startsWith('/api/kepler/unloads') ? unloadsN(2) : { ok: true, days: [] };

      V.setIntakeMode('sheet');
      V._.setWorkDate('intake', date);
      V.viewIntake();
      env.view.querySelector('#is-pull').click();
      await new Promise((r) => setImmediate(r));

      // Имитируем фоновую синхронизацию, принёсшую 3 замеса с rev=4 до нажатия #is-save
      S.state.recs['kp_' + date] = { id: 'kp_' + date, kind: 'kepler_day', rev: 4, data: kpDay(3) };
      S.state.rev = 4;

      env.view.querySelector('#is-save').click();
      const queuedKp = S.state.recs['kp_' + date];
      assert.equal(queuedKp.rev, 2, 'Должна сохраниться исходная ревизия 2 с момента #is-pull, а не свежая rev=4');
    }

    // Сценарий 2: kp_<date> отсутствовал на момент #is-pull, затем фоновая синхронизация создала его с rev=3 (3 замеса)
    {
      const env = await createAppEnv({ today: date, identity: { dbId: 'db7b', epoch: '1', rev: 1 } });
      const { Store: S, Views: V, TMR: T } = env.win;
      const st = T.defaults();
      st.groups = ['A'];
      st.keplerGroups = { '1': { name: 'GrpA', localGroup: 'A', enabled: true } };
      S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
      S.state.recs.i_kp = { id: 'i_kp', kind: 'intake', rev: 1, data: { date, group: 'A', heads: 50, fed: 2000, dm: 50, ref: 100, milk: 20 } };
      S.state.info.pilotReceiver = false;
      S.state.info.kepler = true;
      S.api = async (url) => url.startsWith('/api/kepler/unloads') ? unloadsN(2) : { ok: true, days: [] };

      V.setIntakeMode('sheet');
      V._.setWorkDate('intake', date);
      V.viewIntake();
      env.view.querySelector('#is-pull').click();
      await new Promise((r) => setImmediate(r));

      // Фоновая синхронизация впервые приносит kp_<date> с rev=3 (3 замеса)
      S.state.recs['kp_' + date] = { id: 'kp_' + date, kind: 'kepler_day', rev: 3, data: kpDay(3) };
      S.state.rev = 3;

      env.view.querySelector('#is-save').click();
      const queuedKp = S.state.recs['kp_' + date];
      assert.equal(queuedKp.rev, undefined, 'При отсутствии kp_<date> в момент #is-pull _preserveRev обязан не подставлять rev=3');
    }

    // Сценарий 3: поздний ответ /api/kepler/unloads не перетирает свежий снимок, пришедший во время ожидания запроса
    {
      const env = await createAppEnv({ today: date, identity: { dbId: 'db7c', epoch: '1', rev: 2 } });
      const { Store: S, Views: V, TMR: T } = env.win;
      const st = T.defaults();
      st.groups = ['A'];
      st.keplerGroups = { '1': { name: 'GrpA', localGroup: 'A', enabled: true } };
      S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
      S.state.recs['kp_' + date] = { id: 'kp_' + date, kind: 'kepler_day', rev: 2, data: kpDay(2) };
      S.state.recs.i_kp = { id: 'i_kp', kind: 'intake', rev: 2, data: { date, group: 'A', heads: 50, fed: 3000, dm: 50, ref: 100, milk: 20 } };
      S.state.info.pilotReceiver = false;
      S.state.info.kepler = true;

      let resolveSlowPull;
      S.api = (url) => {
        if (url.startsWith('/api/kepler/unloads')) {
          return new Promise((resolve) => { resolveSlowPull = resolve; });
        }
        return Promise.resolve({ ok: true, days: [] });
      };

      V.setIntakeMode('sheet');
      V._.setWorkDate('intake', date);
      V.viewIntake();
      env.view.querySelector('#is-pull').click();

      // Пока ответ летел, с сервера пришёл свежий снимок с 3 замесами (rev=4)
      S.state.recs['kp_' + date] = { id: 'kp_' + date, kind: 'kepler_day', rev: 4, data: kpDay(3) };
      S.state.rev = 4;

      resolveSlowPull(unloadsN(2));
      await new Promise((r) => setImmediate(r));

      // Поздний ответ с 2 замесами (2000 кг) не перезатёр 3000 кг и не сохранил устаревший keplerLastRaw
      const fedInp = env.view.querySelector('input[data-grp="A"][data-is-field="fed"]');
      assert.equal(Number(fedInp.value), 3000);
      assert.ok(env.toasts.some((m) => m.includes('обновилась во время загрузки')));
    }
  });
}
