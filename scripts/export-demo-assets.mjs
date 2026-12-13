#!/usr/bin/env node
/**
 * Exports EN + ZH sets of 4 crisp 2x Retina preview PNGs (8 total) into:
 *   - `docs/assets/preview-{today,calendar,insights,share-cards}.png` (English)
 *   - `docs/assets/zh/preview-{today,calendar,insights,share-cards}.png` (Chinese)
 * Backed by 100% synthetic demo data (`seedDemoDatabase`). Zero real sessions are ever touched.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [major, minor] = process.versions.node.split('.').map(Number);

if (major === 22 && minor < 18 && !process.execArgv.includes('--experimental-strip-types')) {
  const res = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: 'inherit', env: process.env },
  );
  process.exit(res.status ?? 1);
}

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_PATH, join(rootDir, 'package.json')].filter(Boolean);
  for (const from of candidates) {
    try {
      const req = createRequire(from);
      return req('playwright');
    } catch {
      // try next
    }
  }
  throw new Error('Playwright not found. Set PLAYWRIGHT_PATH or install playwright.');
}

async function captureLocaleSet(browser, baseUrl, tz, locale, outDir) {
  mkdirSync(outDir, { recursive: true });
  const isZh = locale === 'zh';
  const context = await browser.newContext({
    viewport: { width: 1360, height: 860 },
    deviceScaleFactor: 2,
    timezoneId: tz,
    locale: isZh ? 'zh-CN' : 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript((lg) => {
      localStorage.setItem('idid_lang_v1', lg);
      localStorage.setItem('idid_theme_v1', 'light');
      localStorage.removeItem('idid.insights.readIds');
    }, locale);

    // 1. Today page (Light)
    await page.goto(`${baseUrl}/today`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.today-timeline');
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(outDir, 'preview-today.png') });

    // 2. Calendar Week View
    await page.goto(`${baseUrl}/calendar?tab=week`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.page-review');
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(outDir, 'preview-calendar.png') });

    // 3. Insights Page (30D view: vibrant 12-week heatmap + full 24h rhythm + 4-lens reflections)
    await page.goto(`${baseUrl}/insights`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.insight-lens-bar');
    await page.locator('.mac-seg-btn', { hasText: isZh ? '近 30 天' : '30D' }).click();
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(outDir, 'preview-insights.png') });

    // 4. Side-by-side Light + Dark Focus Share Cards
    await page.getByRole('button', { name: isZh ? '画像卡' : 'Share Card' }).click();
    await page.waitForSelector('.share-card-preview');
    await page.waitForTimeout(200);
    const lightPng = await page.locator('.share-card-preview').screenshot();

    await page.locator('.modal-sheet button', { hasText: isZh ? '深色' : 'Dark' }).click();
    await page.waitForTimeout(200);
    const darkPng = await page.locator('.share-card-preview').screenshot();

    const compositePage = await context.newPage();
    await compositePage.setViewportSize({ width: 1200, height: 680 });
    await compositePage.setContent(`
      <!doctype html>
      <html lang="${isZh ? 'zh-CN' : 'en'}">
        <head>
          <meta charset="utf-8" />
          <style>
            * { box-sizing: border-box; margin: 0; padding: 0; }
            body {
              width: 1200px;
              height: 680px;
              display: flex;
              align-items: center;
              justify-content: center;
              gap: 36px;
              padding: 40px;
              background: linear-gradient(135deg, #f3f5f9 0%, #e9eef6 50%, #f5f5f7 100%);
              font-family: ${
                isZh
                  ? '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif'
                  : '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Noto Sans CJK SC", sans-serif'
              };
            }
            .card-frame {
              border-radius: 18px;
              overflow: hidden;
              box-shadow: 0 22px 54px rgba(15, 23, 42, 0.14), 0 4px 14px rgba(15, 23, 42, 0.06);
              display: flex;
              max-height: 600px;
            }
            .card-frame img {
              display: block;
              width: 530px;
              height: auto;
            }
          </style>
        </head>
        <body>
          <div class="card-frame"><img src="data:image/png;base64,${lightPng.toString('base64')}" /></div>
          <div class="card-frame"><img src="data:image/png;base64,${darkPng.toString('base64')}" /></div>
        </body>
      </html>
    `);
    await compositePage.waitForTimeout(150);
    await compositePage.screenshot({ path: join(outDir, 'preview-share-cards.png') });
    await compositePage.close();

    const relPrefix = isZh ? 'docs/assets/zh' : 'docs/assets';
    for (const f of ['preview-today.png', 'preview-calendar.png', 'preview-insights.png', 'preview-share-cards.png']) {
      const sz = readFileSync(join(outDir, f)).length;
      console.log(`exported ${relPrefix}/${f} (${(sz / 1024).toFixed(1)} KB)`);
    }
  } finally {
    await context.close();
  }
}

async function renderSvgIconsToPng(browser, assetsDir) {
  const context = await browser.newContext({
    viewport: { width: 512, height: 512 },
    deviceScaleFactor: 1,
  });
  try {
    for (const variant of ['icon-light', 'icon-dark']) {
      const svg = readFileSync(join(assetsDir, `${variant}.svg`), 'utf8');
      const page = await context.newPage();
      await page.setContent(`
        <!doctype html>
        <html>
          <head>
            <style>
              * { margin: 0; padding: 0; box-sizing: border-box; }
              html, body { width: 512px; height: 512px; background: transparent; overflow: hidden; }
              svg { width: 512px; height: 512px; display: block; }
            </style>
          </head>
          <body>${svg}</body>
        </html>
      `);
      const outPath = join(assetsDir, `${variant}.png`);
      await page.screenshot({ path: outPath, omitBackground: true });
      await page.close();
      console.log(`exported docs/assets/${variant}.png (${(readFileSync(outPath).length / 1024).toFixed(1)} KB)`);
    }
  } finally {
    await context.close();
  }
}

function buildSocialPreviewHtml(assetsDir, locale = 'en') {
  const isZh = locale === 'zh';
  const iconSvg = readFileSync(join(assetsDir, 'icon-light.svg'), 'utf8');
  const previewPath = isZh ? join(assetsDir, 'zh', 'preview-calendar.png') : join(assetsDir, 'preview-calendar.png');
  const previewB64 = readFileSync(previewPath).toString('base64');
  const winUrl = '127.0.0.1:3777/calendar';
  const imgCropCss = 'width: 874px; height: auto; margin-left: -154px; margin-top: -8px;';
  const subtitleHtml = isZh
    ? '汇总你的所有 AI 对话，随时回顾与复盘'
    : 'A local work log &amp; review tool for all your AI coding agents.';
  const metaHtml = isZh
    ? '100% 本地 &nbsp;·&nbsp; 多机汇总 &nbsp;·&nbsp; 内置 MCP'
    : '100% Local &nbsp;·&nbsp; Multi-Machine &nbsp;·&nbsp; Built-in MCP';
  const fontFamily = isZh
    ? '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", sans-serif'
    : '-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Inter", "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif';
  return `
      <!doctype html>
      <html lang="${isZh ? 'zh-CN' : 'en'}">
        <head>
          <meta charset="utf-8" />
          <style>
            * { box-sizing: border-box; margin: 0; padding: 0; }
            html, body {
              width: 1280px;
              height: 640px;
              overflow: hidden;
              font-family: ${fontFamily};
              -webkit-font-smoothing: antialiased;
              background: linear-gradient(135deg, #FAFAFC 0%, #F3F6FB 58%, #ECEFF6 100%);
              color: #18181B;
            }
            .canvas {
              width: 1280px;
              height: 640px;
              display: flex;
              position: relative;
              overflow: hidden;
            }
            .canvas::after {
              content: "";
              position: absolute;
              inset: 0;
              border: 1px solid rgba(24, 24, 27, 0.06);
              pointer-events: none;
            }
            .left {
              width: 540px;
              flex-shrink: 0;
              padding: 66px 28px 56px 68px;
              display: flex;
              flex-direction: column;
              justify-content: space-between;
              z-index: 2;
            }
            .brand-row {
              display: flex;
              align-items: center;
              gap: 18px;
            }
            .app-icon {
              width: 68px;
              height: 68px;
              flex-shrink: 0;
              filter: drop-shadow(0 10px 22px rgba(15, 23, 42, 0.09)) drop-shadow(0 2px 5px rgba(15, 23, 42, 0.05));
            }
            .app-icon svg {
              width: 68px;
              height: 68px;
              display: block;
            }
            .wordmark {
              font-size: 50px;
              font-weight: 700;
              letter-spacing: -0.045em;
              line-height: 1;
              color: #18181B;
            }
            .tagline {
              margin-top: 32px;
              font-size: 30px;
              font-weight: 650;
              letter-spacing: -0.028em;
              line-height: 1.2;
              color: #18181B;
            }
            .tagline .ai {
              color: #2563EB;
            }
            .subtitle {
              margin-top: 14px;
              font-size: 18.5px;
              font-weight: 450;
              line-height: 1.55;
              color: #52525B;
              max-width: 416px;
            }
            .bottom-block {
              display: flex;
              flex-direction: column;
              gap: 14px;
            }
            .agents {
              display: flex;
              flex-wrap: wrap;
              gap: 8px;
              max-width: 430px;
            }
            .pill {
              display: inline-flex;
              align-items: center;
              gap: 6px;
              height: 30px;
              padding: 0 11px;
              border-radius: 999px;
              background: rgba(255, 255, 255, 0.88);
              border: 1px solid rgba(24, 24, 27, 0.08);
              box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
              font-size: 12.5px;
              font-weight: 550;
              color: #27272A;
            }
            .pill svg {
              width: 13px;
              height: 13px;
              flex-shrink: 0;
            }
            .meta {
              font-size: 12.5px;
              font-weight: 500;
              color: #71717A;
              letter-spacing: 0.01em;
            }
            .right {
              flex: 1;
              position: relative;
              overflow: hidden;
            }
            .window {
              position: absolute;
              top: 38px;
              left: 8px;
              width: 716px;
              height: 580px;
              border-radius: 16px;
              background: #FFFFFF;
              border: 1px solid rgba(24, 24, 27, 0.09);
              box-shadow:
                0 30px 72px -18px rgba(15, 23, 42, 0.18),
                0 6px 18px -4px rgba(15, 23, 42, 0.06);
              overflow: hidden;
              display: flex;
              flex-direction: column;
            }
            .win-bar {
              height: 30px;
              flex-shrink: 0;
              padding: 0 14px;
              display: flex;
              align-items: center;
              gap: 6px;
              background: #FAFAFB;
              border-bottom: 1px solid #EBEBEF;
            }
            .win-dot {
              width: 8px;
              height: 8px;
              border-radius: 50%;
              background: #DDDDE3;
            }
            .win-url {
              margin-left: 8px;
              font-family: "SF Mono", ui-monospace, Menlo, monospace;
              font-size: 11px;
              color: #9A9AA3;
            }
            .win-body {
              flex: 1;
              overflow: hidden;
              position: relative;
              background: #FFFFFF;
            }
            .win-body::after {
              content: "";
              position: absolute;
              left: 0;
              right: 0;
              bottom: 0;
              height: 54px;
              background: linear-gradient(to bottom, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, 0.88) 72%, #FFFFFF 100%);
              pointer-events: none;
            }
            .win-body img {
              display: block;
              ${imgCropCss}
            }
          </style>
        </head>
        <body>
          <div class="canvas">
            <div class="left">
              <div>
                <div class="brand-row">
                  <div class="app-icon">${iconSvg}</div>
                  <div class="wordmark">idid</div>
                </div>
                <div class="tagline">I did. <span class="ai">AI did.</span></div>
                <div class="subtitle">${subtitleHtml}</div>
              </div>
              <div class="bottom-block">
                <div class="agents">
                  <span class="pill">
                    <svg viewBox="0 0 24 24" fill="#D97757"><path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889Z"/></svg>
                    Claude Code
                  </span>
                  <span class="pill">
                    <svg viewBox="0 0 24 24" fill="#18181B"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>
                    Codex
                  </span>
                  <span class="pill">
                    <svg viewBox="-0.5 0.5 25 23.5" fill="#3186FF" fill-rule="evenodd"><path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z"/></svg>
                    Antigravity
                  </span>
                  <span class="pill">
                    <svg viewBox="-32.18 0 320.36 320.36" fill="none"><path fill="#3F3F46" fill-opacity="0.35" d="M191.985 256.287H63.983V128.144h128.002z"/><path fill="#3F3F46" fill-rule="evenodd" d="M256 320.357H0V0h256zM192.001 64.072H63.999v192.214h128.002z"/></svg>
                    OpenCode
                  </span>
                  <span class="pill">
                    <svg viewBox="0 0 24 24" fill="#4D6BFE"><path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 0 1-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 0 0-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 0 1-.465.137 9.597 9.597 0 0 0-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 0 0 1.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 0 1 1.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614z"/></svg>
                    DSH
                  </span>
                  <span class="pill">
                    <svg viewBox="120 120 560 560" fill="none"><path fill="#52525B" fill-rule="evenodd" d="M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z"/><path fill="#52525B" d="M517.36 400 H634.72 V634.72 H517.36 Z"/></svg>
                    Pi
                  </span>
                </div>
                <div class="meta">${metaHtml}</div>
              </div>
            </div>

            <div class="right">
              <div class="window">
                <div class="win-bar">
                  <span class="win-dot"></span>
                  <span class="win-dot"></span>
                  <span class="win-dot"></span>
                  <span class="win-url">${winUrl}</span>
                </div>
                <div class="win-body">
                  <img src="data:image/png;base64,${previewB64}" alt="idid preview" />
                </div>
              </div>
            </div>
          </div>
        </body>
      </html>
    `;
}

async function renderSocialPreview(browser, assetsDir, locale = 'en') {
  const isZh = locale === 'zh';
  const outDir = isZh ? join(assetsDir, 'zh') : assetsDir;
  mkdirSync(outDir, { recursive: true });
  const outFile = 'social-preview.png';
  const html = buildSocialPreviewHtml(assetsDir, locale);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 640 },
    deviceScaleFactor: 2,
    locale: isZh ? 'zh-CN' : 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.setContent(html);
    await page.waitForTimeout(150);
    const outPath = join(outDir, outFile);
    await page.screenshot({ path: outPath });
    await page.close();
    const relOut = isZh ? `docs/assets/zh/${outFile}` : `docs/assets/${outFile}`;
    console.log(`exported ${relOut} (${(readFileSync(outPath).length / 1024).toFixed(1)} KB)`);
  } finally {
    await context.close();
  }
}

function renderSocialPreviewWithChromeCli(chromeBin, assetsDir, locale = 'en') {
  const isZh = locale === 'zh';
  const outDir = isZh ? join(assetsDir, 'zh') : assetsDir;
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'social-preview.png');
  const tmpDir = mkdtempSync(join(tmpdir(), 'idid-social-'));
  try {
    const htmlPath = join(tmpDir, `social-${locale}.html`);
    const profileDir = join(tmpDir, 'profile');
    writeFileSync(htmlPath, buildSocialPreviewHtml(assetsDir, locale), 'utf8');
    const res = spawnSync(
      chromeBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--hide-scrollbars',
        '--window-size=1280,640',
        '--force-device-scale-factor=2',
        `--lang=${isZh ? 'zh-CN' : 'en-US'}`,
        `--user-data-dir=${profileDir}`,
        `--screenshot=${outPath}`,
        `file://${htmlPath}`,
      ],
      { stdio: 'pipe' },
    );
    if (res.status !== 0) {
      throw new Error(`Chrome CLI failed (${res.status}): ${res.stderr?.toString() || ''}`);
    }
    const relOut = isZh ? 'docs/assets/zh/social-preview.png' : 'docs/assets/social-preview.png';
    console.log(`exported ${relOut} (${(readFileSync(outPath).length / 1024).toFixed(1)} KB)`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function findLocalChrome() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

async function main() {
  const socialOnly = process.argv.includes('--social-only');
  if (socialOnly) {
    const assetsDir = join(rootDir, 'docs', 'assets');
    let pw = null;
    try {
      pw = loadPlaywright();
    } catch {
      pw = null;
    }
    if (pw) {
      const launchOpts = {
        headless: true,
        ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
          ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
          : {}),
      };
      const browser = await pw.chromium.launch(launchOpts);
      try {
        await renderSocialPreview(browser, assetsDir, 'en');
        await renderSocialPreview(browser, assetsDir, 'zh');
      } finally {
        await browser.close();
      }
      return;
    }
    const chromeBin = findLocalChrome();
    if (!chromeBin) throw new Error('Neither Playwright nor local Chrome/Chromium was found.');
    renderSocialPreviewWithChromeCli(chromeBin, assetsDir, 'en');
    renderSocialPreviewWithChromeCli(chromeBin, assetsDir, 'zh');
    return;
  }

  const { chromium } = loadPlaywright();
  const launchOpts = {
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  };

  const { openDatabase } = await import('../src/schema.ts');
  const { createHttpServer } = await import('../src/server.ts');
  const { seedDemoDatabase } = await import('../src/demo.ts');

  const tmpDir = mkdtempSync(join(tmpdir(), 'idid-assets-'));
  const dbEn = openDatabase(join(tmpDir, 'demo-en.db'));
  const dbZh = openDatabase(join(tmpDir, 'demo-zh.db'));
  // Pick a real IANA timezone currently in afternoon hours (14:00–21:00) so Today's timeline
  // & 24h pulse strip look balanced regardless of what hour the export script is run.
  const utcHr = new Date().getUTCHours();
  const tz = utcHr >= 14 && utcHr <= 21 ? 'UTC' : utcHr >= 6 && utcHr < 14 ? 'Asia/Shanghai' : 'America/Los_Angeles';
  const liveNow = Date.now();
  seedDemoDatabase(dbEn, { now: liveNow, timezone: tz, lang: 'en' });
  seedDemoDatabase(dbZh, { now: liveNow, timezone: tz, lang: 'zh' });

  const { server } = createHttpServer({
    db: dbEn,
    dbPath: join(tmpDir, 'demo-en.db'),
    configPath: join(tmpDir, 'config.json'),
    repoDir: rootDir,
    staticDir: join(rootDir, 'web', 'dist'),
    timezone: tz,
    enableScheduler: false,
    demoMode: false,
    demoDbs: { en: dbEn, zh: dbZh },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch(launchOpts);

  try {
    const assetsDir = join(rootDir, 'docs', 'assets');
    await renderSvgIconsToPng(browser, assetsDir);
    await captureLocaleSet(browser, baseUrl, tz, 'en', assetsDir);
    await captureLocaleSet(browser, baseUrl, tz, 'zh', join(assetsDir, 'zh'));
    await renderSocialPreview(browser, assetsDir, 'en');
    await renderSocialPreview(browser, assetsDir, 'zh');
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
    dbEn.close();
    dbZh.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();
