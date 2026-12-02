// Fake camera frames do not prove face recognition.
import { test, expect } from '@playwright/test';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const venvPython = path.join(repoRoot, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
const python = fs.existsSync(venvPython) ? venvPython : process.platform === 'win32' ? 'python' : 'python3';

// Branded Chrome only where it is installed (macOS dev machines); CI installs Playwright's Chromium.
const useChrome = process.platform === 'darwin' && fs.existsSync('/Applications/Google Chrome.app');
test.use({
  trace: 'off', video: 'off', screenshot: 'off',
  launchOptions: { ...(useChrome ? { channel: 'chrome' } : {}), args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

test.describe('standalone demo', () => {
  let home, server, serverClosed, url, token;
  let stdout = '', stderr = '';

  test.beforeAll(async () => {
    test.setTimeout(45000);
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'face-demo-e2e-'));
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('FACE_')) delete env[key];
    Object.assign(env, { HOME: home, USERPROFILE: home, BROWSER: 'true', PYTHONPATH: path.join(repoRoot, 'src'), PYTHONUNBUFFERED: '1' });
    server = spawn(python, ['-m', 'face_inference', 'demo'], { cwd: repoRoot, env });
    serverClosed = new Promise(resolve => server.once('close', resolve));
    server.stderr.on('data', chunk => { stderr += chunk; });
    url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Demo startup timed out. Stderr:\n${stderr}`)), 30000);
      server.stdout.on('data', chunk => {
        stdout += chunk;
        const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+\//);
        if (match) { clearTimeout(timer); resolve(match[0]); }
      });
      server.once('error', error => { clearTimeout(timer); reject(error); });
      server.once('exit', code => { clearTimeout(timer); reject(new Error(`Demo exited ${code}. Stderr:\n${stderr}`)); });
    });
    const result = await promisify(execFile)(python, ['-m', 'face_inference', 'token', '--config', path.join(home, '.face-inference-demo', 'config.json')], { cwd: repoRoot, env });
    token = result.stdout.trim();
    expect(token.length).toBeGreaterThan(0);
  });

  test.afterAll(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill('SIGTERM');
      const timer = setTimeout(() => server.kill('SIGKILL'), 3000);
      await serverClosed;
      clearTimeout(timer);
    } else if (serverClosed) await serverClosed;
    if (home) fs.rmSync(home, { recursive: true, force: true });
    expect(stdout.includes('demo_token') || stderr.includes('demo_token')).toBe(false);
  });

  async function openWithFragment(page, value) {
    const leaked = [];
    page.on('request', request => { if (request.url().includes(value)) leaked.push(true); });
    await page.goto(url + '#demo_token=' + value).catch(() => { throw new Error('Demo navigation failed'); });
    return leaked;
  }

  test('handoff connects and scrubs the fragment', async ({ page }) => {
    const leaked = await openWithFragment(page, token);
    await expect(page.locator('#wizard-person')).toBeVisible();
    await expect(page.locator('#wizard-recognize')).toBeHidden();
    await expect(page.locator('#camera-panel')).toBeHidden();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('');
    expect(leaked).toHaveLength(0);
  });

  test('manual connection and guided enrollment require consent', async ({ page }) => {
    await page.goto(url);
    await expect(page.getByText('Connect to your demo')).toBeVisible();
    await expect(page.getByText('Go to the terminal window where the demo is running.')).toBeVisible();
    await expect(page.getByText('Press Enter. This page opens again, already connected.')).toBeVisible();
    await expect(page.locator('#token-details')).not.toHaveAttribute('open', '');
    await page.locator('#token-details summary').click();
    await page.locator('#token').fill(token);
    await page.locator('#connect').click();
    await expect(page.locator('#wizard-person')).toBeVisible();
    await expect(page.locator('#wizard-next')).toBeDisabled();
    await page.locator('#person-name').fill('Alice Example');
    await expect(page.locator('#wizard-hint')).toContainText('consent');
    await page.locator('#consent').check();
    await page.locator('#wizard-next').click();
    await expect(page.locator('#camera-panel')).toBeVisible();
    await expect(page.locator('#wizard-person')).toBeHidden();
    await page.locator('#stop-camera').click();
    await expect(page.locator('#wizard-person')).toBeVisible();
    await page.locator('#manage-link').click();
    await expect(page.locator('#people')).toContainText('Alice Example');
    await expect(page.locator('#manage')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#manage')).toBeHidden();
    await expect(page.locator('#manage-link')).toBeFocused();
    await page.locator('#manage-link').click();
    await page.locator('#manage-close').click();
    await expect(page.locator('#manage')).toBeHidden();
  });

  test('invalid fragment is scrubbed and ignored', async ({ page }) => {
    const leaked = await openWithFragment(page, 'short');
    await expect(page.locator('#connection')).toBeVisible();
    await expect(page.locator('#workspace')).toBeHidden();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('');
    expect(leaked).toHaveLength(0);
  });
  test('an unavailable camera shows a useful retry action', async ({ page }) => {
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Device unavailable', 'NotFoundError'); };
    });
    await openWithFragment(page, token);
    await expect(page.locator('#wizard-person')).toBeVisible();
    await page.locator('#person-name').fill('Camera Test');
    await page.locator('#consent').check();
    await page.locator('#wizard-next').click();
    await expect(page.locator('#error-card')).toBeVisible();
    await expect(page.locator('#error-title')).toHaveText('No camera found');
    await expect(page.locator('#error-card')).toHaveAttribute('data-code', 'NO_CAMERA');
    await expect(page.locator('#error-action')).toHaveText('Try again');
  });

});
