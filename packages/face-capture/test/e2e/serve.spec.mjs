// The page served by `face-inference serve` (and Docker) must not tell users to use the demo terminal.
import { test, expect } from '@playwright/test';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import net from 'node:net';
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

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  }).on('error', reject);
});

test.describe('serve page', () => {
  let home, server, serverClosed, url, token;
  let stderr = '';

  test.beforeAll(async () => {
    test.setTimeout(45000);
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'face-serve-e2e-'));
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('FACE_')) delete env[key];
    const port = await freePort();
    Object.assign(env, { FACE_INFERENCE_HOME: home, PYTHONPATH: path.join(repoRoot, 'src'), PYTHONUNBUFFERED: '1' });
    server = spawn(python, ['-m', 'face_inference', 'serve', '--port', String(port)], { cwd: repoRoot, env });
    serverClosed = new Promise(resolve => server.once('close', resolve));
    server.stderr.on('data', chunk => { stderr += chunk; });
    url = await new Promise((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => reject(new Error(`Serve startup timed out. Stderr:\n${stderr}`)), 30000);
      server.stdout.on('data', chunk => {
        stdout += chunk;
        if (stdout.includes('face-inference token')) { clearTimeout(timer); resolve(`http://127.0.0.1:${port}/`); }
      });
      server.once('exit', code => { clearTimeout(timer); reject(new Error(`Serve exited ${code}. Stderr:\n${stderr}`)); });
    });
    token = (await promisify(execFile)(python, ['-m', 'face_inference', 'token'], { cwd: repoRoot, env })).stdout.trim();
    expect(token.length).toBeGreaterThan(0);
  });

  test.afterAll(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill('SIGTERM');
      const timer = setTimeout(() => server.kill('SIGKILL'), 3000);
      await serverClosed;
      clearTimeout(timer);
    }
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  test('leads with the token, never mentions the demo, and connects', async ({ page }) => {
    await page.goto(url);
    await expect(page.getByRole('heading', { name: 'Connect to the face server' })).toBeVisible();
    await expect(page).toHaveTitle('Face inference');
    await expect(page.locator('#token')).toBeVisible();
    await expect(page.locator('#token-details code')).toHaveText('face-inference token');
    await expect(page.locator('#copy-command + p')).toContainText('If the server was started with --config, FACE_INFERENCE_HOME or FACE_STANDALONE_CONFIG, run the exact token command it printed at startup.');
    await expect(page.locator('#copy-command + p')).toContainText('Docker: docker compose exec face face-inference token. Tip: add | pbcopy (macOS) to copy the key.');
    await expect(page.locator('#next-action')).toContainText('face-inference token');
    for (const text of ['Press Enter', 'demo --open', '.face-inference-demo', 'Paste a key instead']) {
      await expect(page.getByText(text)).toBeHidden();
    }
    await page.locator('#token').fill(token);
    await page.locator('#connect').click();
    await page.locator('#collection-name').fill('Team');
    await page.locator('#add-collection').click();
    await page.locator('#person-name').fill('Alice Example');
    await expect(page.locator('label.consent')).toContainText('on this face server');
    await page.locator('#consent').check();
    await page.locator('#wizard-next').click();
    await expect(page.locator('#camera-panel')).toBeVisible();
    await expect(page.locator('footer')).toContainText('No liveness check');
  });
});
