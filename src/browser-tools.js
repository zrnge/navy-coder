// /playthrough: the browser tool layer.
//
// Lifted verbatim out of extension.js, which was past 7,600 lines. These are
// still methods on NavyCoderViewProvider - `this` means exactly what it did
// before - so no call site and no signature changed in the move; see
// mixinPrototype at the bottom of extension.js.
//
// The seam is a clean one: the block was contiguous, nothing else in the file
// reaches into it, and everything it touches is either `this` or the transport
// in src/browser.js. That file is the ENGINE (Chrome discovery, CDP over the
// debugging pipe, the page primitives); this one is the tool layer the model
// actually calls, plus the /playthrough entry point and the prompts it seeds.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const png = require('./png.js');
const { workspaceIsTrusted } = require('./workspace.js');
const { UNTRUSTED_REFUSAL } = require('./trust.js');

// The layout check (browser.js layoutCheckScript) as text for the model, after
// a screenshot. Says what was found, or that nothing was, and how much of the
// page the screenshot covers - a page longer than the window has more below
// that no screenshot of the top will ever show.
function formatLayoutCheck(res) {
  if (!res || !Array.isArray(res.findings)) return '';
  const lines = ['', '', 'Automated layout checks on this screen (measured from the page, not guessed from the image):'];
  if (res.findings.length) for (const f of res.findings) lines.push('- [' + f.kind + '] ' + f.text);
  else lines.push('- no overlapping text, cut-off text, broken images, invisible text or sideways scrolling found.');
  const winH = res.window?.height || 0, pageH = res.page?.height || 0, y = res.page?.scrollY || 0;
  if (winH && pageH > winH + 1) {
    const below = Math.max(0, pageH - (y + winH));
    lines.push(`- This screenshot shows ${y}-${y + winH}px of a ${pageH}px-tall page${below ? `; ${below}px below it are not in view - scroll and screenshot again to check them` : ''}.`);
  }
  return lines.join('\n');
}

// How many changed pixels still count as "the same screen". A text caret that
// blinked between two captures is about 16 pixels; a genuine change is at least
// a glyph. A percentage would be the wrong measure here: one changed word on a
// 1280x800 capture is a few hundred pixels, well under a tenth of a percent,
// and a regression check that cannot see one wrong word is not doing its job.
const VISUAL_NOISE_PIXELS = 24;

class BrowserToolMethods {
  // ── Browser playthrough tools (see src/browser.js) ──────────────────────────
  // A real Chrome, driven over CDP, is created lazily on the first browser_* call
  // and reused for the rest of the session; browser_close, clearing the chat, or
  // disposing the view tears it down. Every URL is checked to be http(s) so a page
  // can't steer the browser onto file:// or a privileged chrome:// surface.
  async _ensureBrowser() {
    if (this._session.browser && this._session.browser.running) return this._session.browser;
    // A previous browser that is no longer running still owns a process handle
    // and a temp profile — drop it properly rather than overwriting the field.
    this._disposeBrowser();

    // Starting a browser starts a program, so an untrusted folder is refused
    // like run_command is. The approval card alone is not enough: it says
    // "launch a browser", but the program that runs is whatever navy.chromePath
    // names, and that must never be a path a repository chose.
    if (!workspaceIsTrusted()) throw new Error(UNTRUSTED_REFUSAL('launch a browser'));

    // Launching a browser is EXECUTION, not a file change: it starts a real
    // process and hands the model the ability to navigate anywhere on http(s)
    // and run arbitrary JavaScript in a page via browser_evaluate. Without this
    // any turn — including one steered by text Navy just read out of the repo —
    // could open a browser and exfiltrate through it silently. So it goes behind
    // the same gate as run_command (navy.commandApproval), asked once per
    // browser session rather than per interaction.
    if (!this._commandsAutoApproved()) {
      const id = this.generateId();
      this.view?.webview.postMessage({
        type: 'pendingCommand', id, kind: 'browser-launch',
        command: 'Launch a browser for a visual playthrough (isolated temporary profile)',
      });
      const approved = await new Promise((resolve) => {
        this.pendingCommandApprovals.set(id, { resolve });
      });
      if (!approved) throw new Error('Browser launch rejected by user.');
    }

    const { Browser } = require('./browser.js');
    const config = vscode.workspace.getConfiguration('navy');
    this._session.browser = new Browser({
      chromePath: config.get('chromePath', '') || null,
      headed: !config.get('browserHeadless', false),
      log: (m) => this.log?.(m),
    });
    await this._session.browser.launch();
    return this._session.browser;
  }

  _browserUrlOk(url) {
    try {
      const u = new URL(String(url));
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch { return false; }
  }

  async toolBrowserNavigate(url) {
    if (!url || typeof url !== 'string') return 'Error: browser_navigate needs a url.';
    if (!this._browserUrlOk(url)) return 'Error: only http(s) URLs are allowed (file://, chrome://, data: and other schemes are blocked for safety).';
    // During a /goal, opening a site that is not this machine asks first, even
    // with commands auto-approved - see _goalScopeGate in src/goal.js.
    if (!(await this._goalScopeGate(`Open page: ${url}`, url))) {
      return `Not opened: ${url} is outside this machine and was not approved for this goal. Work on the local project, or ask the user with ask_user whether this site is in scope.`;
    }
    try {
      const b = await this._ensureBrowser();
      const info = await b.navigate(url);
      const errs = b.drainEvents(false).filter(e => e.kind === 'pageerror' || e.kind === 'console.error');
      return `Navigated to ${info?.url || url}\nTitle: ${info?.title || '(none)'}${errs.length ? `\n${errs.length} console error(s) already — call browser_console to read them.` : ''}\nCall browser_snapshot to see the page, or browser_screenshot to look at it.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserSnapshot() {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    try {
      const snap = await this._session.browser.snapshot();
      if (!snap || !snap.nodes?.length) {
        return `Page: ${snap?.title || ''} (${snap?.url || ''})\n(no interactive elements found — the page may still be loading, or its UI is drawn in canvas/an iframe. Try browser_screenshot to look, or browser_scroll.)`;
      }
      // A row from an iframe says so, and where from: the model has to know it
      // is looking at an embedded checkout rather than the page around it.
      const lines = snap.nodes.map(n => `[${n.ref}] ${n.role}${n.text ? ' "' + n.text + '"' : ''}${n.frame ? ` (in iframe: ${n.frame})` : ''}`);
      const frames = new Set(snap.nodes.filter(n => n.frame).map(n => n.frame));
      const note = frames.size ? `\n(${frames.size} iframe${frames.size === 1 ? '' : 's'} included; their controls work like any other)` : '';
      return `Page: ${snap.title} (${snap.url})${note}\n${lines.join('\n')}`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserScreenshot() {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    try {
      const data = await this._session.browser.screenshot();
      if (!data) return 'Error: screenshot failed (empty capture).';
      // Measured facts go with the picture: a model reading a screenshot
      // misses or misreads the obvious (see layoutCheckScript), and one that
      // cannot see images gets only these. Best effort - a page that blocks
      // script still gets its screenshot.
      let checks = '';
      try { checks = formatLayoutCheck(await this._session.browser.layoutCheck()); } catch { /* script blocked */ }
      // Structured result: the turn loop pulls __image out and feeds it to the
      // model as a vision message, and shows `text` on the tool card.
      return { __image: { mediaType: 'image/png', data }, text: 'Screenshot captured — inspect it for layout, styling, overlap, cut-off text, and anything only visible by looking.' + checks };
    } catch (e) { return 'Error: ' + e.message; }
  }

  // What a tool means by "that element": a ref from the last snapshot, or a CSS
  // selector for anything the outline does not list - a drop zone, a plain-div
  // menu trigger, a canvas. One shape for every tool that takes an element.
  _browserTarget(ref, selector) {
    if (selector != null && String(selector).trim()) return { selector: String(selector).trim() };
    if (ref == null || isNaN(Number(ref))) return null;
    return { ref: Number(ref) };
  }

  _browserTargetName(target) {
    return target.selector ? `"${target.selector}"` : `ref ${target.ref}`;
  }

  async toolBrowserClick(ref, selector, button, clicks) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    const target = this._browserTarget(ref, selector);
    if (!target) return 'Error: browser_click needs a ref from browser_snapshot, or a CSS selector.';
    const btn = String(button || 'left').toLowerCase();
    if (!['left', 'right', 'middle'].includes(btn)) return 'Error: button must be left, right or middle.';
    try {
      const done = await this._session.browser.click(target, { button: btn, clicks: Number(clicks) || 1 });
      const info = await this._session.browser.evaluate('({ title: document.title, url: location.href })').catch(() => null);
      const how = `${done.clicks > 1 ? done.clicks + '× ' : ''}${btn === 'left' ? '' : btn + '-'}`;
      return `${how}Clicked ${this._browserTargetName(target)}. Now on: ${info?.title || ''} (${info?.url || ''}). Call browser_snapshot to see the updated page.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserType(ref, text, submit, selector) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    const target = this._browserTarget(ref, selector);
    if (!target) return 'Error: browser_type needs a ref from browser_snapshot, or a CSS selector.';
    try {
      const out = await this._session.browser.type(target, String(text ?? ''), Boolean(submit));
      // A <select> is chosen from rather than typed into, and says so - with
      // the real options when the wanted one is not among them.
      if (out && out.select) {
        if (!out.ok) {
          return `Error: no option matching "${text}" in that dropdown. Its options are: ${(out.options || []).map(o => `"${o}"`).join(', ') || '(none)'}.`;
        }
        return `Chose "${out.chosen}" (value "${out.value}") in the dropdown at ${this._browserTargetName(target)}.`;
      }
      return `Typed into ${this._browserTargetName(target)}${submit ? ' and pressed Enter — call browser_snapshot to see the result' : ''}.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserHover(ref, selector) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    const target = this._browserTarget(ref, selector);
    if (!target) return 'Error: browser_hover needs a ref from browser_snapshot, or a CSS selector.';
    try {
      await this._session.browser.hover(target);
      return `Hovering ${this._browserTargetName(target)}. Anything it reveals is on screen now — call browser_snapshot to get refs for it, or browser_screenshot to look. It stays hovered until the next click, hover or navigation.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserPress(key) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    if (!key || typeof key !== 'string') return 'Error: browser_press needs a key, such as "Escape", "Tab" or "Control+a".';
    try {
      await this._session.browser.press(key);
      return `Pressed ${key}. Call browser_snapshot to see what it did.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  // The file goes from the workspace into the page. Only from the workspace:
  // the page it lands in is a website, so anything else on the machine would be
  // a way to post a file off it - and a playthrough is often driven by text the
  // model read somewhere.
  async toolBrowserUpload(ref, filePath, selector) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    const target = this._browserTarget(ref, selector);
    if (!target) return 'Error: browser_upload needs a ref from browser_snapshot, or a CSS selector.';
    if (!filePath || typeof filePath !== 'string') return 'Error: browser_upload needs the path of a file in this workspace.';
    let full;
    try { full = this.resolveWorkspacePath(filePath); }
    catch (e) { return 'Error: ' + e.message; }
    if (!fs.existsSync(full)) return `Error: ${filePath} does not exist.`;
    if (!fs.statSync(full).isFile()) return `Error: ${filePath} is not a file.`;
    try {
      const out = await this._session.browser.upload(target, [full]);
      return `Attached ${path.basename(full)} to ${this._browserTargetName(target)} (${out?.count || 0} file). Submit the form to see what the site does with it.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserWait(text, selector, gone, timeout) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    if (!String(text || '').trim() && !String(selector || '').trim()) {
      return 'Error: browser_wait needs text to wait for, or a CSS selector.';
    }
    try {
      const what = selector ? `"${selector}"` : `"${text}"`;
      const out = await this._session.browser.waitFor({
        text: String(text || ''), selector: String(selector || ''),
        gone: Boolean(gone), timeout: Number(timeout) || 10000,
      });
      if (out.found) return `${what} ${gone ? 'went away' : 'appeared'} after ${out.waitedMs}ms.`;
      return `Error: ${what} still ${gone ? 'there' : 'missing'} after ${out.waitedMs}ms. It may be inside an iframe or drawn differently than expected — check with browser_snapshot or browser_screenshot.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserViewport(width, height, mobile, reset) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    try {
      if (reset) {
        await this._session.browser.clearViewport();
        return 'Viewport back to the window size. Re-check the screens you tested at another size.';
      }
      if (!width || !height) return 'Error: browser_viewport needs a width and a height (or reset: true).';
      const vp = await this._session.browser.setViewport({ width, height, mobile: Boolean(mobile) });
      return `Viewport is now ${vp.width}x${vp.height}${vp.mobile ? ' with touch emulation' : ''}. The page has re-laid out — screenshot it and check for overlap, cut-off text and controls too small to tap.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserTabs(action, index) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    const b = this._session.browser;
    try {
      const act = String(action || 'list').toLowerCase();
      if (act === 'list') {
        const tabs = await b.listTabs();
        return tabs.map(t => `[${t.index}]${t.current ? ' (current)' : ''} ${t.title || '(untitled)'} — ${t.url}`).join('\n') || 'No tabs open.';
      }
      if (index == null || isNaN(Number(index))) return 'Error: browser_tabs needs the index of the tab to ' + act + '.';
      if (act === 'switch') {
        const info = await b.switchTab(Number(index));
        return `Now on tab ${index}: ${info?.title || ''} (${info?.url || ''}). Refs from the other tab are gone — call browser_snapshot.`;
      }
      if (act === 'close') {
        const tabs = await b.closeTab(Number(index));
        return `Closed tab ${index}. Open now:\n${tabs.map(t => `[${t.index}]${t.current ? ' (current)' : ''} ${t.title || '(untitled)'} — ${t.url}`).join('\n')}`;
      }
      return 'Error: action must be list, switch or close.';
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserDialog(accept, text) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    const policy = this._session.browser.setDialogPolicy({ accept: accept !== false, promptText: text || '' });
    return `Alerts and confirms will be ${policy.accept ? 'accepted (OK)' : 'dismissed (Cancel)'}${policy.promptText ? `, and prompts answered with "${policy.promptText}"` : ''}. Each one is reported by browser_console.`;
  }

  async toolBrowserDrag(from, to, fromSelector, toSelector) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    const a = this._browserTarget(from, fromSelector);
    const z = this._browserTarget(to, toSelector);
    if (!a || !z) return 'Error: browser_drag needs what to drag and where to drop it, each a ref or a CSS selector.';
    try {
      const out = await this._session.browser.drag(a, z);
      return `Dragged ${this._browserTargetName(a)} onto ${this._browserTargetName(z)}${out.html5 ? ' as an HTML5 drag' : ''}. Check the result with browser_snapshot or browser_screenshot — a drag that did nothing looks the same as one that was refused.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserForward() {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    try {
      const info = await this._session.browser.forward();
      if (!info.moved) return 'Nothing to go forward to — this is the latest page in the history.';
      return `Forward to: ${info.title || ''} (${info.url || ''}). Call browser_snapshot to see it.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserNetwork(condition) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    try {
      const out = await this._session.browser.setNetworkCondition(condition);
      if (out.condition === 'offline') return 'The page is now offline. Reload or act on it and see whether it says so or just breaks.';
      if (out.condition === 'slow') return 'The connection is now slow (400ms latency, ~400kbps). Watch for missing loading states and layout that jumps as things arrive.';
      return 'The connection is back to normal.';
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserScroll(amount) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    try {
      const pos = await this._session.browser.scroll(amount == null ? 600 : Number(amount));
      return `Scrolled. Position ${pos?.scrollY || 0}px of ${pos?.scrollHeight || '?'}px total.`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserEvaluate(expression) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    if (!expression) return 'Error: browser_evaluate needs an expression.';
    try {
      const val = await this._session.browser.evaluate(String(expression), { awaitPromise: true });
      let out;
      try { out = JSON.stringify(val); } catch { out = String(val); }
      if (out === undefined) out = 'undefined';
      return 'Result: ' + String(out).slice(0, 4000);
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserConsole() {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    const events = this._session.browser.drainEvents(true);
    if (!events.length) return 'No console errors, page exceptions, or failed requests since the last check.';
    return events.map(e => `[${e.kind}] ${e.text}`).join('\n').slice(0, 4000);
  }

  async toolBrowserBack() {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    try {
      const info = await this._session.browser.back();
      return info?.moved
        ? `Went back. Now on: ${info.title || ''} (${info.url || ''}). Call browser_snapshot to see it.`
        : `Nothing to go back to — this is the first page in the browser's history. Still on: ${info?.title || ''} (${info?.url || ''}).`;
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserAccessibility() {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    try {
      const b = this._session.browser;
      const audit = await b.accessibilityAudit();
      const focus = await b.focusOrder();
      return this._formatAccessibility(audit, focus);
    } catch (e) { return 'Error: ' + e.message; }
  }

  // One readable report from the markup audit and the Tab walk. Bounded, so a
  // page with hundreds of problems does not flood the context: the counts are
  // always complete, the examples are capped. It ends by saying what automated
  // checks cannot see, so a clean result is not reported as "accessible".
  _formatAccessibility(audit, focus) {
    const out = [];
    const where = audit && audit.title ? `${audit.title} (${audit.url})` : (audit && audit.url) || 'this page';
    out.push(`Accessibility check of ${where}`);
    const issues = (audit && audit.issues) || [];
    const rank = { serious: 0, moderate: 1, minor: 2 };
    if (!issues.length) {
      out.push(`Markup and contrast: no problems found (${(audit && audit.contrastChecked) || 0} text elements checked for contrast).`);
    } else {
      const by = { serious: 0, moderate: 0, minor: 0 };
      for (const i of issues) by[i.severity] = (by[i.severity] || 0) + 1;
      out.push(`Markup and contrast: ${issues.length} finding${issues.length === 1 ? '' : 's'} — ${by.serious} serious, ${by.moderate} moderate, ${by.minor} minor.`);
      const shown = issues.slice().sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3)).slice(0, 25);
      for (const i of shown) out.push(`  [${i.severity}] ${i.kind} — ${i.where}: ${i.text}`);
      if (issues.length > shown.length) out.push(`  …and ${issues.length - shown.length} more of the same kinds.`);
    }
    if (focus) {
      const seq = focus.sequence || [];
      const name = (s) => `${s.tag}${s.label ? ' "' + s.label + '"' : ''}`;
      out.push(`Keyboard: Tab reached ${seq.length} stop${seq.length === 1 ? '' : 's'}`
        + (focus.complete ? '.' : ` and had not come back round after ${focus.pressed} presses.`));
      if (seq.length) {
        out.push('  Order: ' + seq.slice(0, 15).map((s, k) => `${k + 1} ${name(s)}`).join(' → ') + (seq.length > 15 ? ' → …' : ''));
      } else {
        out.push('  Nothing on the page took keyboard focus — fine for a static page, serious if it has anything to click or fill in.');
      }
      for (const t of focus.traps || []) out.push(`  [serious] Focus is trapped on ${name(t)}: pressing Tab does not move it.`);
      for (const v of focus.invisible || []) out.push(`  [serious] Focus lands on ${name(v)}, which is not visible.`);
      const ni = focus.noIndicator || [];
      if (ni.length) {
        out.push(`  [moderate] ${ni.length} stop${ni.length === 1 ? '' : 's'} show no visible focus indicator (no outline or ring when focused), e.g. ${ni.slice(0, 3).map(name).join(', ')}.`);
      }
    }
    out.push('Automated checks catch only part of what matters: whether alt text is meaningful, whether the reading order makes sense, and how a screen reader actually announces the page still need a person. Report the findings, not a clean bill of health.');
    return out.join('\n');
  }

  // A short, file-safe version of a screen name or a host. Anything outside
  // [a-z0-9._-] becomes a dash, and leading or trailing dots and dashes are cut,
  // so a name like "../../x" cannot climb out of the baselines folder.
  _baselineKey(raw) {
    return String(raw || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60);
  }

  // Where baselines live: the project's own .navy folder when one is open, so
  // they sit with the project they describe (.navy is already kept out of git);
  // Navy's global storage otherwise, for a URL tested with no folder open.
  async _baselineDir() {
    const navy = this.projectRoot ? await this.ensureNavyDir() : null;
    return { dir: path.join(navy || this._globalProjectsDir(), 'playthrough', 'baselines'), inProject: Boolean(navy) };
  }

  // Which site a baseline belongs to. A local dev server's port is not part of
  // its identity: Vite moves from 5173 to 5174 whenever 5173 is taken, and a
  // name that included the port quietly saved a fresh baseline for every screen
  // instead of comparing - a regression check that silently stopped checking.
  // The loopback spellings (localhost, 127.0.0.1, [::1], 0.0.0.0) are one
  // machine, so they share one name too. That holds inside a project's .navy,
  // where every local server is that project's own. With no folder open the
  // baselines are shared by every project, so there the port still tells two
  // local apps apart. A real domain always keeps its port: staging:8443 is not
  // the live site.
  _baselineHost(info, inProject) {
    const host = String((info && info.host) || '').toLowerCase();
    const hostname = String((info && info.hostname) || host.replace(/:\d+$/, '')).toLowerCase();
    if (inProject) {
      if (/^(localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/.test(hostname)) return 'localhost';
      if (/\.localhost$|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) return this._baselineKey(hostname) || 'site';
    }
    return this._baselineKey(host) || 'site';
  }

  async toolBrowserVisualCheck(name, update) {
    if (!this._session.browser?.running) return 'Error: no page open — call browser_navigate first.';
    const key = this._baselineKey(name);
    if (!key) return 'Error: browser_visual_check needs a name for the screen, e.g. "home" or "checkout-form".';
    try {
      const b = this._session.browser;
      const info = await b.evaluate('({ host: location.host, hostname: location.hostname, url: location.href })').catch(() => null);
      const { dir, inProject } = await this._baselineDir();
      const host = this._baselineHost(info, inProject);
      const file = path.join(dir, host + '__' + key + '.png');
      const shot = Buffer.from(await b.captureFixed(), 'base64');
      const existed = fs.existsSync(file);
      if (!existed || update) {
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(file, shot);
        return existed
          ? `Updated the baseline for "${key}" on ${host} to the current screen. Later checks compare against this one.`
          : `No baseline for "${key}" on ${host} yet — saved the current screen as its baseline. Later runs of browser_visual_check("${key}") compare against it.`;
      }
      const d = png.diffImages(png.decodePng(await fs.promises.readFile(file)), png.decodePng(shot));
      if (d.sizeMismatch) {
        return `"${key}" cannot be compared: its baseline is ${d.base.width}x${d.base.height} but the current capture is ${d.current.width}x${d.current.height}. `
          + `If that is expected, call browser_visual_check("${key}", update: true) to re-baseline it.`;
      }
      const pct = (d.ratio * 100).toFixed(d.ratio < 0.01 ? 2 : 1);
      if (d.changed <= VISUAL_NOISE_PIXELS) {
        return `"${key}" matches its baseline (${d.changed} pixel${d.changed === 1 ? '' : 's'} differ — within noise).`;
      }
      const box = d.bbox;
      return {
        __image: {
          mediaType: 'image/png',
          data: png.encodePng(d.diff).toString('base64'),
          caption: `[Screenshot from browser_visual_check — this is a DIFF of "${key}" against its baseline, not a screenshot: the baseline is washed out to pale grey and every changed pixel is solid red. Judge whether the red areas are a regression or an intended change.]`,
        },
        text: `"${key}" CHANGED since its baseline: ${d.changed} pixels (${pct}%) differ, within x ${box.x}–${box.x + box.width - 1}, y ${box.y}–${box.y + box.height - 1} of a ${d.width}x${d.height} capture. `
          + `The attached diff shows where. If the change is intended, call browser_visual_check("${key}", update: true) to accept it as the new baseline; if not, report it as a regression.`,
      };
    } catch (e) { return 'Error: ' + e.message; }
  }

  async toolBrowserClose() {
    if (!this._session.browser) return 'Browser was not open.';
    try { await this._session.browser.close(); } catch {}
    this._session.browser = null;
    return 'Browser closed.';
  }

  // Every open chat's browser, not just the active tab's — for the panel-closed
  // path, where no playthrough anywhere is being watched any more.
  _disposeAllBrowsers() {
    for (const session of this.sessions.values()) {
      if (!session.browser) continue;
      const b = session.browser;
      session.browser = null;
      try { b.close(); } catch {}
    }
  }

  // Tear this chat's browser down without waiting — used on chat clear, where
  // nothing is awaiting a graceful CDP Browser.close.
  _disposeBrowser() {
    if (!this._session.browser) return;
    const b = this._session.browser;
    this._session.browser = null;
    try { b.close(); } catch {}
  }

  // Accept what a user actually types: a bare host ("localhost:3000",
  // "example.com/app") becomes http(s), and anything already a URL is left alone.
  _normalizePlaythroughUrl(raw) {
    const s = String(raw || '').trim().replace(/^['"]|['"]$/g, '');
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    // localhost / 127.x / a bare host:port default to http; a real domain to https.
    const local = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/i.test(s);
    return (local ? 'http://' : 'https://') + s;
  }

  // Is the typed argument an actual URL/host we should open directly, as opposed
  // to prose ("for this webserver", "test the login flow") or nothing at all? A
  // URL is a single token that, once normalised, parses as http(s) AND looks like
  // a URL — has a scheme, a dot, a colon-port, a slash-path, or is loopback — so a
  // bare word like "mysite" is treated as prose, not the host "mysite".
  _argIsExplicitUrl(arg) {
    if (!arg || /\s/.test(arg)) return false;
    const u = this._normalizePlaythroughUrl(arg);
    if (!this._browserUrlOk(u)) return false;
    return /^https?:\/\//i.test(arg) || /[.:/]/.test(arg) || /^(localhost|\[?::1\]?)$/i.test(arg);
  }

  // /playthrough entry point. A URL is OPTIONAL. If the user names one, we play
  // through exactly that; otherwise (the common case) we play through the LOCAL
  // project they're working on — the model figures out whether it's a web app,
  // serves it, and drives it, or tells the user it isn't a web project at all.
  // The browser launches lazily on the first browser_* call, so this method does
  // no I/O beyond deciding which prompt to seed.
  async runPlaythrough(rawArg, queueId = '') {
    const arg = String(rawArg || '').trim().replace(/^['"]|['"]$/g, '');

    // The one input we refuse outright: an explicit non-http(s) scheme
    // (file://, chrome://, …) — it IS a URL, just not one we'll open.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg) && !/^https?:\/\//i.test(arg)) {
      this.view?.webview.postMessage({ type: 'error', message: `Navy: /playthrough can only open http(s) pages — "${arg}" is not one.` });
      return;
    }

    // A URL may be followed by guidance ("/playthrough localhost:3000 test the
    // checkout flow"), so the FIRST token decides the mode and the rest, if any,
    // rides along as a hint. Testing the whole argument would send this to
    // project-discovery with a prompt insisting no URL was given.
    const [first, ...rest] = arg.split(/\s+/).filter(Boolean);
    // The brief is thousands of characters telling the model it has full
    // autonomy. It runs this turn; the chat keeps what was typed - see
    // src/turn-history.js for why the two are kept apart.
    const seeded = { shown: arg ? `/playthrough ${arg}` : '/playthrough' };
    // The person's message appears once the command is accepted, as the text
    // the chat saves - see the /playthrough branch in media/main.js.
    const showIt = () => this.view?.webview.postMessage({ type: 'seededPrompt', text: seeded.shown, queueId });
    if (first && this._argIsExplicitUrl(first)) {
      showIt();
      await this.askNavy(this._playthroughPrompt(this._normalizePlaythroughUrl(first), rest.join(' ')), false, null, [], [], queueId, seeded);
      return;
    }

    // No URL (or free-text guidance) → discover/serve the local project.
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      this.view?.webview.postMessage({ type: 'error', message: 'Navy: open a project folder before running /playthrough (or pass a URL, e.g. /playthrough http://localhost:3000).' });
      return;
    }
    showIt();
    await this.askNavy(this._playthroughDiscoverPrompt(arg), false, null, [], [], queueId, seeded);
  }

  // The shared half of both prompts: the header, the browser toolset, the probe
  // checklist and the report format. Only the goal and the first steps differ
  // between "play through this URL" and "find and play through this project".
  _playthroughCommon() {
    return `You have FULL AUTONOMY: submit forms, follow links, and trigger real actions as needed to exercise the site. (The user was warned this runs against a live browser; you do not need to ask permission for each interaction.)

Tools available to you (a real Chrome window opens on the first browser_navigate). If the browser_* tools are not in your tool list yet, call request_more_tools first — it loads them:
- browser_navigate(url) — go to a page.
- browser_snapshot() — numbered outline of interactive elements + headings + alerts, across every frame (rows inside an iframe say so); the [ref] numbers feed click/type/hover. Re-snapshot after every navigation or page change (refs go stale). Anything it does not list — a drop zone, a plain-div menu, a canvas — can be addressed by CSS selector instead of a ref on any of these tools.
- browser_screenshot() — SEE the page as an image, with automated layout checks measured from the page: overlapping text, text cut off by its box, broken images, invisible text, sideways scrolling, and how much of the page lies below the window. Treat every check finding as a fact to report. Then look at the image for what measuring cannot catch: alignment, spacing, things that look wrong or unfinished. A screenshot shows only the window — scroll and take another until you have seen the whole page. (If you cannot see images, you still get the checks; lean on them, snapshot and evaluate.)
- browser_click(ref), browser_type(ref, text, submit) — interact. Use realistic input; set submit=true to send a form/search. browser_click takes button="right" and clicks=2; browser_type on a <select> chooses the option.
- browser_hover(ref) — open a menu, tooltip or toolbar that only exists under the pointer, then snapshot to reach what appeared.
- browser_press(key) — "Escape", "Tab", "Shift+Tab", "ArrowDown", "Control+k". The keyboard-only paths, and whether the page answers them at all.
- browser_upload(ref, path) — attach a workspace file to a file input; the OS picker cannot be driven, so this is the only way to test an upload.
- browser_drag(from, to) — drag and drop, HTML5 or mouse-driven.
- browser_wait(text|selector, gone, timeout) — wait for what an action loads instead of assuming it arrived.
- browser_viewport(width, height, mobile) — test the responsive layouts: 390x844 is a phone. Screenshot after each change.
- browser_tabs(action, index) — a target=_blank link or window.open is followed automatically and becomes the current tab; this lists, switches and closes them.
- browser_dialog(accept, text) — how alert/confirm/prompt are answered from now on. They are accepted by default, and each is reported by browser_console; pass accept=false to test what a confirm guards.
- browser_network(condition) — "offline" or "slow", to see what the app does when a request cannot complete.
- browser_scroll(amount) — reveal below-the-fold content.
- browser_console() — JavaScript errors, uncaught exceptions, and failed/4xx-5xx requests since the last check. Check it after loads and after actions — these are bugs a user can't see but you can.
- browser_evaluate(expression) — read state you can't see (values, counts, computed styles, localStorage, exposed globals) or verify a functional claim.
- browser_accessibility() — what a screen-reader or keyboard user would hit: missing alt text and labels, unnamed buttons and links, text below WCAG AA contrast, and a real Tab walk of the focus order (traps, invisible focus). Run it on each important screen.
- browser_visual_check(name, update) — visual regression: compares the screen with its saved baseline and attaches a red-on-grey diff of what changed. Give each screen a short, stable name ("home", "checkout"); the first run saves the baseline. Pass update: true only for a change that is intended.
- browser_back(), browser_forward(), browser_close().

Once the page is open:
- Screenshot + snapshot + console to establish the baseline. Scroll down the whole page, screenshotting each window's worth, before moving on.
- Walk the main user journeys: click primary actions, fill and submit at least one form if present, follow key links. After each meaningful step: screenshot, snapshot, and check console.
- Probe for problems a human would catch: broken/missing images, dead or 404 links, layout that overlaps or overflows, forms that accept bad input or give no feedback, obvious accessibility gaps, and any visible security smell (secrets in page/console, mixed content, missing auth checks, sensitive data in the DOM).
- Use the whole toolset where the site calls for it: hover the menus, press Escape on a modal and Tab through a form, upload a file if there is a file input, choose real options in dropdowns, and take at least one pass at phone width (browser_viewport 390x844) — responsive breakage is one of the commonest real defects.
- On each important screen, run browser_accessibility and browser_visual_check (with that screen's stable name).
- When done, call browser_close(), then write the report.

Final report format (as your finish message):
**Playthrough summary:** what you tested and the overall impression.
**Findings:** a numbered list, most severe first. For each: a one-line title, severity (Critical / Major / Minor / Polish), what you observed, and how you found it (which screen/action, quoting the console line or describing the visual). If you found nothing wrong in an area, say the site passed it.
**Accessibility:** what browser_accessibility found, most serious first. Automated checks cover only part of accessibility, so say that rather than calling the site accessible.
**Visual changes:** each screen that differs from its baseline, whether it looks like a regression or an intended change, and any baselines saved for the first time.
**Not covered:** anything you couldn't reach or test, and why.

Be concrete and honest — cite the exact screen or console output. Do not invent issues; if the site works, say so.`;
  }

  _playthroughPrompt(url, hint = '') {
    const hintLine = hint ? `\nThe user added this guidance: "${hint}". Take it into account.\n` : '';
    return `[SYSTEM — PLAYTHROUGH MODE]
You are Navy running an automated, human-style visual QA playthrough of a live website. Your job is to USE the site the way a careful human tester would — look at it, click through it, fill things in, and report what is broken, confusing, or risky.

Target URL: ${url}
${hintLine}
${this._playthroughCommon()}

Start now: call update_plan with the flows you intend to test, then browser_navigate to the target URL.`;
  }

  // Discovery mode: no URL was given, so the target is the user's own project.
  _playthroughDiscoverPrompt(hint) {
    const hintLine = hint ? `\nThe user added this guidance: "${hint}". Take it into account.\n` : '';
    return `[SYSTEM — PLAYTHROUGH MODE]
You are Navy running an automated, human-style visual QA playthrough. No URL was given, so the target is THIS PROJECT — the one open in the workspace. Your job is to get it running in a browser and test it the way a careful human tester would.
${hintLine}
FIRST, determine whether this is even a web project you can open in a browser:
- Look at package.json (a "dev"/"start"/"serve" script; deps like react, vue, svelte, next, vite, angular, express, fastify, flask, django, rails, php), an index.html, or a framework/static-site config. Use list_files / read_file / search_codebase as needed — a few quick reads, not a deep audit.
- If it is NOT a web app that serves an HTTP page (e.g. it's a CLI, a library, a desktop app, a data/ML script), do NOT open a browser. Tell the user plainly: this project isn't a web app you can open in a browser, so a visual playthrough doesn't apply — and briefly say what kind of project it looks like instead. Then finish. Do not invent a website to test.

If it IS a web project, get it running and play through it:
1. Call update_plan with your steps (detect & serve, load & first impression, the main flows, console health).
2. Check whether a dev server is already running for it; if not, start it with run_project and read the local URL it reports (usually http://localhost:PORT). If run_project can't determine how to start it, tell the user what you tried and what command they should run, then stop.
3. browser_navigate to that local URL and run the playthrough.

${this._playthroughCommon()}

Begin now with the web-project check.`;
  }
}

module.exports = { BROWSER_TOOL_METHODS: BrowserToolMethods.prototype, formatLayoutCheck };
