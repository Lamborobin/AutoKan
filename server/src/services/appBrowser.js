const CHANNELS = ['msedge', 'chrome'];
const SCREEN = { width: 1280, height: 800 };
const PAGE_TEXT_MAX_CHARS = 6000;
const CONTROLS_MAX = 150;
const ACTION_TIMEOUT_MS = 5000;
const LOAD_TIMEOUT_MS = 30000;
const REDRAW_MS = 400;

const firstLine = err => String(err?.message || err).split('\n')[0].replace(/^\w+Error: /, '').trim();

function sameOrigin(address, origin) {
  try { return new URL(address).origin === origin; } catch { return false; }
}

async function launchBrowser(headless) {
  const { chromium } = require('playwright-core');
  if (process.env.QA_BROWSER_PATH) return chromium.launch({ executablePath: process.env.QA_BROWSER_PATH, headless });
  for (const channel of CHANNELS) {
    try { return await chromium.launch({ channel, headless }); } catch {}
  }
  throw new Error('No Edge or Chrome browser was found on this computer.');
}

function markControls(max) {
  document.querySelectorAll('[data-autokan-control]').forEach(el => el.removeAttribute('data-autokan-control'));
  const selector = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=radio], [role=switch], [role=option], [contenteditable=""], [contenteditable=true]';
  const visible = el => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const labelOf = el => {
    const byId = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    const text = el.getAttribute('aria-label') || (byId && byId.innerText) || el.closest('label')?.innerText
      || el.innerText || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name')
      || el.querySelector('img[alt]')?.getAttribute('alt') || el.value || '';
    return text.replace(/\s+/g, ' ').trim().slice(0, 80);
  };
  const controls = [];
  for (const el of document.querySelectorAll(selector)) {
    if (controls.length >= max || !visible(el)) continue;
    const number = controls.length + 1;
    el.setAttribute('data-autokan-control', String(number));
    const kind = el.getAttribute('role') || (el.tagName === 'INPUT' ? `input ${el.type}` : el.tagName.toLowerCase());
    const control = { control: number, kind, label: labelOf(el) };
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && el.type !== 'password' && el.value) control.value = String(el.value).slice(0, 80);
    if (el.type === 'checkbox' || el.type === 'radio') control.checked = el.checked;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') control.disabled = true;
    controls.push(control);
  }
  return controls;
}

async function openApp({ url, headless = true }) {
  const origin = new URL(url).origin;
  const browser = await launchBrowser(headless);
  let loggingIn = false;
  const blocked = [];
  try {
    const context = await browser.newContext({ viewport: SCREEN });
    await context.route('**/*', route => {
      const request = route.request();
      if (request.isNavigationRequest() && !loggingIn && !sameOrigin(request.url(), origin)) {
        blocked.push(request.url());
        return route.fulfill({ status: 204 });
      }
      return route.continue();
    });
    const page = await context.newPage();
    context.on('page', other => { if (other !== page && !loggingIn) other.close().catch(() => {}); });
    try {
      await page.goto(url, { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS });
    } catch (err) {
      throw new Error(`${url} does not answer (${firstLine(err)}). Check that the app is running there.`);
    }

    const settle = () => page.waitForLoadState('load', { timeout: ACTION_TIMEOUT_MS }).catch(() => {});
    const where = async () => {
      const result = { address: page.url(), title: await page.title().catch(() => '') };
      if (blocked.length) result.blocked = `Only the test environment may be opened, so these were stopped: ${blocked.splice(0).join(', ')}`;
      return result;
    };
    const control = number => page.locator(`[data-autokan-control="${Number(number)}"]`).first();
    const act = async work => {
      try {
        await work();
        await settle();
        return where();
      } catch (err) {
        return { error: `${firstLine(err)}. Look at the page again to get the current controls.` };
      }
    };

    return {
      origin,
      async look() {
        await page.waitForTimeout(REDRAW_MS);
        const controls = await page.evaluate(markControls, CONTROLS_MAX);
        const text = (await page.evaluate(() => document.body?.innerText || '')).slice(0, PAGE_TEXT_MAX_CHARS);
        const screenshot = (await page.screenshot({ type: 'jpeg', quality: 70, animations: 'disabled' })).toString('base64');
        return { ...(await where()), screen: page.viewportSize(), text, controls, screenshot };
      },
      openPage(address) {
        let target;
        try { target = new URL(address || '/', origin); } catch { return { error: 'That is not an address.' }; }
        if (target.origin !== origin) return { error: `Only pages of the test environment can be opened: ${origin}` };
        return act(() => page.goto(target.href, { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS }));
      },
      click(number) {
        return act(() => control(number).click({ timeout: ACTION_TIMEOUT_MS }));
      },
      type(number, text, pressEnter) {
        return act(async () => {
          const field = control(number);
          await field.fill(String(text ?? ''), { timeout: ACTION_TIMEOUT_MS }).catch(async () => {
            await field.click({ timeout: ACTION_TIMEOUT_MS });
            await page.keyboard.type(String(text ?? ''));
          });
          if (pressEnter) await field.press('Enter', { timeout: ACTION_TIMEOUT_MS });
        });
      },
      choose(number, option) {
        return act(() => control(number).selectOption({ label: String(option) }, { timeout: ACTION_TIMEOUT_MS })
          .catch(() => control(number).selectOption(String(option), { timeout: ACTION_TIMEOUT_MS })));
      },
      pressKey(key) {
        return act(() => page.keyboard.press(String(key)));
      },
      scroll(direction) {
        return act(() => page.mouse.wheel(0, direction === 'up' ? -600 : 600));
      },
      async setScreen(width, height) {
        const size = {
          width: Math.min(Math.max(Math.round(Number(width) || SCREEN.width), 320), 1920),
          height: Math.min(Math.max(Math.round(Number(height) || SCREEN.height), 480), 1200),
        };
        await page.setViewportSize(size);
        return { ...(await where()), screen: size };
      },
      startLogin() {
        loggingIn = true;
      },
      async endLogin() {
        loggingIn = false;
        for (const other of context.pages()) if (other !== page) await other.close().catch(() => {});
        if (!sameOrigin(page.url(), origin)) await page.goto(url, { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS }).catch(() => {});
        return sameOrigin(page.url(), origin);
      },
      async saveScreenshot(file) {
        await page.screenshot({ path: file, type: 'png', animations: 'disabled' });
      },
      close: () => browser.close(),
    };
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
}

module.exports = { openApp, sameOrigin, SCREEN };
