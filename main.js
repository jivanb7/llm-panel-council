const { app, BrowserWindow, session, ipcMain, webContents, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

let mainWindow;

const CHROME_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1800,
    height: 1000,
    minWidth: 1200,
    minHeight: 700,
    title: 'LLM Council',
    backgroundColor: '#0f0f1a',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  const partitions = ['persist:chatgpt', 'persist:claude', 'persist:gemini'];
  for (const partition of partitions) {
    const ses = session.fromPartition(partition);
    ses.setUserAgent(CHROME_USER_AGENT);

    // Spoof Sec-CH-UA HTTP headers for Google domains
    ses.webRequest.onBeforeSendHeaders(
      { urls: ['*://*.google.com/*'] },
      (details, callback) => {
        details.requestHeaders['Sec-CH-UA'] =
          '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"';
        details.requestHeaders['Sec-CH-UA-Mobile'] = '?0';
        details.requestHeaders['Sec-CH-UA-Platform'] = '"macOS"';
        delete details.requestHeaders['Sec-CH-UA-Full-Version-List'];
        callback({ requestHeaders: details.requestHeaders });
      },
    );
  }

  // Load Chrome extension that spoofs browser identity on Google pages.
  // Content scripts with run_at:"document_start" + world:"MAIN" execute
  // BEFORE any page scripts, so Google's detection sees real Chrome properties.
  const extPath = path.join(__dirname, 'chrome-spoof-extension');
  session.fromPartition('persist:gemini')
    .loadExtension(extPath, { allowFileAccess: true })
    .then(() => console.log('[main] Chrome spoof extension loaded for Gemini session'))
    .catch((e) => console.error('[main] Extension load failed:', e.message));

  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
  }
}

// ── IPC: PDF text extraction from base64 string ─────────────────
ipcMain.handle('parse-pdf-base64', async (_event, base64String) => {
  console.log('[main] parse-pdf-base64 called, length:', base64String?.length || 0);
  try {
    const pdfParse = require('pdf-parse');
    const buffer = Buffer.from(base64String, 'base64');
    const data = await pdfParse(buffer);
    console.log('[main] pdf-parse success — pages:', data.numpages);
    return { text: data.text, pages: data.numpages };
  } catch (e) {
    console.error('[main] PDF parse error:', e.message);
    return { error: e.message };
  }
});

// ── IPC: Save a file to a temp directory, return its path ───────
ipcMain.handle('save-temp-file', async (_event, { name, base64Data }) => {
  try {
    const tmpDir = path.join(os.tmpdir(), 'llm-council-files');
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
    const safeName = (name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(tmpDir, `${Date.now()}-${safeName}`);
    fs.writeFileSync(filePath, Buffer.from(base64Data, 'base64'));
    console.log('[main] Saved temp file:', filePath);
    return { filePath };
  } catch (e) {
    console.error('[main] save-temp-file error:', e.message);
    return { error: e.message };
  }
});

// ── IPC: Upload a file to a webview via Chrome DevTools Protocol ─
async function cdpSetFileInput(wc, filePath) {
  // Also check for hidden file inputs that might not match the simple selector
  const { result } = await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: `(() => {
      let el = document.querySelector('input[type="file"]');
      if (!el) {
        const all = document.querySelectorAll('input');
        for (const inp of all) {
          if (inp.type === 'file' || inp.accept) { el = inp; break; }
        }
      }
      return el;
    })()`,
    returnByValue: false,
  });
  if (!result.objectId || result.subtype === 'null') {
    console.log('[main] cdpSetFileInput: no file input found in DOM');
    return false;
  }
  console.log('[main] cdpSetFileInput: found file input, setting file:', filePath);

  const { node } = await wc.debugger.sendCommand('DOM.describeNode', {
    objectId: result.objectId,
  });
  await wc.debugger.sendCommand('DOM.setFileInputFiles', {
    files: [filePath],
    backendNodeId: node.backendNodeId,
  });

  await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: `(() => {
      let i = document.querySelector('input[type="file"]');
      if (!i) {
        for (const inp of document.querySelectorAll('input')) {
          if (inp.type === 'file' || inp.accept) { i = inp; break; }
        }
      }
      if (i) {
        i.dispatchEvent(new Event('change', { bubbles: true }));
        i.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`,
  });
  return true;
}

ipcMain.handle('cdp-upload-file', async (_event, { webContentsId, filePath }) => {
  const wc = webContents.fromId(webContentsId);
  if (!wc) return { success: false, error: 'WebContents not found for id ' + webContentsId };

  try {
    wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('DOM.enable');

    // ── Attempt 1: direct <input type="file"> (ChatGPT, Claude) ──
    let ok = await cdpSetFileInput(wc, filePath);
    if (ok) {
      wc.debugger.detach();
      console.log('[main] CDP file upload succeeded (direct input) for wcId:', webContentsId);
      return { success: true };
    }

    // ── Attempt 2: Gemini / modern apps without <input type="file"> ──
    // Gemini uses showOpenFilePicker() which requires a REAL user gesture.
    // CDP Runtime.evaluate clicks don't count. We must use Input.dispatchMouseEvent
    // for real clicks, and intercept the resulting file picker.
    console.log('[main] No file input — using real mouse clicks + file chooser intercept for wcId:', webContentsId);

    await wc.debugger.sendCommand('Page.enable');
    await wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });

    let chooserHandled = false;
    const chooserPromise = new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(false), 15000);
      const handler = async (_evt, method) => {
        if (method === 'Page.fileChooserOpened') {
          wc.debugger.removeListener('message', handler);
          clearTimeout(timeout);
          try {
            await wc.debugger.sendCommand('Page.handleFileChooser', {
              action: 'accept', files: [filePath],
            });
            console.log('[main] File chooser intercepted and accepted:', filePath);
            chooserHandled = true;
            resolve(true);
          } catch (e) {
            console.error('[main] handleFileChooser error:', e.message);
            resolve(false);
          }
        }
      };
      wc.debugger.on('message', handler);
    });

    // Helper: perform a REAL mouse click at element center via CDP Input domain
    async function realClick(wc, selector) {
      const pos = await wc.debugger.sendCommand('Runtime.evaluate', {
        expression: `(() => {
          const el = (() => {${selector}})();
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`,
        returnByValue: true,
      });
      if (!pos?.result?.value) return false;
      const { x, y } = pos.result.value;
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: 'left', clickCount: 1,
      });
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
      });
      return true;
    }

    // Step 1: Real-click the "+" / upload button near the input area
    const step1 = await realClick(wc, `
      for (const btn of document.querySelectorAll('button, [role="button"]')) {
        const l = (btn.getAttribute('aria-label') || '').toLowerCase();
        if (l.includes('upload') && !l.startsWith('more options')) return btn;
      }
      const inputArea =
        document.querySelector('.ql-editor[contenteditable="true"]') ||
        document.querySelector('rich-textarea div[contenteditable="true"]') ||
        document.querySelector('div[contenteditable="true"][role="textbox"]') ||
        document.querySelector('div[contenteditable="true"]');
      if (inputArea) {
        let container = inputArea.parentElement;
        for (let i = 0; i < 6 && container; i++) {
          for (const btn of container.querySelectorAll('button, [role="button"]')) {
            if (btn.contains(inputArea)) continue;
            const l = (btn.getAttribute('aria-label') || '').toLowerCase();
            if (l.includes('send') || l.includes('microphone') || l.includes('voice')) continue;
            if (l.includes('add') || l.includes('attach') || l.includes('upload')
                || l.includes('file') || (btn.textContent||'').trim()==='+') return btn;
          }
          container = container.parentElement;
        }
      }
      return null;
    `);
    console.log('[main] CDP step1 (real-click attach btn):', step1 ? 'clicked' : 'not found');
    await new Promise((r) => setTimeout(r, 2000));

    // Step 2: Real-click "Upload files" in the menu
    const step2 = await realClick(wc, `
      for (const el of document.querySelectorAll('[role="menuitem"], [role="option"], .mat-menu-item, .mdc-list-item, button, a, li, span')) {
        const t = (el.textContent || '').trim().toLowerCase();
        if (t === 'upload files' || t === 'upload file') return el;
      }
      for (const el of document.querySelectorAll('*')) {
        const t = (el.textContent || '').trim().toLowerCase();
        if (t === 'upload files' || t === 'upload file') return el.closest('button, a, [role="menuitem"], li, div') || el;
      }
      return null;
    `);
    console.log('[main] CDP step2 (real-click menu item):', step2 ? 'clicked' : 'not found');

    // Wait for file chooser or poll for dynamic file input
    for (let i = 0; i < 8 && !chooserHandled; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const inputOk = await cdpSetFileInput(wc, filePath);
      if (inputOk) {
        console.log('[main] Found dynamic file input after real click!');
        ok = true;
        break;
      }
    }

    if (!ok && !chooserHandled) {
      ok = await chooserPromise;
    } else if (chooserHandled) {
      ok = true;
    }

    try { await wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }); } catch (_) {}
    wc.debugger.detach();

    if (ok) {
      console.log('[main] CDP file upload succeeded (real click) for wcId:', webContentsId);
      return { success: true };
    }
    return { success: false, error: 'File upload: no mechanism responded to real clicks' };
  } catch (e) {
    try { wc.debugger.detach(); } catch (_) { /* ignore */ }
    console.error('[main] CDP upload error:', e.message);
    return { success: false, error: e.message };
  }
});

// ── IPC: Open URL in system browser ─────────────────────────────
ipcMain.handle('open-external', async (_event, url) => {
  await shell.openExternal(url);
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

// ── Webview lifecycle ───────────────────────────────────────────
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    return { action: 'allow' };
  });
});
