// Test-only local host for the 0.4.2 H1/H2 (#56/#57) panel harness. Implements
// the subset of the OpenChamber SDK guest-host protocol the real built panel
// uses: ready/theme, storage, workspace read + session subscription, and
// service requests proxied by the local harness to an isolated temp rooms
// service (or to a fault-injecting route).
//
// Differences from the #53 fixture: storage entries can be seeded from
// window.__HARNESS_CONFIG.storage so tests can start from a "reopened panel"
// state (for example ar_sys_notice_dismissed). No live host, live service or
// live session is touched.
(() => {
  const CHANNEL = 'openchamber.sdk';
  const VERSION = 1;
  const config = window.__HARNESS_CONFIG || {};
  const params = new URLSearchParams(window.location.search);
  const roomId = params.get('room') || config.roomId || '';
  const projectId = config.projectId || 'p_h1h2';
  const directory = config.directory || '/workspace/h1h2-fixture';

  const seeded = config.storage && typeof config.storage === 'object' ? config.storage : {};
  const storage = new Map(Object.entries(seeded).map(([key, value]) => [key, value]));
  if (roomId && !storage.has('selected-room')) storage.set('selected-room', roomId);
  if (!storage.has('seen')) storage.set('seen', {});
  window.__harnessStorage = storage;

  const theme = {
    mode: 'light',
    tokens: {
      background: '#ffffff',
      elevated: '#ffffff',
      foreground: '#1f2328',
      muted: '#59636e',
      subtle: '#6e7781',
      border: '#d0d7de',
      hover: '#f6f8fa',
      selection: '#ddf4ff',
      focus: '#0969da',
      primary: '#0969da',
      mutedSurface: '#f6f8fa',
      elevatedForeground: '#1f2328',
      active: '#eaeef2',
      selectionForeground: '#1f2328',
      primaryForeground: '#ffffff',
      primaryText: '#0550ae',
      successText: '#1a7f37',
      warningText: '#9a6700',
      errorText: '#cf222e',
      infoText: '#0550ae',
      success: '#1a7f37',
      warning: '#9a6700',
      error: '#cf222e',
      info: '#0969da',
      font: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
      fontSize: '14px',
      mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      radius: '8px',
      syntaxKeyword: '#cf222e',
      syntaxString: '#0a3069',
      syntaxNumber: '#0550ae',
      syntaxFunction: '#8250df',
      syntaxType: '#953800',
      syntaxComment: '#6e7781',
      syntaxVariable: '#953800',
      syntaxOperator: '#0550ae',
    },
  };

  const sessions = Array.isArray(config.sessions) ? config.sessions : [];
  const projects = Array.isArray(config.projects) && config.projects.length
    ? config.projects
    : [{ id: projectId, name: 'Harness fixtures', directory }];

  const ready = {
    channel: CHANNEL,
    v: VERSION,
    type: 'ready',
    payload: {
      theme,
      locale: 'zh-CN',
      directory,
      session: null,
      surface: 'panel',
      connection: { connected: true, account: 'harness' },
      settings: {},
      item: null,
      features: { deviceStorage: true, serviceBytes: true, sessionLinks: true },
    },
  };

  let frame = null;
  let polling = false;
  let eventSeq = 0;
  let baselineDone = false;
  const subscriptions = new Map();

  const post = (message) => {
    if (frame && frame.contentWindow) frame.contentWindow.postMessage(message, '*');
  };

  const result = (id, payload) => post({
    channel: CHANNEL,
    v: VERSION,
    type: 'result',
    id,
    ok: true,
    payload,
  });

  const fail = (id, error) => post({
    channel: CHANNEL,
    v: VERSION,
    type: 'result',
    id,
    ok: false,
    code: 'HARNESS',
    error,
  });

  const storageReply = (id, payload) => result(id, { storage: true, ...payload });

  function sessionsSnapshot() {
    return {
      kind: 'sessions',
      projectId,
      state: 'ready',
      coverage: [{ directory, state: 'ready' }],
      sessions,
    };
  }

  async function handleService(message) {
    const { id, payload } = message;
    const path = String((payload && payload.path) || '');
    const method = String((payload && payload.method) || 'GET');
    const options = { method, headers: {} };
    if (payload && payload.body !== undefined) {
      options.headers['content-type'] = 'application/json';
      options.body = payload.body;
    }
    try {
      const response = await fetch(`/svc${path}`, options);
      const body = await response.text();
      result(id, { status: response.status, body });
    } catch (error) {
      fail(id, `service fetch failed: ${error && error.message ? error.message : error}`);
    }
  }

  function handleWorkspaceRead(message) {
    const { id, payload } = message;
    if (payload.kind === 'projects') {
      result(id, { kind: 'projects', state: 'ready', projects });
      return;
    }
    if (payload.kind === 'sessions') {
      result(id, sessionsSnapshot());
      return;
    }
    result(id, { kind: payload.kind, state: 'ready', projectId: payload.projectId, worktrees: [] });
  }

  function sendSnapshot(subscriptionId) {
    post({
      channel: CHANNEL,
      v: VERSION,
      type: 'workspace',
      payload: { subscriptionId, snapshot: sessionsSnapshot() },
    });
  }

  async function baseline() {
    if (baselineDone) return;
    baselineDone = true;
    try {
      const response = await fetch('/harness-events?after=latest', { cache: 'no-store' });
      if (response.ok) {
        const batch = await response.json();
        if (typeof batch.seq === 'number') eventSeq = batch.seq;
      }
    } catch {
      // Baseline is best-effort.
    }
  }

  async function pollOnce() {
    if (!frame || document.hidden) return;
    try {
      const response = await fetch(`/harness-events?after=${eventSeq}`, { cache: 'no-store' });
      if (!response.ok) return;
      const batch = await response.json();
      for (const event of batch.events || []) {
        if (typeof event.seq === 'number' && event.seq > eventSeq) eventSeq = event.seq;
        if (event.kind === 'service-event') {
          post({
            channel: CHANNEL,
            v: VERSION,
            type: 'service-event',
            payload: { topic: event.topic, data: event.data },
          });
        }
      }
    } catch {
      // Polling is best-effort.
    }
  }

  function startPolling() {
    if (polling) return;
    polling = true;
    window.setInterval(() => { void pollOnce(); }, 150);
    void pollOnce();
  }

  async function handle(message) {
    switch (message.type) {
      case 'hello':
        post(ready);
        await baseline();
        startPolling();
        return;
      case 'storage': {
        const { op, key, value } = message.payload || {};
        if (op === 'get') {
          if (storage.has(key)) storageReply(message.id, { op, found: true, value: storage.get(key) });
          else storageReply(message.id, { op, found: false });
        } else if (op === 'set') {
          storage.set(key, value);
          storageReply(message.id, { op });
        } else if (op === 'delete') {
          storage.delete(key);
          storageReply(message.id, { op });
        } else if (op === 'keys') {
          storageReply(message.id, { op, keys: [...storage.keys()] });
        } else {
          fail(message.id, `unknown storage op ${op}`);
        }
        return;
      }
      case 'workspace-read':
        handleWorkspaceRead(message);
        return;
      case 'workspace-subscribe': {
        const { subscriptionId, query } = message.payload || {};
        if (subscriptionId) subscriptions.set(subscriptionId, query);
        result(message.id, { subscriptionId });
        if (subscriptionId && query && query.kind === 'sessions' && query.projectId === projectId) {
          window.setTimeout(() => sendSnapshot(subscriptionId), 30);
        }
        return;
      }
      case 'workspace-unsubscribe': {
        if (message.payload && message.payload.subscriptionId) {
          subscriptions.delete(message.payload.subscriptionId);
        }
        result(message.id, {});
        return;
      }
      case 'service-request':
        await handleService(message);
        return;
      case 'toast':
        console.log('[harness toast]', message.payload && message.payload.message);
        result(message.id, {});
        return;
      case 'open-url':
        // Test only: never leave the harness page.
        result(message.id, {});
        return;
      default:
        result(message.id, {});
    }
  }

  window.addEventListener('message', (event) => {
    if (!frame || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (!message || message.channel !== CHANNEL || message.v !== VERSION) return;
    if (!message.type || message.type === 'result') return;
    void handle(message);
  });

  window.addEventListener('DOMContentLoaded', () => {
    frame = document.createElement('iframe');
    frame.id = 'panel';
    frame.title = 'Agent Rooms panel';
    frame.src = `/panel/index.html?room=${encodeURIComponent(roomId)}`;
    document.body.append(frame);
    frame.addEventListener('load', () => {
      document.documentElement.dataset.panelLoaded = '1';
    });
  });
})();
