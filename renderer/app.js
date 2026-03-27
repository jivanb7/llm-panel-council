// ============================================
// LLM Council — Application Core
// ============================================
//
// Architecture:
//   1. SELECTORS — DOM selectors per platform (update when UIs change)
//   2. Injection generators — build JS code strings to run inside webviews
//   3. WebviewManager — wraps each webview with send/receive helpers
//   4. CouncilEngine — orchestrates multi-round consensus loop
//   5. Prompt analysis — decides council vs direct mode
//   6. UI helpers + initialisation
//
// ============================================

'use strict';

// ─── Platform DOM selectors ─────────────────────────────────────────
// These WILL need updating when ChatGPT / Claude / Gemini change their
// front-end markup.  Keep each array ordered from most-specific to
// most-generic fallback.

const SELECTORS = {
  chatgpt: {
    input: [
      '#prompt-textarea',
      'div[contenteditable="true"][data-placeholder]',
      'div[contenteditable="true"]',
      'textarea',
    ],
    sendButton: [
      '[data-testid="send-button"]',
      'button[aria-label="Send prompt"]',
      'button[aria-label="Send"]',
      'button[aria-label*="Send"]',
      'form button[type="submit"]',
      'button.bg-black',
    ],
    assistantMessages: [
      '[data-message-author-role="assistant"]',
      'div[class*="agent-turn"]',
    ],
    streamingIndicator: [
      '[data-testid="stop-button"]',
      'button[aria-label="Stop generating"]',
      'button[aria-label*="Stop"]',
    ],
  },

  claude: {
    input: [
      'div.ProseMirror[contenteditable="true"]',
      'div[contenteditable="true"]',
      '[role="textbox"]',
    ],
    sendButton: [
      'button[aria-label="Send Message"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="send"]',
    ],
    assistantMessages: [
      '[class*="font-claude-message"]',
      '[class*="assistant-message"]',
      '[class*="response"]',
    ],
    streamingIndicator: [
      'button[aria-label="Stop Response"]',
      'button[aria-label*="Stop"]',
      '[data-is-streaming="true"]',
    ],
  },

  gemini: {
    input: [
      '.ql-editor[contenteditable="true"]',
      'rich-textarea div[contenteditable="true"]',
      'div[contenteditable="true"]',
      'textarea',
    ],
    sendButton: [
      'button[aria-label="Send message"]',
      'button.send-button',
      'button[aria-label*="Send"]',
    ],
    assistantMessages: [
      'message-content.model-response-text',
      'model-response message-content',
      '.model-response-text',
      'message-content',
    ],
    streamingIndicator: [
      'button[aria-label="Stop"]',
      'button[aria-label*="Stop"]',
      'mat-progress-bar',
    ],
  },
};

// ─── Configuration ──────────────────────────────────────────────────

const CONFIG = {
  maxRounds: 10,
  wrapUpRound: 7,            // nudge models to wrap up from this round
  stabilityChecks: 5,        // × pollIntervalMs = time before "stable"
  pollIntervalMs: 750,       // fast polling
  afterSendDelayMs: 1500,    // wait after clicking send before polling
  betweenRoundsDelayMs: 1000,
  maxWaitForNewMessageSec: 90,
};

const MODEL_DISPLAY_NAMES = {
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  gemini: 'Gemini',
};

// ─── State ──────────────────────────────────────────────────────────

const state = {
  councilActive: false,
  currentRound: 0,
  originalPrompt: '',
  responses: { chatgpt: '', claude: '', gemini: '' },
  activeModels: [],          // models that successfully responded
  consensusVotes: {},        // { modelId: true/false } per round
  attachedFiles: [],         // { name, type, size, dataUrl }
  finalAnswer: '',           // synthesised final answer after consensus
};

// ─── Utility ────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function trunc(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

// ─── Markdown Renderer ──────────────────────────────────────────────
// Lightweight markdown → HTML for rendering LLM responses in the
// results panel.  Handles the common subset LLMs actually produce.

function renderMarkdown(text) {
  if (!text) return '';

  const lines = text.split('\n');
  let html = '';
  let inCode = false;
  let codeBuf = '';
  let inList = false;
  let listTag = '';

  function closeList() {
    if (inList) { html += `</${listTag}>\n`; inList = false; }
  }

  function inline(t) {
    let s = t
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    // bold+italic
    s = s.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    // bold
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    // italic
    s = s.replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '<em>$1</em>');
    // inline code
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    // links
    s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    return s;
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];

    // fenced code block toggle
    if (raw.trimStart().startsWith('```')) {
      if (inCode) {
        html += `<pre><code>${codeBuf.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').trimEnd()}</code></pre>\n`;
        inCode = false;
        codeBuf = '';
      } else {
        closeList();
        inCode = true;
        codeBuf = '';
      }
      continue;
    }
    if (inCode) { codeBuf += raw + '\n'; continue; }

    const trimmed = raw.trim();

    // blank line
    if (trimmed === '') { closeList(); continue; }

    // heading
    const hm = trimmed.match(/^(#{1,6})\s+(.+)/);
    if (hm) { closeList(); html += `<h${hm[1].length}>${inline(hm[2])}</h${hm[1].length}>\n`; continue; }

    // hr
    if (/^[-*_]{3,}$/.test(trimmed)) { closeList(); html += '<hr>\n'; continue; }

    // blockquote
    if (trimmed.startsWith('>')) { closeList(); html += `<blockquote><p>${inline(trimmed.replace(/^>\s*/, ''))}</p></blockquote>\n`; continue; }

    // unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const content = trimmed.replace(/^[-*+]\s+/, '');
      if (!inList || listTag !== 'ul') { closeList(); html += '<ul>\n'; inList = true; listTag = 'ul'; }
      html += `<li>${inline(content)}</li>\n`;
      continue;
    }

    // ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const content = trimmed.replace(/^\d+\.\s+/, '');
      if (!inList || listTag !== 'ol') { closeList(); html += '<ol>\n'; inList = true; listTag = 'ol'; }
      html += `<li>${inline(content)}</li>\n`;
      continue;
    }

    // table row (basic pipe tables)
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      // separator row — skip
      if (/^\|[\s-:|]+\|$/.test(trimmed)) continue;
      closeList();
      const cells = trimmed.slice(1, -1).split('|').map(c => c.trim());
      const isHeader = (lines[i + 1] || '').trim().match(/^\|[\s-:|]+\|$/);
      const tag = isHeader ? 'th' : 'td';
      html += '<table><tr>' + cells.map(c => `<${tag}>${inline(c)}</${tag}>`).join('') + '</tr></table>\n';
      continue;
    }

    // plain paragraph
    closeList();
    html += `<p>${inline(trimmed)}</p>\n`;
  }

  closeList();
  if (inCode) {
    html += `<pre><code>${codeBuf.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').trimEnd()}</code></pre>\n`;
  }

  // merge adjacent <table> tags into one table
  html = html.replace(/<\/table>\n<table>/g, '');

  return html;
}

// ─── Prompt Complexity Analysis ─────────────────────────────────────
// Decides whether a prompt needs full council deliberation or can be
// sent as a simple pass-through to all models.

function needsCouncil(prompt) {
  const t = prompt.trim();
  const lower = t.toLowerCase();

  // Very short prompts — never council
  if (t.length < 15) return false;

  // Common greetings / chitchat
  const greetings = [
    'hi', 'hello', 'hey', 'yo', 'sup', 'howdy',
    'good morning', 'good afternoon', 'good evening', 'good night',
    'what\'s up', 'whats up', 'how are you', 'how\'s it going',
    'thanks', 'thank you', 'bye', 'goodbye', 'see you', 'later',
    'ok', 'okay', 'sure', 'yes', 'no', 'cool', 'nice', 'great',
    'test', 'testing', 'ping',
  ];
  const stripped = lower.replace(/[!?.,:;\s]+$/g, '');
  if (greetings.includes(stripped)) return false;

  // Single-word prompts — no council
  if (t.split(/\s+/).length <= 2) return false;

  // Very simple short questions (< 40 chars, one sentence)
  if (t.length < 40 && !t.includes('\n') && (t.match(/\?/g) || []).length <= 1) {
    // Unless it contains complexity keywords
    if (!/\b(compare|contrast|analyze|evaluate|debate|explain|implement|architecture|design|trade.?off|pros?\s+and\s+cons?|advantages?|disadvantages?)\b/i.test(t)) {
      return false;
    }
  }

  // Everything else — use council
  return true;
}

// ─── Injection Script Generators ────────────────────────────────────

function generateSendScript(selectors, text) {
  const sJSON = JSON.stringify(selectors);
  const tJSON = JSON.stringify(text);

  return `(async () => {
  try {
    const S = ${sJSON};
    const text = ${tJSON};

    let input = null;
    for (const sel of S.input) {
      input = document.querySelector(sel);
      if (input) break;
    }
    if (!input) return { success: false, error: 'Input not found (' + S.input.join(', ') + ')' };

    input.focus();
    await new Promise(r => setTimeout(r, 200));

    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      const proto = input.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(input);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, text);
      input.dispatchEvent(new InputEvent('input', {
        bubbles: true, inputType: 'insertText', data: text
      }));
    }

    /* Retry loop: wait for the send button to become enabled.
       Platforms like ChatGPT disable it while files are uploading. */
    let sent = false;
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise(r => setTimeout(r, attempt === 0 ? 600 : 1000));

      for (const sel of S.sendButton) {
        const btns = document.querySelectorAll(sel);
        for (const btn of btns) {
          if (!btn.disabled && btn.offsetParent !== null) {
            btn.click();
            sent = true;
            break;
          }
        }
        if (sent) break;
      }
      if (sent) break;
    }

    if (!sent) {
      /* Last resort: press Enter */
      const ev = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
      input.dispatchEvent(new KeyboardEvent('keydown', ev));
      await new Promise(r => setTimeout(r, 100));
      input.dispatchEvent(new KeyboardEvent('keypress', ev));
      input.dispatchEvent(new KeyboardEvent('keyup', ev));
    }

    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
})()`;
}

function generateGetResponseScript(selectors) {
  const sJSON = JSON.stringify(selectors);

  return `(function () {
  try {
    const S = ${sJSON};

    let messages = [];
    for (const sel of S.assistantMessages) {
      messages = document.querySelectorAll(sel);
      if (messages.length > 0) break;
    }

    if (messages.length === 0) {
      return { text: '', isComplete: false, count: 0 };
    }

    const last = messages[messages.length - 1];
    const md = last.querySelector('.markdown, [class*="markdown"], [class*="prose"]');
    const text = (md || last).innerText || (md || last).textContent || '';

    let isStreaming = false;
    for (const sel of S.streamingIndicator) {
      if (document.querySelector(sel)) { isStreaming = true; break; }
    }

    return { text: text.trim(), isComplete: !isStreaming, count: messages.length };
  } catch (e) {
    return { text: '', isComplete: false, count: 0, error: e.message };
  }
})()`;
}

function generateCountScript(selectors) {
  const sJSON = JSON.stringify(selectors);

  return `(function () {
  const S = ${sJSON};
  for (const sel of S.assistantMessages) {
    const n = document.querySelectorAll(sel).length;
    if (n > 0) return n;
  }
  return 0;
})()`;
}

// ─── File Handling Helpers ───────────────────────────────────────────

function formatFileSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function getFileIcon(type) {
  if (type.startsWith('image/')) return '🖼';
  if (type === 'application/pdf') return '📄';
  if (type.includes('word') || type.includes('document')) return '📝';
  if (type.includes('sheet') || type.includes('csv')) return '📊';
  if (type.includes('json') || type.includes('xml') || type.includes('text') ||
      type.includes('javascript') || type.includes('python') || type.includes('html') ||
      type.includes('css')) return '📋';
  if (type.includes('zip') || type.includes('compressed')) return '📦';
  return '📎';
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml',
  'html', 'htm', 'css', 'js', 'jsx', 'ts', 'tsx', 'py', 'rb', 'java',
  'c', 'cpp', 'h', 'hpp', 'cs', 'go', 'rs', 'swift', 'kt', 'sh', 'bash',
  'zsh', 'sql', 'r', 'lua', 'php', 'pl', 'scala', 'toml', 'ini', 'cfg',
  'conf', 'env', 'log', 'gitignore', 'dockerfile', 'makefile',
]);

function isTextFile(type, name) {
  if (type.startsWith('text/')) return true;
  if (type === 'application/json' || type === 'application/xml') return true;
  const ext = (name || '').split('.').pop().toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

function readFileAsArrayBuffer(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function isPdf(file) {
  if (file.type === 'application/pdf') return true;
  return (file.name || '').toLowerCase().endsWith('.pdf');
}

async function addFiles(fileList) {
  const maxSize = 20 * 1024 * 1024; // 20 MB per file
  for (const file of fileList) {
    if (file.size > maxSize) {
      logSystem(`Skipped "${file.name}" — exceeds 20 MB limit.`);
      continue;
    }
    // Avoid duplicates
    if (state.attachedFiles.some((f) => f.name === file.name && f.size === file.size)) continue;
    try {
      const dataUrl = await readFileAsDataUrl(file);
      let textContent = null;

      // For PDFs: read as base64, send to main process for parsing
      if (isPdf(file) && window.electronAPI?.parsePdfBase64) {
        console.log(`[addFiles] PDF detected: "${file.name}", size: ${file.size} bytes`);
        try {
          const arrayBuffer = await readFileAsArrayBuffer(file);
          console.log(`[addFiles] ArrayBuffer read, byteLength: ${arrayBuffer.byteLength}`);
          const base64 = arrayBufferToBase64(arrayBuffer);
          console.log(`[addFiles] Base64 string created, length: ${base64.length}`);
          const result = await window.electronAPI.parsePdfBase64(base64);
          console.log(`[addFiles] IPC result:`, JSON.stringify(result).slice(0, 200));
          if (result && result.text && result.text.trim().length > 0) {
            textContent = result.text;
            logSystem(`Extracted text from "${file.name}" (${result.pages} page(s), ${textContent.length} chars).`);
          } else if (result && result.error) {
            logSystem(`Could not extract text from "${file.name}": ${result.error}`);
          } else {
            logSystem(`PDF "${file.name}" appears to contain no extractable text (may be scanned/image-based).`);
          }
        } catch (e) {
          console.error(`[addFiles] PDF parse failed for "${file.name}":`, e);
          logSystem(`PDF parse failed for "${file.name}": ${e.message}`);
        }
      } else if (isPdf(file)) {
        console.warn(`[addFiles] PDF detected but parsePdfBase64 not available. electronAPI:`, window.electronAPI);
      }
      // For text-based files: read as text directly
      else if (isTextFile(file.type, file.name)) {
        textContent = await readFileAsText(file);
      }

      state.attachedFiles.push({
        name: file.name,
        type: file.type,
        size: file.size,
        dataUrl,
        base64: dataUrl.split(',')[1],
        textContent,
        isImage: file.type.startsWith('image/'),
        uploadedTo: new Set(),
      });
    } catch (e) {
      console.error('Failed to read file:', file.name, e);
    }
  }
  renderFilePreviews();
}

function removeFile(index) {
  state.attachedFiles.splice(index, 1);
  renderFilePreviews();
}

function clearFiles() {
  state.attachedFiles = [];
  renderFilePreviews();
}

function renderFilePreviews() {
  const container = document.getElementById('file-previews');
  if (state.attachedFiles.length === 0) {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }

  container.classList.remove('hidden');
  container.innerHTML = state.attachedFiles
    .map((f, i) => {
      const isImage = f.type.startsWith('image/');
      const iconHtml = isImage
        ? `<img src="${f.dataUrl}" alt="${escapeHtml(f.name)}">`
        : getFileIcon(f.type);
      return `
        <div class="file-chip">
          <span class="file-chip-icon">${iconHtml}</span>
          <span class="file-chip-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
          <span class="file-chip-size">${formatFileSize(f.size)}</span>
          <button class="file-chip-remove" data-index="${i}" title="Remove">×</button>
        </div>`;
    })
    .join('');

  // Wire up remove buttons
  container.querySelectorAll('.file-chip-remove').forEach((btn) => {
    btn.addEventListener('click', () => removeFile(parseInt(btn.dataset.index)));
  });
}

// ─── Build prompt with embedded file content ────────────────────────
// For text-based files, we embed the content directly in the prompt.
// For images/PDFs/binary files, we still try webview injection but
// also note them in the prompt so the models know about them.

function buildPromptWithFiles(prompt, files, modelId) {
  if (!files || files.length === 0) return prompt;

  const uploaded = [];
  const textEmbed = [];
  const imageFiles = [];
  const otherBinary = [];

  for (const f of files) {
    if (modelId && f.uploadedTo && f.uploadedTo.has(modelId)) {
      uploaded.push(f);
    } else if (f.textContent) {
      textEmbed.push(f);
    } else if (f.isImage) {
      imageFiles.push(f);
    } else {
      otherBinary.push(f);
    }
  }

  let full = prompt;

  // Files that were uploaded natively — the LLM can see the actual file
  if (uploaded.length > 0) {
    full += `\n\n(The following file(s) have been uploaded to this chat: ${uploaded.map((f) => f.name).join(', ')}. `;
    full += `Please reference them directly for your answer.)`;
  }

  // Fallback: embed extracted text content into the prompt
  if (textEmbed.length > 0) {
    full += '\n\n--- Attached File Content ---';
    for (const f of textEmbed) {
      const isPdfFile = f.type === 'application/pdf' || (f.name || '').toLowerCase().endsWith('.pdf');
      const label = isPdfFile ? `PDF: ${f.name}` : `File: ${f.name}`;
      full += `\n\n[${label}]\n${f.textContent}`;
    }
    full += '\n\n--- End of Attached Files ---';
  }

  if (imageFiles.length > 0) {
    full += `\n\n(Note: ${imageFiles.length} image(s) attached: ${imageFiles.map((f) => f.name).join(', ')}.)`;
  }

  if (otherBinary.length > 0) {
    full += `\n\n(Note: Files attached but not embeddable: ${otherBinary.map((f) => f.name).join(', ')}.)`;
  }

  return full;
}

// ─── WebviewManager ─────────────────────────────────────────────────

class WebviewManager {
  constructor(modelId, webviewElement) {
    this.id = modelId;
    this.wv = webviewElement;
    this.sel = SELECTORS[modelId];
    this.ready = false;
    this.available = false; // set to true once we confirm it can send

    this.wv.addEventListener('dom-ready', () => {
      this.ready = true;
      console.log(`[${modelId}] webview dom-ready`);
      updateModelStatus(modelId, 'ready');
    });

    this.wv.addEventListener('did-fail-load', (e) => {
      console.error(`[${modelId}] load failed`, e);
      updateModelStatus(modelId, 'error');
    });

    this.wv.addEventListener('console-message', (e) => {
      if (e.level >= 2) {
        console.warn(`[${modelId} console]`, e.message);
      }
    });
  }

  async exec(code) {
    if (!this.ready) throw new Error(`${this.id} webview not ready`);
    return this.wv.executeJavaScript(code);
  }

  async sendMessage(text) {
    const result = await this.exec(generateSendScript(this.sel, text));
    if (!result.success) {
      throw new Error(`Send to ${this.id} failed: ${result.error}`);
    }
    this.available = true;
    return result;
  }

  /**
   * Dismiss any modal/dialog that appeared in the webview (e.g. ChatGPT's
   * "You've already uploaded this file" popup).  Returns true if something
   * was dismissed.
   */
  async dismissDialogs() {
    try {
      return await this.exec(`(function () {
        /* Look for common dialog dismiss buttons */
        const selectors = [
          'button:has(> span)',
          '[role="dialog"] button',
          '[data-testid="modal"] button',
          '.modal button',
          'button',
        ];
        for (const sel of selectors) {
          for (const btn of document.querySelectorAll(sel)) {
            const t = (btn.textContent || '').trim().toLowerCase();
            if (t === 'ok' || t === 'okay' || t === 'got it' || t === 'dismiss' || t === 'close') {
              btn.click();
              return true;
            }
          }
        }
        /* Also try clicking any overlay/backdrop */
        const backdrop = document.querySelector('[data-state="open"][role="dialog"] + div, .fixed.inset-0');
        if (backdrop) { backdrop.click(); return true; }
        return false;
      })()`);
    } catch (_) {
      return false;
    }
  }

  /**
   * Upload a single file to this webview using Chrome DevTools Protocol.
   * This sends the actual binary file to the platform (not extracted text).
   */
  async uploadFileNative(file) {
    if (!window.electronAPI?.saveTempFile || !window.electronAPI?.cdpUploadFile) {
      return { success: false, error: 'Native upload APIs not available' };
    }
    const base64 = file.base64 || (file.dataUrl ? file.dataUrl.split(',')[1] : null);
    if (!base64) return { success: false, error: 'No file data available' };

    const saveResult = await window.electronAPI.saveTempFile({
      name: file.name,
      base64Data: base64,
    });
    if (saveResult.error) return { success: false, error: saveResult.error };

    const wcId = this.wv.getWebContentsId();
    const result = await window.electronAPI.cdpUploadFile({
      webContentsId: wcId,
      filePath: saveResult.filePath,
    });

    // Give the platform a moment, then dismiss any "duplicate file" dialogs
    await sleep(1500);
    await this.dismissDialogs();

    return result;
  }

  async getMessageCount() {
    return this.exec(generateCountScript(this.sel));
  }

  async getLatestResponse() {
    return this.exec(generateGetResponseScript(this.sel));
  }

  async waitForResponse(prevCount, signal) {
    // Phase 1 — wait for a new message to appear
    const maxTicks = CONFIG.maxWaitForNewMessageSec * 2;
    let ticks = 0;
    while (ticks < maxTicks) {
      if (signal?.aborted) throw new Error('Aborted');
      const count = await this.getMessageCount();
      if (count > prevCount) break;
      await sleep(500);
      ticks++;
    }

    // Phase 2 — wait for the response to stabilise
    let lastText = '';
    let stable = 0;
    const maxPoll = 300;
    let polls = 0;

    while (polls < maxPoll) {
      if (signal?.aborted) throw new Error('Aborted');
      const res = await this.getLatestResponse();

      if (res.text.length > 0 && res.text === lastText) {
        stable++;
        if (res.isComplete || stable >= CONFIG.stabilityChecks) {
          return res.text;
        }
      } else {
        stable = 0;
        lastText = res.text;
      }

      await sleep(CONFIG.pollIntervalMs);
      polls++;
    }

    return lastText;
  }
}

// ─── CouncilEngine ──────────────────────────────────────────────────

class CouncilEngine {
  constructor() {
    /** @type {Object<string, WebviewManager>} */
    this.managers = {};
    this.running = false;
    this.abortCtrl = null;
  }

  addManager(id, mgr) {
    this.managers[id] = mgr;
  }

  get modelIds() {
    return Object.keys(this.managers);
  }

  // ── public API ────────────────────────────────────────────────

  async start(prompt) {
    if (this.running) return;
    this.running = true;
    this.abortCtrl = new AbortController();
    const signal = this.abortCtrl.signal;

    state.originalPrompt = prompt;
    state.councilActive = true;
    state.currentRound = 0;
    state.responses = { chatgpt: '', claude: '', gemini: '' };
    state.activeModels = [];
    state.consensusVotes = {};
    state.finalAnswer = '';

    // Hide results panel + button from any previous run
    hideResults();
    document.getElementById('btn-view-result').classList.add('hidden');

    const useCouncil = needsCouncil(prompt);

    if (useCouncil) {
      uiSetCouncilStatus('running');
      showCouncilLog();
      logSystem('Council mode — complex prompt detected.');
    } else {
      uiSetCouncilStatus('running');
      logSystem('Direct mode — sending to all models (no deliberation).');
    }

    uiDisableInput(true);
    logSystem(`Prompt: "${trunc(prompt, 150)}"`);

    let consensusRound = null;

    try {
      // ── Upload files natively (CDP) before round 1 ──
      await this._uploadFiles();

      // ── Round 1: broadcast prompt (per-model aware of upload status) ──
      await this._round(
        1,
        (modelId) => buildPromptWithFiles(prompt, state.attachedFiles, modelId),
        signal,
      );

      // Determine which models actually responded
      state.activeModels = this.modelIds.filter(
        (id) => state.responses[id] && state.responses[id].length > 0,
      );

      if (!useCouncil) {
        logSystem('Direct send complete. No council needed.');
      } else if (state.activeModels.length < 2) {
        logSystem(
          `Only ${state.activeModels.length} model(s) responded. Need at least 2 for council. Done.`,
        );
      } else {
        // ── Rounds 2+: council deliberation ───────────────────────
        logSystem(
          `${state.activeModels.length} models active. Starting council deliberation.`,
        );

        for (let r = 2; r <= CONFIG.maxRounds; r++) {
          if (!this.running) break;

          await sleep(CONFIG.betweenRoundsDelayMs);

          const result = await this._round(
            r,
            (modelId) => this._buildSharePrompt(r, modelId),
            signal,
          );

          if (result === 'full') {
            consensusRound = r;
            logSystem(`Consensus agreed at round ${r}.`);
            break;
          }

          if (r === CONFIG.maxRounds) {
            consensusRound = r;
            logSystem('Maximum rounds reached. Delivering final result.');
          }
        }

        // ── Synthesis: get a clean final answer ─────────────────
        if (consensusRound && this.running) {
          logSystem('Synthesising final answer…');
          try {
            await this._synthesise(signal);
          } catch (synthErr) {
            console.warn('Synthesis failed, falling back to cleaned responses:', synthErr);
          }

          // Fallback: if synthesis didn't produce a result, clean the council responses
          if (!state.finalAnswer) {
            state.finalAnswer = this._pickBestResponse();
          }
        }
      }
    } catch (e) {
      if (e.message !== 'Aborted') {
        console.error('Council error:', e);
        logSystem(`Error: ${e.message}`);
        uiSetCouncilStatus('error');
      }
    } finally {
      this.running = false;
      state.councilActive = false;
      uiSetCouncilStatus('complete');
      uiDisableInput(false);

      // Show results panel + View Result button if we have a final answer
      if (state.finalAnswer) {
        showResults(state.finalAnswer, consensusRound);
        document.getElementById('btn-view-result').classList.remove('hidden');
      }
    }
  }

  /**
   * Iterate on the result: send user feedback to all models and re-synthesise.
   */
  async iterate(feedback) {
    if (this.running) return;
    this.running = true;
    this.abortCtrl = new AbortController();
    const signal = this.abortCtrl.signal;

    uiSetCouncilStatus('running');
    uiSetIterateEnabled(false);
    showCouncilLog();
    logSystem(`Iteration requested: "${trunc(feedback, 120)}"`);

    try {
      const iterationPrompt = (modelId) => {
        let p = `[ITERATION REQUEST]\n\n`;
        p += `The council previously agreed on this answer to the question "${state.originalPrompt}":\n\n`;
        p += `${state.finalAnswer}\n\n`;
        p += `The user has requested the following changes:\n"${feedback}"\n\n`;
        p += `Please revise the answer to incorporate the user's feedback. `;
        p += `Provide ONLY the updated, complete answer — no meta-discussion, no consensus markers. `;
        p += `Just deliver the revised answer directly.`;
        return p;
      };

      // Send to all active models
      await this._round(state.currentRound + 1, iterationPrompt, signal);

      // Pick the best response as the new result
      state.finalAnswer = this._pickBestResponse();
      logSystem('Iteration complete. Result updated.');
      showResults(state.finalAnswer, null);
    } catch (e) {
      if (e.message !== 'Aborted') {
        console.error('Iteration error:', e);
        logSystem(`Iteration error: ${e.message}`);
      }
    } finally {
      this.running = false;
      uiSetCouncilStatus('complete');
      uiSetIterateEnabled(true);
    }
  }

  stop() {
    this.running = false;
    this.abortCtrl?.abort();
    logSystem('Council stopped by user.');
  }

  // ── internal ──────────────────────────────────────────────────

  /**
   * Upload attached files natively to each webview using CDP.
   * Marks each file with the set of model IDs that received it.
   */
  async _uploadFiles() {
    const files = state.attachedFiles;
    if (files.length === 0) return;

    const hasNativeAPI = window.electronAPI?.saveTempFile && window.electronAPI?.cdpUploadFile;
    if (!hasNativeAPI) {
      logSystem('Native file upload not available — using text fallback.');
      return;
    }

    logSystem(`Uploading ${files.length} file(s) to models…`);

    for (const file of files) {
      if (!file.uploadedTo) file.uploadedTo = new Set();

      for (const id of this.modelIds) {
        try {
          const result = await this.managers[id].uploadFileNative(file);
          if (result.success) {
            file.uploadedTo.add(id);
            logSystem(`Uploaded "${file.name}" to ${MODEL_DISPLAY_NAMES[id]}`);
          } else {
            console.warn(`[${id}] Native upload failed for ${file.name}:`, result.error);
          }
        } catch (e) {
          console.warn(`[${id}] Upload error for ${file.name}:`, e.message);
        }
      }
    }

    const anyUploaded = files.some((f) => f.uploadedTo.size > 0);
    if (anyUploaded) {
      logSystem('Files uploaded. Waiting for platforms to process…');
      await sleep(8000);
    } else {
      logSystem('Native upload could not attach files — text extraction will be used as fallback.');
    }
  }

  /**
   * Execute one round.  Returns:
   *   - 'full'     → all active models agree
   *   - 'majority' → 2 agree, 1 dissents
   *   - 'none'     → no consensus
   *   - false       → round 1 (no check)
   */
  async _round(roundNum, promptFn, signal) {
    state.currentRound = roundNum;
    uiSetRound(roundNum);
    logRound(roundNum);

    // Only send to active models (round 2+) or all models (round 1)
    const ids =
      roundNum === 1
        ? this.modelIds
        : state.activeModels.length > 0
          ? state.activeModels
          : this.modelIds;

    // Snapshot current message counts
    const counts = {};
    for (const id of ids) {
      updateModelStatus(id, 'generating');
      try {
        counts[id] = await this.managers[id].getMessageCount();
      } catch {
        counts[id] = 0;
      }
    }

    // Send to all in parallel
    const sendResults = await Promise.allSettled(
      ids.map((id) => {
        const text = typeof promptFn === 'function' ? promptFn(id) : promptFn;
        return this.managers[id].sendMessage(text);
      }),
    );

    // Track which models succeeded/failed the send
    const sentIds = [];
    const failedIds = [];
    sendResults.forEach((r, i) => {
      if (r.status === 'rejected') {
        failedIds.push(ids[i]);
        logModel(ids[i], `Send failed: ${r.reason?.message || r.reason}`);
        updateModelStatus(ids[i], 'error');
      } else {
        sentIds.push(ids[i]);
      }
    });

    if (sentIds.length === 0) {
      logSystem('All models failed to receive the prompt.');
      throw new Error('All sends failed');
    }

    // Wait a beat for responses to start streaming
    await sleep(CONFIG.afterSendDelayMs);

    // Wait for responses only from models that received the prompt
    const responseResults = await Promise.allSettled(
      sentIds.map((id) =>
        this.managers[id].waitForResponse(counts[id], signal).then((text) => {
          state.responses[id] = text;
          updateModelStatus(id, 'done');
          logModel(id, trunc(text, 300));
          return text;
        }),
      ),
    );

    // Track successful responses
    responseResults.forEach((r, i) => {
      if (r.status === 'rejected' && r.reason?.message !== 'Aborted') {
        updateModelStatus(sentIds[i], 'error');
        logModel(sentIds[i], `Response error: ${r.reason?.message || r.reason}`);
      }
    });

    // Update active models after round 1
    if (roundNum === 1) {
      state.activeModels = sentIds.filter(
        (id) => state.responses[id] && state.responses[id].length > 0,
      );
    }

    // Consensus check from round 2 onward
    if (roundNum >= 2) {
      return this._checkConsensus();
    }
    return false;
  }

  // ── Consensus ─────────────────────────────────────────────────

  _checkConsensus() {
    const votes = {};
    const active = state.activeModels;

    for (const id of active) {
      const upper = (state.responses[id] || '').toUpperCase();
      votes[id] =
        upper.includes('CONSENSUS: YES') || upper.includes('CONSENSUS:YES');
    }

    state.consensusVotes = votes;
    const yesCount = Object.values(votes).filter((v) => v).length;
    const total = active.length;

    if (yesCount === total) {
      logSystem(`Consensus agreed — all ${total} models aligned.`);
      return 'full';
    }

    if (yesCount >= 2 && total >= 3) {
      const dissenters = active.filter((id) => !votes[id]);
      const agreers = active.filter((id) => votes[id]);
      logSystem(
        `Majority (${yesCount}/${total}): ${agreers.map((id) => MODEL_DISPLAY_NAMES[id]).join(' & ')} agreed. ` +
          `${dissenters.map((id) => MODEL_DISPLAY_NAMES[id]).join(' & ')} dissent(s). Continuing to resolve.`,
      );
      return 'majority';
    }

    logSystem(`Not yet aligned (${yesCount}/${total} agree). Continuing deliberation.`);
    return 'none';
  }

  // ── Prompt building ───────────────────────────────────────────

  _buildSharePrompt(roundNum, forModel) {
    const active = state.activeModels;
    const others = active.filter((id) => id !== forModel);
    let p = '';

    // ── Urgency framing based on round number ───────────────────
    if (roundNum >= CONFIG.maxRounds) {
      p += `[FINAL ROUND — Round ${roundNum}/${CONFIG.maxRounds}]\n`;
      p += `This is the LAST round. Provide your definitive final answer now.\n\n`;
    } else if (roundNum >= CONFIG.wrapUpRound) {
      p += `[Round ${roundNum}/${CONFIG.maxRounds} — WRAP UP]\n`;
      p += `Council is nearing its end. Prioritise reaching consensus.\n\n`;
    } else {
      p += `[Council Round ${roundNum}/${CONFIG.maxRounds}]\n\n`;
    }

    // ── Context ─────────────────────────────────────────────────
    p += `You are in an AI council deliberating this question:\n"${state.originalPrompt}"\n\n`;

    // ── Other models' responses ─────────────────────────────────
    p += `The other council members responded:\n\n`;
    for (const otherId of others) {
      p += `--- ${MODEL_DISPLAY_NAMES[otherId]} ---\n`;
      p += `${state.responses[otherId] || '(no response)'}\n\n`;
    }

    // ── 2-vs-1 specific framing ─────────────────────────────────
    const votes = state.consensusVotes || {};
    const yesCount = Object.values(votes).filter((v) => v).length;
    const total = active.length;

    if (yesCount >= 2 && total >= 3 && !votes[forModel]) {
      // This model is the dissenter
      const agreers = active.filter((id) => votes[id]);
      p += `⚠ ${agreers.map((id) => MODEL_DISPLAY_NAMES[id]).join(' and ')} have reached consensus, but you have not.\n`;
      p += `Either align with their position and explain why, or clearly defend your different position with evidence.\n\n`;
    } else if (yesCount >= 2 && total >= 3 && votes[forModel]) {
      // This model agreed but there's a dissenter
      const dissenters = active.filter((id) => !votes[id]);
      p += `⚠ ${dissenters.map((id) => MODEL_DISPLAY_NAMES[id]).join(' and ')} ha${dissenters.length > 1 ? 've' : 's'} not agreed yet.\n`;
      p += `Address their specific concerns and try to bring them into alignment, or reconsider if they raise valid points.\n\n`;
    }

    // ── Instructions ────────────────────────────────────────────
    p += `Instructions:\n`;
    p += `1. Review the other responses for accuracy and completeness.\n`;
    p += `2. If you disagree, explain specifically why with evidence.\n`;
    p += `3. If you agree, say so and provide your refined answer.\n`;
    p += `4. End with exactly: CONSENSUS: YES (if the group has aligned) or CONSENSUS: NO (if real disagreements remain).\n`;
    p += `   Only say YES when you genuinely agree with the group direction. Do NOT say NO over minor wording differences.\n`;

    return p;
  }

  // ── Synthesis ─────────────────────────────────────────────────
  // After consensus, ask all models to deliver a clean final answer.

  async _synthesise(signal) {
    const synthesisPrompt = () => {
      let p = `The AI council has reached consensus on the following question:\n`;
      p += `"${state.originalPrompt}"\n\n`;
      p += `Please provide ONLY the final, definitive answer. `;
      p += `Write it as if you are delivering the answer directly to the user. `;
      p += `No references to other models, no "CONSENSUS" markers, no review notes, no meta-discussion. `;
      p += `Just the clean, complete, well-formatted answer.`;
      return p;
    };

    const ids = state.activeModels;
    const counts = {};
    for (const id of ids) {
      updateModelStatus(id, 'generating');
      try { counts[id] = await this.managers[id].getMessageCount(); } catch { counts[id] = 0; }
    }

    // Send synthesis prompt to all
    await Promise.allSettled(
      ids.map((id) => this.managers[id].sendMessage(synthesisPrompt())),
    );

    await sleep(CONFIG.afterSendDelayMs);

    // Wait for responses
    await Promise.allSettled(
      ids.map((id) =>
        this.managers[id].waitForResponse(counts[id], signal).then((text) => {
          state.responses[id] = text;
          updateModelStatus(id, 'done');
        }),
      ),
    );

    // Pick the best synthesis response
    state.finalAnswer = this._pickBestResponse();
    logSystem('Final answer synthesised.');
  }

  /**
   * Pick the most complete response from active models.
   * Strips any leftover consensus markers.
   */
  _pickBestResponse() {
    let best = '';
    let bestLen = 0;

    for (const id of state.activeModels) {
      let text = (state.responses[id] || '').trim();
      // Strip consensus markers if they slipped through
      text = text.replace(/\n*CONSENSUS:\s*(YES|NO)\s*$/i, '').trim();
      if (text.length > bestLen) {
        best = text;
        bestLen = text.length;
      }
    }

    return best;
  }
}

// ─── UI Helpers ─────────────────────────────────────────────────────

function uiSetCouncilStatus(status) {
  const badge = document.getElementById('council-status');
  const text = document.getElementById('status-text');
  const stopBtn = document.getElementById('btn-stop');
  const roundInd = document.getElementById('round-indicator');

  badge.className = `status-badge ${status}`;

  switch (status) {
    case 'running':
      text.textContent = 'Council in session';
      stopBtn.classList.remove('hidden');
      roundInd.classList.remove('hidden');
      break;
    case 'complete':
      text.textContent = state.finalAnswer ? 'Consensus agreed' : 'Complete';
      stopBtn.classList.add('hidden');
      break;
    case 'error':
      text.textContent = 'Error occurred';
      stopBtn.classList.add('hidden');
      break;
    default:
      text.textContent = 'Ready';
      stopBtn.classList.add('hidden');
      roundInd.classList.add('hidden');
  }
}

function uiSetRound(n) {
  document.getElementById('round-number').textContent = n;
}

function uiDisableInput(disabled) {
  document.getElementById('prompt-input').disabled = disabled;
  document.getElementById('btn-send').disabled = disabled;
}

function updateModelStatus(modelId, status) {
  const el = document.getElementById(`status-${modelId}`);
  if (!el) return;
  el.className = `model-status ${status}`;
  el.title = status;
}

function showCouncilLog() {
  document.getElementById('council-log').classList.remove('hidden');
}

// ── Results panel ───────────────────────────────────────────────────

function showResults(answer, consensusRound) {
  const overlay = document.getElementById('results-overlay');
  const answerEl = document.getElementById('results-answer');
  const roundInfo = document.getElementById('results-round-info');

  answerEl.innerHTML = renderMarkdown(answer);

  if (consensusRound) {
    roundInfo.textContent = `Reached at round ${consensusRound} / ${CONFIG.maxRounds}`;
  } else {
    roundInfo.textContent = 'Updated via iteration';
  }

  overlay.classList.remove('hidden');
}

function hideResults() {
  document.getElementById('results-overlay').classList.add('hidden');
}

function uiSetIterateEnabled(enabled) {
  document.getElementById('iterate-input').disabled = !enabled;
  document.getElementById('btn-iterate').disabled = !enabled;
}

// ── Log helpers ─────────────────────────────────────────────────────

function _log(cssClass, label, message) {
  const container = document.getElementById('log-content');
  const entry = document.createElement('div');
  entry.className = `log-entry ${cssClass}`;
  entry.innerHTML =
    `<div class="log-label">${escapeHtml(label)}</div>` +
    `<div class="log-text">${escapeHtml(message)}</div>`;
  container.appendChild(entry);
  container.scrollTop = container.scrollHeight;
}

function logSystem(msg) {
  _log('system', 'System', msg);
}

function logModel(modelId, msg) {
  _log(modelId, MODEL_DISPLAY_NAMES[modelId] || modelId, msg);
}

function logRound(n) {
  const container = document.getElementById('log-content');
  const entry = document.createElement('div');
  entry.className = 'log-entry round-header';
  let extra = '';
  if (n >= CONFIG.maxRounds) extra = ' — FINAL';
  else if (n >= CONFIG.wrapUpRound) extra = ' — wrap-up';
  entry.innerHTML = `<div class="log-label">Round ${n} / ${CONFIG.maxRounds}${extra}</div>`;
  container.appendChild(entry);
  container.scrollTop = container.scrollHeight;
}

// ─── Initialisation ─────────────────────────────────────────────────

let council;

document.addEventListener('DOMContentLoaded', () => {
  council = new CouncilEngine();

  // Wire up webview managers
  for (const id of ['chatgpt', 'claude', 'gemini']) {
    const wv = document.getElementById(`webview-${id}`);
    if (wv) {
      council.addManager(id, new WebviewManager(id, wv));
    }
  }

  // ── Prompt bar ──────────────────────────────────────────────────
  const input = document.getElementById('prompt-input');
  const sendBtn = document.getElementById('btn-send');

  function handleSend() {
    const text = input.value.trim();
    if ((!text && state.attachedFiles.length === 0) || council.running) return;
    input.value = '';
    input.style.height = 'auto';
    council.start(text || '(see attached files)');
    // Clear files after sending
    clearFiles();
  }

  sendBtn.addEventListener('click', handleSend);

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  });

  // Auto-resize textarea
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  });

  // ── File attachment ───────────────────────────────────────────────
  const fileInput = document.getElementById('file-input');
  const attachBtn = document.getElementById('btn-attach');
  const promptBar = document.getElementById('prompt-bar');

  attachBtn.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) {
      addFiles(fileInput.files);
      fileInput.value = ''; // reset so same file can be added again
    }
  });

  // Drag-and-drop on the entire prompt bar area
  promptBar.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    promptBar.classList.add('drag-over');
  });

  promptBar.addEventListener('dragleave', (e) => {
    e.preventDefault();
    e.stopPropagation();
    promptBar.classList.remove('drag-over');
  });

  promptBar.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    promptBar.classList.remove('drag-over');
    if (e.dataTransfer.files.length > 0) {
      addFiles(e.dataTransfer.files);
    }
  });

  // ── Stop button ─────────────────────────────────────────────────
  document.getElementById('btn-stop').addEventListener('click', () => {
    council.stop();
  });

  // ── Council log toggle ──────────────────────────────────────────
  document.getElementById('btn-log').addEventListener('click', () => {
    document.getElementById('council-log').classList.toggle('hidden');
  });

  document.getElementById('btn-close-log').addEventListener('click', () => {
    document.getElementById('council-log').classList.add('hidden');
  });

  // ── Results panel ───────────────────────────────────────────────
  document.getElementById('btn-view-result').addEventListener('click', () => {
    if (state.finalAnswer) {
      document.getElementById('results-overlay').classList.remove('hidden');
    }
  });

  document.getElementById('btn-back-panels').addEventListener('click', () => {
    hideResults();
  });

  const iterateInput = document.getElementById('iterate-input');
  const iterateBtn = document.getElementById('btn-iterate');

  function handleIterate() {
    const feedback = iterateInput.value.trim();
    if (!feedback || council.running) return;
    iterateInput.value = '';
    iterateInput.style.height = 'auto';
    council.iterate(feedback);
  }

  iterateBtn.addEventListener('click', handleIterate);

  iterateInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleIterate();
    }
  });

  iterateInput.addEventListener('input', () => {
    iterateInput.style.height = 'auto';
    iterateInput.style.height = Math.min(iterateInput.scrollHeight, 120) + 'px';
  });
});
