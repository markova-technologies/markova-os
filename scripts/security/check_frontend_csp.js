#!/usr/bin/env node
/**
 * Stage 3 Playwright CSP Verification Gate (Phase B2)
 * Serves built `apps/client-dashboard/dist` and `apps/admin-dashboard/dist`
 * with their production `vercel.json` HTTP security headers injected, opens
 * `/login` and `/` in headless Chromium, and fails on ANY CSP violation.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium } = require('@playwright/test');

const ROOT = path.resolve(__dirname, '..', '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.woff2': 'font/woff2',
};

function startStaticAppServer(appDir, cspOverrideHeaderName) {
  const distDir = path.join(ROOT, appDir, 'dist');
  const vercelCfg = JSON.parse(fs.readFileSync(path.join(ROOT, appDir, 'vercel.json'), 'utf8'));
  const rootHeaderRule = vercelCfg.headers.find((h) => h.source === '/(.*)');
  const baseHeaders = {};
  for (const h of rootHeaderRule.headers) {
    if (h.key.toLowerCase() === 'content-security-policy' && cspOverrideHeaderName) {
      baseHeaders[cspOverrideHeaderName] = h.value;
    } else {
      baseHeaders[h.key] = h.value;
    }
  }

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = (req.url || '/').split('?')[0];
      if (reqUrl.startsWith('/v1/') || reqUrl.startsWith('/api/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      let filePath = path.join(distDir, reqUrl === '/' ? 'index.html' : reqUrl);
      if (!filePath.startsWith(distDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(distDir, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      const headers = { ...baseHeaders, 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' };
      // Omit upgrade-insecure-requests on http://127.0.0.1 local static test server so loopback assets resolve over HTTP
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase().startsWith('content-security-policy')) {
          headers[k] = headers[k].replace(/;\s*upgrade-insecure-requests/gi, '');
        }
      }
      res.writeHead(200, headers);
      fs.createReadStream(filePath).pipe(res);
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function auditAppCsp(browser, appDir, routes) {
  const { server, baseUrl } = await startStaticAppServer(appDir, 'Content-Security-Policy');
  const violations = [];
  const context = await browser.newContext();
  const page = await context.newPage();

  page.on('console', (msg) => {
    if (msg.type() === 'error' && /content security policy|refused to/i.test(msg.text())) {
      violations.push(`[console] ${msg.text()}`);
    }
  });
  await page.exposeFunction('__recordCspViolation', (v) => {
    violations.push(`[violation] directive=${v.violatedDirective} blocked=${v.blockedURI}`);
  });
  await page.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', (e) => {
      window.__recordCspViolation({
        violatedDirective: e.violatedDirective,
        blockedURI: e.blockedURI,
      });
    });
  });

  // Intercept external Google Fonts stylesheet requests cleanly so offline environments don't trigger network console noise,
  // while STILL enforcing CSP checks before fetch!
  await page.route('https://fonts.googleapis.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', body: '/* mocked font css */' }),
  );
  await page.route('https://fonts.gstatic.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'font/woff2', body: '' }),
  );

  try {
    for (const r of routes) {
      await page.goto(`${baseUrl}${r}`, { waitUntil: 'load', timeout: 20000 });
      await page.waitForTimeout(1000);
    }
  } finally {
    await context.close();
    server.close();
  }

  return violations;
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const clientViolations = await auditAppCsp(browser, 'apps/client-dashboard', ['/', '/login']);
    const adminViolations = await auditAppCsp(browser, 'apps/admin-dashboard', ['/', '/login']);

    const all = [
      ...clientViolations.map((v) => `client-dashboard: ${v}`),
      ...adminViolations.map((v) => `admin-dashboard: ${v}`),
    ];
    if (all.length > 0) {
      console.error('CSP VIOLATIONS DETECTED:\n' + all.join('\n'));
      process.exit(1);
    }
    console.log('[PASS] Playwright CSP check: 0 violations across client-dashboard and admin-dashboard (/, /login)');
  } finally {
    await browser.close();
  }
})();
