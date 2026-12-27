import { WINDOW_DRAFT_PREFIX } from '@24hours/shared';

// Served before authentication. Keep all styles, icons and behavior inside
// the nonce-protected document so the renderer bundle stays private.
const en = {
  title: 'Sign in to your workbench',
  token: 'Access token',
  placeholder: 'Paste your access token',
  show: 'Show token',
  hide: 'Hide token',
  submit: 'Sign in',
  pending: 'Signing in…',
  help: 'Where do I find my token?',
  hint: 'Use the value of TWENTYFOUR_AUTH_TOKEN on the machine running 24hours, or ask the person who set up this workbench.',
  required: 'Enter your access token to continue.',
  invalid: 'That token didn’t match. Check the address and token, then try again.',
  limited: 'Too many attempts. Wait for the countdown before trying again.',
  retry: 'Retry in {seconds}s',
  origin: 'Sign in from the original workbench address.',
  network: 'Couldn’t reach the workbench. Check your connection and try again.',
  session: 'Couldn’t save your session. Allow cookies for this address, then try again.',
  unavailable: 'Sign-in is unavailable right now. Try again shortly.',
};

const zh: Record<keyof typeof en, string> = {
  title: '登录工作台',
  token: '访问令牌',
  placeholder: '粘贴访问令牌',
  show: '显示令牌',
  hide: '隐藏令牌',
  submit: '登录',
  pending: '正在登录…',
  help: '在哪里找到访问令牌？',
  hint: '使用运行 24hours 的机器上配置的 TWENTYFOUR_AUTH_TOKEN，或向工作台管理员获取。',
  required: '请输入访问令牌。',
  invalid: '令牌不匹配，请核对工作台地址和令牌后重试。',
  limited: '尝试次数过多，请在倒计时结束后重试。',
  retry: '{seconds} 秒后重试',
  origin: '请从工作台的原始地址登录。',
  network: '无法连接工作台，请检查网络连接后重试。',
  session: '无法保存登录状态，请允许此地址使用 Cookie 后重试。',
  unavailable: '暂时无法登录，请稍后重试。',
};

export function renderWebLoginHtml(nonce: string): string {
  const messages = JSON.stringify({ en, 'zh-CN': zh }).replaceAll('<', '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>24hours</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
      --bg: #f5f6f8;
      --card: #fff;
      --field: #fafbfc;
      --border: #dfe2e8;
      --text: #191d26;
      --muted: #575e70;
      --focus: #2556cc;
      --primary: #224ec7;
      --danger: #b22037;
      --shadow: 0 12px 40px #1b25360b, 0 2px 5px #1b253607;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #191c21;
        --card: #242830;
        --field: #1b1e24;
        --border: #393f4b;
        --text: #f2f4f8;
        --muted: #b8c0ce;
        --focus: #a9cafa;
        --primary: #40587b;
        --danger: #ff9da8;
        --shadow: 0 16px 48px #0003;
      }
    }
    * { box-sizing: border-box; }
    body {
      display: grid;
      place-items: center;
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      padding: clamp(14px, 4vw, 36px);
      font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      color: var(--text);
      background: var(--bg);
    }
    main {
      width: min(100%, 408px);
      min-width: 0;
      padding: clamp(20px, 5vw, 30px);
      border: 1px solid var(--border);
      background: var(--card);
      border-radius: 16px;
      box-shadow: var(--shadow);
    }
    header, .brand, .address, .field, button { display: flex; align-items: center; }
    header { justify-content: space-between; gap: 12px; }
    .brand { gap: 7px; margin-left: -3px; font-weight: 650; font-size: 16px; letter-spacing: -.04em; }
    h1 { margin: 24px 0 6px; font-size: 22px; letter-spacing: -.025em; line-height: 1.35; }
    .address, #language, #visibility, details { color: var(--muted); font-size: 13px; }
    .address { margin: 0 0 24px; gap: 7px; }
    #host { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; overflow-wrap: anywhere; }
    label { display: block; margin-bottom: 7px; font-weight: 550; font-size: 13px; }
    .field { border: 1px solid var(--border); background: var(--field); border-radius: 9px; }
    .field:focus-within { border-color: var(--focus); box-shadow: 0 0 0 3px color-mix(in srgb, var(--focus) 14%, transparent); }
    .field:has([aria-invalid=true]) { border-color: var(--danger); }
    input { width: 100%; min-width: 0; min-height: 44px; padding: 8px 0 8px 12px; color: var(--text); background: transparent; border: 0; outline: none; font-size: 16px; }
    input::placeholder { color: var(--muted); font: 14px system-ui, sans-serif; }
    button { gap: 6px; justify-content: center; min-height: 44px; padding: 0 10px; border: 0; border-radius: 8px; font: inherit; font-weight: 600; color: inherit; background: none; }
    button, summary { cursor: pointer; }
    button:disabled { cursor: default; opacity: .68; }
    button:focus-visible, summary:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
    #language { min-height: 36px; margin-right: -8px; }
    #visibility { position: relative; width: 44px; flex: none; }
    #visibility[aria-pressed=true]::after { position: absolute; content: ''; width: 22px; height: 1.5px; transform: rotate(45deg); background: currentColor; }
    #visibility:hover, #language:hover { color: var(--text); background: var(--bg); }
    #submit-btn { margin-top: 16px; width: 100%; background: var(--primary); color: white; }
    #submit-btn:enabled:hover { filter: brightness(1.1); }
    #error-box { color: var(--danger); font-size: 13px; }
    #error-box:not(:empty) { margin-top: 10px; }
    svg { flex: none; }
    details { border-top: 1px solid var(--border); margin-top: 22px; padding-top: 12px; overflow-wrap: anywhere; }
    summary { padding: 6px 0; }
    summary:hover { color: var(--text); }
    details p { margin: 4px 0; line-height: 1.65; }
    @media (max-height: 460px) {
      body { padding: 8px 14px; }
      main { padding: 12px 20px; }
      h1 { margin-top: 4px; font-size: 19px; }
      .address { margin-bottom: 10px; }
      details { margin-top: 10px; padding-top: 2px; }
      #submit-btn { margin-top: 10px; }
    }
    @media (forced-colors: active) {
      button, input:focus { outline: 1px solid ButtonText; }
      button:focus-visible, input:focus { outline: 2px solid Highlight; }
    }
  </style>
</head>
<body>
  <main aria-labelledby="title">
    <header>
      <div class="brand">
        <!-- Embedded copy of the workbench mark. Static assets require a session. -->
        <svg width="28" height="28" viewBox="0 0 64 64" aria-hidden="true">
          <defs><mask id="face" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
            <rect width="64" height="64" fill="white"/><ellipse cx="22.5" cy="35.5" rx="7.7" ry="8"/>
            <rect x="36" y="36" width="12" height="4"/><path d="M29.4 42.6h5.8L32.3 48Z"/>
          </mask></defs>
          <path mask="url(#face)" fill="currentColor" d="M7 11 Q14 18.5 25 21.8 Q32 19.2 39 21.8 Q50 18.5 57 11 Q57.5 22 51 28 Q53.4 27.8 55.6 26.5 Q55.1 29.6 53.4 32.2 C58.1 45.1 45.8 55.5 32 55.5 C18.2 55.5 5.9 45.1 10.6 32.2 Q8.9 29.6 8.4 26.5 Q10.6 27.8 13 28 Q6.5 22 7 11 Z"/>
          <circle cx="24.3" cy="35.1" r="3.2" fill="currentColor"/>
        </svg>
        24hours
      </div>
      <button type="button" id="language" disabled></button>
    </header>
    <h1 id="title" data-key="title">Sign in to your workbench</h1>
    <p class="address">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="15" height="15" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v3M7 20h10"/></svg>
      <bdi id="host" dir="ltr"></bdi>
    </p>
    <noscript>Enable JavaScript to sign in. 请启用 JavaScript 后登录。</noscript>
    <form id="login-form" method="post" action="/api/auth/login" autocomplete="off" novalidate>
      <label for="token-input" data-key="token">Access token</label>
      <div class="field">
        <input id="token-input" type="password" autocomplete="current-password" autocapitalize="none"
          autocorrect="off" spellcheck="false" aria-describedby="error-box" required disabled />
        <button type="button" id="visibility" aria-pressed="false" disabled>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path d="M2 12c1.5-4 5.5-7 10-7s8.5 3 10 7c-1.5 4-5.5 7-10 7s-8.5-3-10-7Z"/><circle cx="12" cy="12" r="3"/>
          </svg>
        </button>
      </div>
      <div id="error-box" role="alert"></div>
      <button id="submit-btn" type="submit" disabled>Sign in</button>
    </form>
    <details><summary data-key="help"></summary><p data-key="hint"></p></details>
  </main>

  <script nonce="${nonce}">
    (function () {
      const messages = ${messages};
      const form = document.getElementById('login-form');
      const input = document.getElementById('token-input');
      const submit = document.getElementById('submit-btn');
      const language = document.getElementById('language');
      const visibility = document.getElementById('visibility');
      const alert = document.getElementById('error-box');
      // A direct reload may land here after an expired cookie, before the
      // workbench gets a chance to clear its previous session.
      try {
        for (let n = sessionStorage.length - 1; n >= 0; n--) {
          const name = sessionStorage.key(n);
          if (name && name.startsWith(${JSON.stringify(WINDOW_DRAFT_PREFIX)})) sessionStorage.removeItem(name);
        }
      } catch {}
      const key = '24hours:locale';
      let preferred;
      try { preferred = localStorage.getItem(key); } catch {}
      let locale = preferred === 'en' || preferred === 'zh-CN' ? preferred : /^zh/i.test(navigator.language) ? 'zh-CN' : 'en';
      let busy = false;
      let retryAt = 0;
      let timer;
      let error;
      document.getElementById('host').textContent = location.host;

      function mask(visible) {
        input.type = visible ? 'text' : 'password';
        visibility.setAttribute('aria-pressed', String(visible));
        visibility.title = messages[locale][visible ? 'hide' : 'show'];
        visibility.setAttribute('aria-label', visibility.title);
      }

      function updateButton() {
        const remaining = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
        const t = messages[locale];
        submit.disabled = busy || remaining > 0;
        submit.textContent = remaining ? t.retry.replace('{seconds}', remaining) : busy ? t.pending : t.submit;
        clearTimeout(timer);
        if (remaining) timer = setTimeout(updateButton, 1000);
        else if (error === 'limited') showError();
      }

      function showError(reason) {
        error = reason;
        alert.textContent = reason ? messages[locale][reason] : '';
        input.setAttribute('aria-invalid', String(reason === 'invalid' || reason === 'required'));
      }

      function render() {
        const t = messages[locale];
        document.documentElement.lang = locale;
        document.title = t.title + ' · 24hours';
        document.querySelectorAll('[data-key]').forEach(node => { node.textContent = t[node.dataset.key]; });
        language.lang = locale === 'en' ? 'zh-CN' : 'en';
        language.textContent = locale === 'en' ? '中文' : 'English';
        input.placeholder = t.placeholder;
        mask(false);
        showError(error);
        updateButton();
      }

      language.addEventListener('click', function () {
        locale = language.lang;
        try { localStorage.setItem(key, locale); } catch {}
        render();
      });
      visibility.addEventListener('click', function () { mask(input.type === 'password'); });
      window.addEventListener('blur', () => mask(false));
      window.addEventListener('pagehide', function () {
        mask(false);
        input.value = '';
      });
      input.addEventListener('input', () => { if (error && error !== 'limited') showError(); });
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (busy || retryAt > Date.now()) return;
        const token = input.value.trim();
        if (!token) {
          showError('required');
          input.focus();
          return;
        }
        mask(false);
        showError();
        busy = true;
        input.readOnly = true;
        visibility.disabled = true;
        form.setAttribute('aria-busy', 'true');
        updateButton();
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        let signedIn = false;
        try {
          const options = { credentials: 'same-origin', signal: controller.signal, cache: 'no-store' };
          const response = await fetch('/api/auth/login', {
            ...options, method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token })
          });
          if (response.status === 429) {
            const seconds = Number(response.headers.get('Retry-After'));
            retryAt = Date.now() + 1000 * (Number.isFinite(seconds) && seconds > 0 ? seconds : 60);
            showError('limited');
          } else if (!response.ok) {
            showError(response.status === 401 ? 'invalid' : response.status === 403 ? 'origin' : 'unavailable');
          } else {
            const session = await fetch('/api/auth/session', options);
            if (session.ok && (await session.json()).authenticated === true) {
              signedIn = true;
              input.value = '';
              location.reload();
            } else {
              showError('session');
            }
          }
        } catch {
          showError('network');
        } finally {
          clearTimeout(timeout);
          if (!signedIn) {
            busy = false;
            input.readOnly = false;
            visibility.disabled = false;
            form.removeAttribute('aria-busy');
            updateButton();
            if (error === 'invalid') {
              input.focus();
              input.select();
            }
          }
        }
      });
      render();
      input.disabled = false;
      visibility.disabled = false;
      language.disabled = false;
      if (window.matchMedia('(pointer: fine)').matches) input.focus({ preventScroll: true });
    })();
  </script>
</body>
</html>`;
}
