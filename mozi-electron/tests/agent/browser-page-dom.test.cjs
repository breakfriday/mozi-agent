const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const createLoader = require('../helpers/load-ts.cjs');
const load = createLoader();
const { buildDomCallScript } = load(path.resolve(__dirname, '../../src/main/services/mozi-browser/browser-actions.ts'));

function createMockSandbox({ docScrollHeight = 600, innerHeight = 600, innerWidth = 1000 } = {}) {
  class MockElement {
    constructor(tagName, attrs = {}, opts = {}) {
      this.tagName = tagName.toUpperCase();
      this.attrs = { ...attrs };
      this.isConnected = opts.isConnected ?? true;
      this.parentElement = null;
      this.children = [];
      this.innerText = opts.innerText ?? '';
      this.textContent = opts.textContent ?? this.innerText;
      this.isContentEditable = !!opts.isContentEditable;
      this.style = {
        visibility: 'visible',
        display: 'block',
        opacity: '1',
        pointerEvents: 'auto',
        overflowY: 'visible',
        ...(opts.style ?? {}),
      };
      this.rect = opts.rect ?? { left: 10, top: 10, right: 210, bottom: 50, width: 200, height: 40 };
      this.clientWidth = opts.clientWidth ?? this.rect.width;
      this.clientHeight = opts.clientHeight ?? this.rect.height;
      this.scrollHeight = opts.scrollHeight ?? this.clientHeight;
      this.scrollTop = opts.scrollTop ?? 0;
      this.disabled = !!opts.disabled;
      this.focused = false;
    }
    append(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
    getClientRects() { return this.rect ? [this.rect] : []; }
    getBoundingClientRect() { return this.rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (selector.includes('[hidden]') && cur.getAttribute('hidden') !== null) return cur;
        if (selector.includes('[inert]') && cur.getAttribute('inert') !== null) return cur;
        if (selector.includes('[aria-hidden="true"]') && cur.getAttribute('aria-hidden') === 'true') return cur;
        if (selector.includes('[aria-disabled="true"]') && cur.getAttribute('aria-disabled') === 'true') return cur;
        if (selector === 'form' && cur.tagName === 'FORM') return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    matches(selector) { return selector === ':disabled' && this.disabled; }
    querySelector() { return null; }
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    }
    scrollIntoView() {}
    focus() { sandbox.document.activeElement = this; this.focused = true; }
    scrollTo({ top }) {
      const max = Math.max(0, this.scrollHeight - this.clientHeight);
      this.scrollTop = Math.max(0, Math.min(max, top));
    }
    scrollBy({ top }) { this.scrollTo({ top: this.scrollTop + top }); }
  }

  class MockInput extends MockElement {
    constructor(attrs = {}, opts = {}) {
      super('INPUT', attrs, opts);
      this.type = attrs.type ?? 'text';
      this.value = opts.value ?? '';
      this.readOnly = !!opts.readOnly;
      this.maxLength = opts.maxLength ?? -1;
      this.labels = [];
      this.selected = false;
    }
    select() { this.selected = true; }
  }

  class MockTextArea extends MockElement {
    constructor(attrs = {}, opts = {}) {
      super('TEXTAREA', attrs, opts);
      this.value = opts.value ?? '';
      this.readOnly = !!opts.readOnly;
      this.maxLength = opts.maxLength ?? -1;
      this.labels = [];
    }
    select() {}
  }

  const allNodes = [];
  const docEl = new MockElement('HTML', {}, {
    rect: { left: 0, top: 0, right: innerWidth, bottom: innerHeight, width: innerWidth, height: innerHeight },
    clientWidth: innerWidth,
    clientHeight: innerHeight,
    scrollHeight: docScrollHeight,
  });

  const walk = (root, out = []) => {
    for (const c of root.children) { out.push(c); walk(c, out); }
    return out;
  };

  const sandbox = {
    HTMLInputElement: MockInput,
    HTMLTextAreaElement: MockTextArea,
    innerWidth,
    innerHeight,
    location: { href: 'https://example.com/list' },
    window: {
      scrollY: 0,
      scrollTo({ top }) {
        const max = Math.max(0, docEl.scrollHeight - innerHeight);
        const next = Math.max(0, Math.min(max, top));
        sandbox.window.scrollY = next;
        docEl.scrollTop = next;
      },
      scrollBy({ top }) { sandbox.window.scrollTo({ top: sandbox.window.scrollY + top }); },
    },
    getComputedStyle: (el) => el.style,
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    document: {
      title: 'Test Page',
      scrollingElement: docEl,
      documentElement: docEl,
      body: docEl,
      activeElement: null,
      getElementById: () => null,
      createRange: () => ({ selectNodeContents() {} }),
      elementFromPoint: (x, y) => {
        const nodes = [...allNodes].reverse();
        return nodes.find(n => {
          const r = n.getBoundingClientRect();
          return n.isConnected && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        }) ?? docEl;
      },
      querySelectorAll: (selector) => {
        const nodes = walk(docEl);
        if (selector === '*') return nodes;
        return nodes.filter(n => n.tagName === 'BUTTON' || n.tagName === 'INPUT' || n.tagName === 'A');
      },
    },
    URL,
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const call = (method, ...args) => JSON.parse(JSON.stringify(vm.runInContext(buildDomCallScript(method, args), ctx)));
  const register = (node, parent = docEl) => { parent.append(node); allNodes.push(node); return node; };
  return { sandbox, docEl, MockElement, MockInput, register, call };
}

test('isolated __moziDom installs once and enforces token, expect guard and value verification', () => {
  const { MockElement, MockInput, register, call } = createMockSandbox();
  const input = register(new MockInput({ type: 'search', placeholder: '热搜词' }, { value: '', rect: { left: 20, top: 20, right: 220, bottom: 56, width: 200, height: 36 } }));
  const btn = register(new MockElement('BUTTON', {}, { innerText: '搜索', rect: { left: 240, top: 20, right: 320, bottom: 56, width: 80, height: 36 } }));

  const inspected = call('inspect', 'tok-1', '', 100);
  assert.equal(inspected.kind, 'inspect');
  assert.equal(inspected.elements.length, 2);
  assert.equal(inspected.elements[0].elementId, 'tok-1:1');
  assert.equal(inspected.elements[1].elementId, 'tok-1:2');

  // placeholder 不算真实输入：expect 必须拦截为 INPUT_MISMATCH
  const mismatch = call('guard', 'tok-1', 'tok-1:2', { elementId: 'tok-1:1', text: '热搜词' });
  assert.deepEqual(mismatch, { kind: 'error', code: 'INPUT_MISMATCH' });

  // 真实填值后聚焦、校验、守卫与定位全部通过
  assert.deepEqual(call('focus', 'tok-1', 'tok-1:1', true, undefined, 'Mozi'), { kind: 'ready' });
  assert.equal(input.selected, true);
  input.value = 'Mozi';
  assert.deepEqual(call('verifyValue', 'tok-1', 'tok-1:1', 'Mozi'), { kind: 'ready' });
  assert.deepEqual(call('guard', 'tok-1', 'tok-1:2', { elementId: 'tok-1:1', text: 'Mozi' }), { kind: 'ready' });
  const point = call('locate', 'tok-1', 'tok-1:2');
  assert.equal(point.kind, 'point');
  assert.equal(point.x, 280);

  // 旧 token 立即被拒绝
  assert.deepEqual(call('locate', 'old-tok', 'old-tok:2'), { kind: 'error', code: 'STALE_ELEMENT' });
  assert.ok(btn);
});

test('isolated __moziDom auto-detects SPA inner scroll container and supports fallback and jump', () => {
  const { MockElement, register, call } = createMockSandbox({ docScrollHeight: 600, innerHeight: 600 });
  const feed = register(new MockElement('DIV', {}, {
    style: { overflowY: 'auto' },
    rect: { left: 100, top: 60, right: 900, bottom: 560, width: 800, height: 500 },
    clientWidth: 800,
    clientHeight: 500,
    scrollHeight: 2500,
  }));

  const prepared = call('scrollPrepare', 's1', '', '', 'down', 0.8);
  assert.equal(prepared.kind, 'ready');
  assert.equal(prepared.x, 500);
  assert.equal(prepared.y, 310);
  assert.equal(prepared.deltaY, 400);
  assert.equal(prepared.scrollHeight, 2500);

  // 模拟 mouseWheel 未生效，fallback 兜底滚动该内部容器
  const fb = call('scrollFallback', 's1', 'down', 0.8, prepared.scrollTop);
  assert.deepEqual(fb, { kind: 'fallback', applied: true });
  assert.equal(feed.scrollTop, 400);

  const metrics = call('scrollMeasure', 's1');
  assert.equal(metrics.scrollTop, 400);
  assert.equal(metrics.scrollHeight, 2500);

  // 测试 bottom 跳转
  call('scrollPrepare', 's2', '', '', 'bottom', 0.8);
  call('scrollJump', 's2', 'bottom');
  const bottom = call('scrollMeasure', 's2');
  assert.equal(bottom.scrollTop, 2000);
});
