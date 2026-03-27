// Runs at document_start in the page's MAIN world — before any page scripts.
// Overrides browser identity so Google sees standard Chrome.

'use strict';

// ── 1. Scrub Electron / Node.js artifacts ────────────────────────
(function () {
  const globals = [
    'require', 'module', 'exports', '__dirname', '__filename',
    'process', 'global', 'Buffer', 'electron',
  ];
  for (const name of globals) {
    try { delete window[name]; } catch (_) {}
    try {
      Object.defineProperty(window, name, {
        get: () => undefined, set: () => {}, configurable: true,
      });
    } catch (_) {}
  }
})();

// ── 2. navigator.userAgentData (the primary detection vector) ────
(function () {
  const V  = '131';
  const FV = '131.0.6778.204';

  try {
    Object.defineProperty(navigator, 'userAgentData', {
      configurable: true,
      enumerable: true,
      get: () => ({
        brands: [
          { brand: 'Google Chrome', version: V },
          { brand: 'Chromium',      version: V },
          { brand: 'Not_A Brand',   version: '24' },
        ],
        mobile: false,
        platform: 'macOS',
        getHighEntropyValues: () =>
          Promise.resolve({
            brands: [
              { brand: 'Google Chrome', version: V },
              { brand: 'Chromium',      version: V },
            ],
            fullVersionList: [
              { brand: 'Google Chrome', version: FV },
              { brand: 'Chromium',      version: FV },
            ],
            mobile: false,
            model: '',
            platform: 'macOS',
            platformVersion: '15.0.0',
            uaFullVersion: FV,
            architecture: 'arm',
            bitness: '64',
          }),
      }),
    });
  } catch (_) {}
})();

// ── 3. navigator.webdriver ───────────────────────────────────────
try {
  Object.defineProperty(navigator, 'webdriver', {
    configurable: true, get: () => false,
  });
} catch (_) {}

// ── 4. navigator.plugins ─────────────────────────────────────────
try {
  Object.defineProperty(navigator, 'plugins', {
    configurable: true,
    get: () => {
      const a = [
        { name: 'Chrome PDF Plugin',  filename: 'internal-pdf-viewer',              description: 'Portable Document Format', length: 1 },
        { name: 'Chrome PDF Viewer',   filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai', description: '',                         length: 1 },
        { name: 'Native Client',       filename: 'internal-nacl-plugin',             description: '',                         length: 1 },
      ];
      a.length = 3;
      return a;
    },
  });
} catch (_) {}

// ── 5. navigator.languages ───────────────────────────────────────
try {
  Object.defineProperty(navigator, 'languages', {
    configurable: true, get: () => ['en-US', 'en'],
  });
} catch (_) {}

// ── 6. window.chrome ─────────────────────────────────────────────
window.chrome = {
  app: {
    isInstalled: false,
    InstallState:  { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
    RunningState:  { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
  },
  runtime: {
    onMessage:   { addListener() {}, removeListener() {}, hasListeners() { return false; } },
    onConnect:   { addListener() {}, removeListener() {} },
    onInstalled: { addListener() {} },
    sendMessage() {},
    connect()    { return { onMessage: { addListener() {} }, postMessage() {} }; },
    id: undefined,
    PlatformOs:        { MAC: 'mac', WIN: 'win', ANDROID: 'android', CROS: 'cros', LINUX: 'linux', OPENBSD: 'openbsd' },
    PlatformArch:      { ARM: 'arm', X86_32: 'x86-32', X86_64: 'x86-64' },
    PlatformNaclArch:  { ARM: 'arm', X86_32: 'x86-32', X86_64: 'x86-64' },
    RequestUpdateCheckStatus: { THROTTLED: 'throttled', NO_UPDATE: 'no_update', UPDATE_AVAILABLE: 'update_available' },
  },
  loadTimes() {
    const t = Date.now() / 1000;
    return {
      requestTime: t, startLoadTime: t, commitLoadTime: t,
      finishDocumentLoadTime: t, finishLoadTime: t, firstPaintTime: t,
      firstPaintAfterLoadTime: 0, navigationType: 'Other',
      wasFetchedViaSpdy: false, wasNpnNegotiated: true,
      npnNegotiatedProtocol: 'h2', wasAlternateProtocolAvailable: false,
      connectionInfo: 'h2',
    };
  },
  csi() { return { onloadT: Date.now(), startE: Date.now(), pageT: 0 }; },
};

// ── 7. Permissions API patch ─────────────────────────────────────
try {
  const origQuery = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = (p) =>
    p.name === 'notifications'
      ? Promise.resolve({ state: Notification.permission })
      : origQuery(p);
} catch (_) {}
