import { chromium, test, expect } from '@playwright/test';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = path.resolve(pkgRoot, '../..');
const dataset = path.join(repoRoot, 'datasets/controlface10k-subset');
const python = path.join(repoRoot, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
const captureTimeout = 45000;

test.use({ trace: 'off', video: 'off', screenshot: 'off' });
test.describe.configure({ timeout: 240000 });

test.describe('real synthetic faces through YuNet/SFace', () => {
  let home, server, serverClosed, baseURL, token;
  let serverStderr = '';
  let videos;

  test.beforeAll(async () => {
    test.setTimeout(90000);
    try {
      await run('ffmpeg', ['-version'], { timeout: 10000 });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      test.skip(true, 'RF1 needs ffmpeg on PATH to generate synthetic y4m camera fixtures');
    }
    await run(process.execPath, ['scripts/sync.mjs'], { cwd: pkgRoot, timeout: 30000 });

    const images = JSON.parse(fs.readFileSync(path.join(dataset, 'manifest.json'), 'utf8')).images;
    const a = images[0];
    // Different identity from a different generator group (race/gender/age path). Lookalikes from the
    // SAME narrow synthetic group can exceed the 0.65 threshold (seen: image 003 vs 000); that is a known
    // model/threshold limitation documented in docs/testing.md, not a pipeline regression.
    const group = image => image.identity.split('/').slice(0, -1).join('/');
    const b = images.find(image => image.identity !== a.identity && group(image) !== group(a));
    const otherView = images.find(image => image.identity === a.identity && image.view !== a.view);
    expect(b, 'manifest must supply a different synthetic identity').toBeDefined();
    expect(otherView, 'manifest must supply another view of A').toBeDefined();

    const scratch = path.join(repoRoot, '.scratch');
    fs.mkdirSync(scratch, { recursive: true });
    home = fs.mkdtempSync(path.join(scratch, 'rf1-'));
    videos = {};
    for (const [label, image] of Object.entries({ a, b, otherView, interrupted: a })) {
      videos[label] = path.join(home, label + '.y4m');
      const loss = label === 'interrupted';
      const faceFilter = 'scale=480:480,pad=640:480:80:0:color=gray,format=yuv420p';
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-loop', '1', '-framerate', '15',
        '-i', path.join(dataset, image.file)];
      if (loss) {
        // Repeat through model warmup so a blank follows actual samples (0.8 s holds at most 3 of the 5 samples taken every 350 ms), then allow a fresh batch.
        const faces = Array.from({ length: 6 }, (_, i) => `[a${i}]`);
        const blanks = Array.from({ length: 6 }, (_, i) => `[blank${i}]`);
        const pairs = faces.map((face, i) => face + blanks[i]).join('');
        args.push('-f', 'lavfi', '-i', 'color=gray:s=640x480:r=15:d=1.5', '-filter_complex',
          `[0:v]${faceFilter},split=2[head][tail];` +
          `[head]trim=duration=0.8,setpts=PTS-STARTPTS,split=6${faces.join('')};` +
          `[1:v]split=6${blanks.join('')};` +
          '[tail]trim=duration=15,setpts=PTS-STARTPTS[return];' +
          `${pairs}[return]concat=n=13:v=1:a=0[out]`, '-map', '[out]');
      } else {
        args.push('-vf', faceFilter, '-t', '2');
      }
      await run('ffmpeg', [...args, '-pix_fmt', 'yuv420p', '-f', 'yuv4mpegpipe', videos[label]], { timeout: 30000 });
    }

    const port = await new Promise((resolve, reject) => {
      const socket = net.createServer();
      socket.once('error', reject);
      socket.listen(0, '127.0.0.1', () => {
        const value = socket.address().port;
        socket.close(error => error ? reject(error) : resolve(value));
      });
    });
    baseURL = `http://127.0.0.1:${port}`;
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^FACE_/i.test(key)) delete env[key];
    }
    Object.assign(env, { PYTHONPATH: path.join(repoRoot, 'src'), FACE_INFERENCE_HOME: home });
    const configPath = path.join(home, 'config.json');
    await run(python, ['-m', 'face_inference', 'init', '--config', configPath], { cwd: repoRoot, env, timeout: 10000 });
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.port = port;
    config.capture_source = 'public-synthetic-research';
    fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    token = (await run(python, ['-m', 'face_inference', 'token', '--config', configPath],
      { cwd: repoRoot, env, timeout: 10000 })).stdout.trim();
    expect(token).not.toBe('');

    server = spawn(python, ['-m', 'face_inference', 'serve', '--config', configPath], { cwd: repoRoot, env });
    let spawnError;
    server.once('error', error => { spawnError = error; });
    serverClosed = new Promise(resolve => server.once('close', resolve));
    server.stderr.on('data', chunk => { serverStderr += chunk; });
    await expect.poll(async () => {
      if (spawnError) throw spawnError;
      if (server.exitCode !== null || server.signalCode !== null) {
        throw new Error(`RF1 server exited early: ${serverStderr}`);
      }
      try {
        return (await fetch(baseURL + '/health', { signal: AbortSignal.timeout(1000) })).status;
      } catch (error) {
        if (error.name === 'TimeoutError' || error.cause?.code === 'ECONNREFUSED') return 0;
        throw error;
      }
    }, { timeout: 15000, message: 'RF1 server must become healthy' }).toBe(200);
  });

  test.afterAll(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill('SIGTERM');
      const timer = setTimeout(() => server.kill('SIGKILL'), 3000);
      await serverClosed;
      clearTimeout(timer);
    } else if (serverClosed) await serverClosed;
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  async function api(resource, body) {
    const response = await fetch(baseURL + '/api/v1/collections' + resource, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify({ ...body, idempotency_key: randomUUID() }) } : {}),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json();
    expect(response.ok, JSON.stringify(result)).toBe(true);
    expect(result.error, JSON.stringify(result)).toBe(0);
    return result.data;
  }

  async function createPerson(collection) {
    await api('', { id: collection, name: 'RF1 synthetic faces' });
    await api(`/${collection}/people`, { id: 'identity-a', name: 'Synthetic A' });
    const people = await api(`/${collection}/people`);
    expect(people.find(person => person.id === 'identity-a').state).toBe('NOT_ENROLLED');
  }

  async function capture(label, collection, mode, testInfo) {
    const browser = await chromium.launch({
      ...(process.platform === 'darwin' && fs.existsSync('/Applications/Google Chrome.app') ? { channel: 'chrome' } : {}),
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
        '--use-file-for-fake-video-capture=' + videos[label]],
    });
    let page;
    try {
      const context = await browser.newContext({ permissions: ['camera'], viewport: { width: 900, height: 900 } });
      page = await context.newPage();
      // Serve the actual package on the API origin; inference, model assets and API stay real.
      await context.route('**/__rf1/**', async route => {
        const relative = new URL(route.request().url()).pathname.slice('/__rf1/'.length);
        const file = path.resolve(pkgRoot, relative);
        if (!file.startsWith(pkgRoot + path.sep) ||
            !(relative.startsWith('dist/') || relative === 'examples/embed.html')) {
          return route.abort();
        }
        await route.fulfill({ path: file });
      });
      const params = new URLSearchParams({ autostart: 'false', 'api-url': baseURL,
        token, collection, mode, 'person-id': 'identity-a' });
      await page.goto(baseURL + '/__rf1/examples/embed.html?' + params);
      const component = page.locator('face-capture');
      await expect(component.locator('.btn-start')).toBeVisible();
      await page.evaluate(() => {
        const el = document.querySelector('face-capture');
        const status = el.shadowRoot.querySelector('.status-text');
        const progress = el.shadowRoot.querySelector('progress');
        window.rf1 = { events: [], statuses: [], progress: [], partial: false, lostAfterPartial: false };
        for (const type of ['face-ready', 'face-result', 'face-error']) {
          el.addEventListener(type, event => window.rf1.events.push({ type, detail: event.detail }));
        }
        new MutationObserver(() => {
          const log = window.rf1;
          const text = status.textContent;
          if (log.statuses.at(-1) !== text) log.statuses.push(text);
          if (log.progress.at(-1) !== progress.value) log.progress.push(progress.value);
          if (progress.value > 0 && progress.value < 1) log.partial = true;
          if (log.partial && text === 'Position face inside the circle.') log.lostAfterPartial = true;
        }).observe(el.shadowRoot, { subtree: true, childList: true, characterData: true, attributes: true });
      });
      if (mode === 'enroll') await component.locator('.consent-checkbox').check();
      await component.locator('.btn-start').click();
      await expect.poll(() => page.evaluate(() => window.rf1.events.find(event =>
        event.type === 'face-result' || event.type === 'face-error')?.type || ''),
      { timeout: captureTimeout, message: `${mode} ${label}: need a result, not merely face-ready` }).not.toBe('');
      const log = await page.evaluate(() => window.rf1);
      expect(log.events.filter(event => event.type === 'face-error'), JSON.stringify(log)).toEqual([]);
      expect(log.events.some(event => event.type === 'face-ready'), JSON.stringify(log)).toBe(true);
      const outcome = log.events.find(event => event.type === 'face-result');
      expect(outcome, JSON.stringify(log)).toBeDefined();
      return { result: outcome.detail, ...log };
    } finally {
      try {
        if (page && !page.isClosed()) {
          const log = await page.evaluate(() => window.rf1 || null);
          await testInfo.attach(`${mode}-${label}`, { body: JSON.stringify(log, null, 2), contentType: 'application/json' });
          console.log(`RF1 ${mode} ${label}: ${JSON.stringify(log)}`);
        }
      } finally {
        await browser.close();
      }
    }
  }

  test('enroll A; recognize the same image, a different identity, and report another view', async ({}, testInfo) => {
    const collection = 'rf1-baseline';
    await createPerson(collection);
    const enrolled = await capture('a', collection, 'enroll', testInfo);
    expect(['PENDING', 'ACTIVE']).toContain(enrolled.result.state);
    expect(enrolled.result.person_id).toBe('identity-a');
    const people = await api(`/${collection}/people`);
    expect(['PENDING', 'ACTIVE']).toContain(people.find(person => person.id === 'identity-a').state);

    const same = await capture('a', collection, 'recognize', testInfo);
    expect(['SUGGESTED', 'MATCHED']).toContain(same.result.state);
    expect(same.result.person_id).toBe('identity-a');
    expect(same.result.person_name).toBe('Synthetic A');

    const different = await capture('b', collection, 'recognize', testInfo);
    expect(different.result.person_id).not.toBe('identity-a');
    expect(different.result.person_name).not.toBe('Synthetic A');

    const otherView = await capture('otherView', collection, 'recognize', testInfo);
    console.log('RF1 different-view observation (not an accuracy assertion): ' + JSON.stringify(otherView.result));
    testInfo.annotations.push({ type: 'different-view', description: JSON.stringify(otherView.result) });
  });

  test('partial enrollment survives face A, blank, then returning A without Retry', async ({}, testInfo) => {
    const collection = 'rf1-interrupted';
    await createPerson(collection);
    const outcome = await capture('interrupted', collection, 'enroll', testInfo);
    expect(outcome.lostAfterPartial, 'must exercise face loss after sampling; see capture log').toBe(true);
    expect(['PENDING', 'ACTIVE']).toContain(outcome.result.state);
    expect(outcome.result.person_id).toBe('identity-a');
    expect(outcome.statuses.at(-1)).not.toMatch(/Tap Retry/i);
    const people = await api(`/${collection}/people`);
    expect(['PENDING', 'ACTIVE']).toContain(people.find(person => person.id === 'identity-a').state);
  });
});
