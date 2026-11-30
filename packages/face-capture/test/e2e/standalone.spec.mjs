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

test.use({
  trace: 'off', video: 'off', screenshot: 'off',
  launchOptions: { channel: 'chrome', args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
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
    await expect(page.locator('#workspace')).toBeVisible();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('');
    await expect(page.locator('#step-2[aria-current="step"], #step-3[aria-current="step"]')).toHaveCount(1);
    await expect(page.locator('#next-action')).toHaveText(/^Next:/);
    expect(leaked).toHaveLength(0);
  });

  test('manual connection', async ({ page }) => {
    await page.goto(url);
    await expect(page.locator('#next-action')).toContainText('Paste the token');
    await page.locator('#token').fill(token);
    await page.locator('#connect').click();
    await expect(page.locator('#workspace')).toBeVisible();
  });

  test('guided enrollment requires consent and opens the camera', async ({ page }) => {
    await openWithFragment(page, token);
    await expect(page.locator('#workspace')).toBeVisible();
    await expect(page.locator('#collection')).toHaveValue('demo');
    await page.locator('#person-name').fill('Alice Example');
    await page.locator('#add-person').click();
    const row = page.locator('#people tr').filter({ hasText: 'Alice Example' });
    await expect(row).toBeVisible();
    await expect(page.locator('#next-action')).toContainText('Confirm consent');
    const enroll = row.getByRole('button', { name: 'Enroll', exact: true });
    await expect(enroll).toBeDisabled();
    await expect(page.locator('#consent-reason')).toHaveText('Tick this box before you enroll or check a face.');
    await expect(enroll).toHaveAttribute('aria-describedby', 'consent-reason');
    await expect(row.getByRole('button', { name: 'Check face' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Delete face' })).toHaveCount(0);
    await expect(page.locator('#camera-panel')).toBeHidden();
    await page.locator('#consent').check();
    await enroll.click();
    await expect(page.locator('#camera-panel')).toBeVisible();
    await expect(page.locator('#workspace')).toBeHidden();
    await page.locator('#stop-camera').click();
    await expect(page.locator('#camera-panel')).toBeHidden();
    await expect(page.locator('#workspace')).toBeVisible();
  });

  test('invalid fragment is scrubbed and ignored', async ({ page }) => {
    const leaked = await openWithFragment(page, 'short');
    await expect(page.locator('#connection')).toBeVisible();
    await expect(page.locator('#workspace')).toBeHidden();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('');
    await expect(page.locator('#next-action')).toContainText('Paste the token');
    expect(leaked).toHaveLength(0);
  });
});
