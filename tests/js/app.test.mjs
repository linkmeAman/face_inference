import {test, describe, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {initApp} from '../../src/face_inference/web/app.mjs';
import {readFileSync} from 'node:fs';

class MockElement {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.textContent = '';
    this._value = '';
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.type = '';
    this.className = '';
    this.children = [];
    this.listeners = {};
    this.srcObject = null;
    this.attributes = {};
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  focus() { this.ownerDocument.activeElement = this; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  get value() {
    return this._value;
  }
  set value(v) {
    this._value = typeof v === 'number' ? v : String(v ?? '');
  }
  get selectedOptions() {
    const selected = this.children.filter(c => c.value === this._value);
    return selected.length > 0 ? selected : (this.children.length > 0 ? [this.children[0]] : [{ textContent: '' }]);
  }
  append(...nodes) {
    for (const node of nodes) {
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  addEventListener(event, fn) {
    this.listeners[event] = this.listeners[event] || [];
    this.listeners[event].push(fn);
  }
  async click() {
    for (const fn of this.listeners['click'] || []) {
      await fn({ type: 'click', target: this });
    }
  }
  async dispatchEvent(evt) {
    for (const fn of this.listeners[evt.type] || []) {
      await fn(evt);
    }
  }
}

class MockDocument {
  constructor() {
    this.elements = new Map();
    this.hidden = false;
    this.listeners = {};
    const ids = [
      'token', 'connect', 'connection', 'workspace', 'notice',
      'collection', 'collection-id', 'collection-name', 'add-collection', 'collection-create', 'refresh',
      'recognize', 'person-id', 'person-name', 'add-person', 'consent',
      'people', 'empty', 'camera-panel', 'camera-title', 'switch-camera',
      'stop-camera', 'video', 'overlay', 'progress', 'camera-status', 'result', 'retry',
      'next-action', 'step-1', 'step-2', 'step-3', 'step-4', 'step-5',
      'collection-reason', 'add-collection-reason', 'add-person-reason',
      'refresh-reason', 'recognize-reason', 'switch-camera-reason',
      'wizard-person', 'wizard-recognize', 'wizard-next', 'wizard-hint',
      'error-card', 'error-title', 'error-detail', 'error-action', 'existing-people',
      'first-collection', 'collect-explanation', 'progress-text', 'manage', 'manage-link',
      'enroll-another', 'scan-again', 'stop-recognition', 'copy-command', 'recognize-intro', 'manage-close', 'recognition-result', 'recognition-title', 'recognition-detail',
      'copy-demo-command', 'token-details'
    ];
    for (const id of ids) {
      const tag = id === 'people' ? 'tbody' : id === 'video' ? 'video' : id === 'overlay' ? 'canvas' : id === 'collection' ? 'select' : id === 'progress' ? 'progress' : id === 'token-details' ? 'details' : 'div';
      const el = new MockElement(tag, id);
      el.ownerDocument = this;
      if (['workspace', 'notice', 'camera-panel', 'retry'].includes(id)) {
        el.hidden = true;
      }
      this.elements.set(id, el);
    }
    this.elements.get('consent').parentElement = this.elements.get('consent');
    const video = this.elements.get('video');
    video.srcObject = {
      getVideoTracks: () => [{
        getSettings: () => ({
          deviceId: 'camera-front-123',
          width: 1280,
          height: 720,
          facingMode: 'user'
        })
      }]
    };
  }
  getElementById(id) {
    const find = element => element.id === id ? element : element.children.map(find).find(Boolean);
    return this.elements.get(id) || [...this.elements.values()].map(find).find(Boolean) || null;
  }
  createElement(tag) {
    const element = new MockElement(tag);
    element.ownerDocument = this;
    return element;
  }
  addEventListener(type, fn) {
    this.listeners[type] = this.listeners[type] || [];
    this.listeners[type].push(fn);
  }
  async dispatchEvent(evt) {
    for (const fn of this.listeners[evt.type] || []) {
      await fn(evt);
    }
  }
}

class MockWindow {
  constructor() {
    this.listeners = {};
    this.dispatchedEvents = [];
    this.confirmAnswer = true;
    this.location = {hostname: '127.0.0.1', hash: '', pathname: '/', search: ''};
    this.history = {replaceState: () => { this.location.hash = ''; }};
    this.fetch = async () => ({json: async () => ({data: {launcher: 'demo'}})});
  }
  addEventListener(type, fn) {
    this.listeners[type] = this.listeners[type] || [];
    this.listeners[type].push(fn);
  }
  dispatchEvent(evt) {
    this.dispatchedEvents.push(evt);
    for (const fn of this.listeners[evt.type] || []) {
      fn(evt);
    }
  }
  confirm(msg) {
    this.lastConfirmPrompt = msg;
    return this.confirmAnswer;
  }
}

class FakeFaceClient {
  constructor({ token } = {}) {
    this.token = token;
    this.pending = null;
    this.calls = [];
    this.configResponse = {
      contract: { model_version: 'v1.0', preprocessing_version: 'v1.0' },
      approved: true,
      mode: 'RECOGNIZE'
    };
    this.collectionsResponse = [{ id: 'team-1', name: 'Team One' }];
    this.peopleResponse = [{ id: 'p-1', name: 'Alice', state: 'ACTIVE' }];
    this.sendResponse = { state: 'ACTIVE' };
    this.sendError = null;
    this.setPendingOnError = false;
    FakeFaceClient.lastInstance = this;
  }
  async get(path) {
    this.calls.push({ method: 'GET', path });
    if (path === '/api/v1/config') return this.configResponse;
    if (path === '/api/v1/collections') return this.collectionsResponse;
    if (path.startsWith('/api/v1/collections/') && path.endsWith('/people')) {
      if (this.peopleError) throw this.peopleError;
      return this.peopleResponse;
    }
    throw new Error('Unexpected GET: ' + path);
  }
  async send(path, body, method = 'POST') {
    this.calls.push({ method, path, body });
    if (this.sendError) {
      if (this.setPendingOnError) {
        this.pending = { path, body, method };
      }
      throw this.sendError;
    }
    return this.sendResponse;
  }
  async retry() {
    this.calls.push({ method: 'RETRY', request: this.pending });
    const req = this.pending;
    this.pending = null;
    return this.retryResponse || { state: 'ACTIVE', person_name: 'Alice' };
  }
}

class FakeAutomaticCapture {
  constructor(video, overlay, contract, callbacks) {
    this.video = video;
    this.overlay = overlay;
    this.contract = contract;
    this.callbacks = callbacks;
    this.active = false;
    this.mode = null;
    this.canSwitch = true;
    this.switched = false;
    this.hidden = false;
    FakeAutomaticCapture.lastInstance = this;
  }
  async start(mode) {
    this.stop(); // the real AutomaticCapture.start() stops any previous stream first, firing stopped
    this.active = true;
    this.mode = mode;
  }
  stop() {
    this.active = false;
    this.callbacks.stopped?.();
  }
  async switchCamera() {
    this.switched = true;
  }
  setVisibility(hidden) {
    this.hidden = hidden;
  }
}

describe('launcher copy', () => {
  const setup = fetch => {
    const doc = new MockDocument(), win = new MockWindow();
    const el = id => doc.getElementById(id);
    const heading = {textContent: 'Face demo'};
    const connectionCopy = {
      h2: {textContent: 'Connect to your demo'},
      p: {textContent: 'This tab is not connected (for example after a reload or a demo restart).'},
      '.connect-steps': {hidden: false}
    };
    doc.title = 'Face demo';
    doc.querySelector = selector => ({'header h1': heading, footer: {firstChild: {textContent: ''}}})[selector];
    el('connection').querySelector = selector => connectionCopy[selector];
    el('copy-demo-command').parentElement = {hidden: false, previousElementSibling: {hidden: false}};
    el('token-details').querySelector = () => ({hidden: false});
    el('copy-command').previousElementSibling = {textContent: 'face-inference token --config ~/.face-inference-demo/config.json'};
    el('copy-command').nextElementSibling = {textContent: 'Tip: add | pbcopy (macOS) to copy the key straight to your clipboard.'};
    el('consent').nextSibling = {textContent: 'I agree that this demo may capture my face and store it, encrypted, on this computer.'};
    win.fetch = fetch;
    const app = initApp({doc, win, FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
    return {doc, el, connectionCopy, app};
  };

  test('keeps Connect hidden and Next disabled until demo health settles', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const clearTimer = t.mock.method(globalThis, 'clearTimeout');
    let resolveHealth;
    const {el} = setup(url => {
      assert.equal(url, '/health');
      return new Promise(resolve => { resolveHealth = resolve; });
    });
    assert.equal(el('connection').hidden, true);
    assert.equal(el('wizard-next').disabled, true);
    await Promise.resolve();
    resolveHealth({json: async () => ({data: {launcher: 'demo'}})});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(el('connection').hidden, false);
    assert.equal(clearTimer.mock.callCount(), 1);
    assert.notEqual(clearTimer.mock.calls[0].arguments[0], undefined);
  });

  test('waits for health even with name and consent, and keeps an existing connection hidden', async () => {
    let resolveHealth;
    const {el} = setup(() => new Promise(resolve => { resolveHealth = resolve; }));
    el('token').value = 'token';
    await el('connect').click();
    el('person-name').value = 'Alice';
    el('consent').checked = true;
    await el('consent').dispatchEvent({type: 'change'});
    assert.equal(el('wizard-next').disabled, true);
    resolveHealth({json: async () => ({data: {launcher: 'demo'}})});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(el('wizard-next').disabled, false);
    assert.equal(el('connection').hidden, true);
    assert.equal(el('consent').checked, true);
  });

  test('serve copy clears consent and includes startup and Docker token guidance', async () => {
    let resolveHealth;
    const {doc, el, connectionCopy} = setup(() => new Promise(resolve => { resolveHealth = resolve; }));
    el('consent').checked = true;
    await Promise.resolve();
    resolveHealth({json: async () => ({data: {launcher: 'serve'}})});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.title, 'Face inference');
    assert.equal(connectionCopy.h2.textContent, 'Connect to the face server');
    assert.equal(el('connection').hidden, false);
    assert.equal(el('consent').checked, false);
    assert.equal(el('consent').nextSibling.textContent, 'I agree that my face may be captured and stored, encrypted, on this face server.');
    assert.equal(el('wizard-next').disabled, true);
    assert.equal(el('copy-command').nextElementSibling.textContent, 'If the server was started with --config, FACE_INFERENCE_HOME or FACE_STANDALONE_CONFIG, run the exact token command it printed at startup. Docker: docker compose exec face face-inference token. Tip: add | pbcopy (macOS) to copy the key.');
  });

  test('an expired key cannot reveal Connect before health settles', async () => {
    let resolveHealth;
    const {el} = setup(() => new Promise(resolve => { resolveHealth = resolve; }));
    el('token').value = 'token';
    await el('connect').click();
    FakeFaceClient.lastInstance.sendError = Object.assign(Error('expired'), {code: 'TOKEN_EXPIRED'});
    el('person-name').value = 'Alice';
    await el('add-person').click();
    assert.equal(el('error-title').textContent, 'This key is not valid any more');
    assert.equal(el('connection').hidden, true);
    resolveHealth({json: async () => ({data: {launcher: 'demo'}})});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(el('connection').hidden, false);
  });

  for (const [name, fetch] of [
    ['fetch rejection', async () => { throw Error('offline'); }],
    ['invalid JSON', async () => ({json: async () => { throw SyntaxError('invalid JSON'); }})],
    ['malformed health data', async () => ({json: async () => ({data: null})})],
    ['unknown launcher', async () => ({json: async () => ({data: {launcher: 'other'}})})]
  ]) {
    test(`${name} uses serve copy and reveals Connect`, async () => {
      const {doc, el, connectionCopy} = setup(fetch);
      el('consent').checked = true;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(doc.title, 'Face inference');
      assert.equal(connectionCopy.h2.textContent, 'Connect to the face server');
      assert.equal(el('consent').nextSibling.textContent, 'I agree that my face may be captured and stored, encrypted, on this face server.');
      assert.equal(el('consent').checked, false);
      assert.equal(el('copy-command').previousElementSibling.textContent, 'face-inference token');
      assert.equal(el('connection').hidden, false);
    });
  }

  test('a stalled health request uses serve copy and reveals Connect after 5000 ms', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {doc, el, connectionCopy} = setup(() => new Promise(() => {}));
    el('consent').checked = true;
    t.mock.timers.tick(4999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(el('connection').hidden, true);
    assert.equal(doc.title, 'Face demo');
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.title, 'Face inference');
    assert.equal(connectionCopy.h2.textContent, 'Connect to the face server');
    assert.equal(el('consent').checked, false);
    assert.equal(el('consent').nextSibling.textContent, 'I agree that my face may be captured and stored, encrypted, on this face server.');
    assert.equal(el('copy-command').previousElementSibling.textContent, 'face-inference token');
    assert.equal(el('connection').hidden, false);
  });

  test('a stalled JSON body times out and a late demo response keeps serve consent', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let resolveBody;
    const {doc, el} = setup(async () => ({json: () => new Promise(resolve => { resolveBody = resolve; })}));
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(5000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.title, 'Face inference');
    assert.equal(el('connection').hidden, false);
    el('consent').checked = true;
    resolveBody({data: {launcher: 'demo'}});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.title, 'Face inference');
    assert.equal(el('consent').checked, true);
    assert.equal(el('consent').nextSibling.textContent, 'I agree that my face may be captured and stored, encrypted, on this face server.');
  });

  test('existing-person capture waits for demo health even with consent', async () => {
    let resolveHealth;
    FakeAutomaticCapture.lastInstance = null;
    const {el, app} = setup(() => new Promise(resolve => { resolveHealth = resolve; }));
    el('token').value = 'token';
    await el('connect').click();
    const actions = el('people').children[0].children[2].children;
    assert.equal(actions[0].getAttribute('aria-describedby'), 'consent-reason');
    assert.equal(actions[2].getAttribute('aria-describedby'), 'consent-reason');
    el('consent').checked = true;
    await el('consent').dispatchEvent({type: 'change'});
    for (const index of [0, 2]) {
      assert.equal(actions[index].disabled, true);
      assert.equal(actions[index + 1].textContent, 'Alice: Checking the server…');
      await actions[index].click();
      assert.equal(el('error-detail').textContent, 'Checking the server, try again in a moment');
    }
    assert.equal(actions[4].disabled, false);
    assert.equal(el('recognize').disabled, true);
    assert.equal(el('recognize-reason').textContent, 'Checking the server…');
    for (const mode of ['enroll', 'observe', 'recognize']) {
      await assert.rejects(app.start(mode, {id: 'p-1', name: 'Alice'}), /^Error: Checking the server, try again in a moment$/);
    }
    assert.equal(FakeAutomaticCapture.lastInstance, null);
    assert.equal(el('camera-panel').hidden, true);
    resolveHealth({json: async () => ({data: {launcher: 'demo'}})});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(actions[0].disabled, false);
    assert.equal(actions[2].disabled, false);
    assert.equal(el('recognize').disabled, false);
    await actions[0].click();
    assert.equal(FakeAutomaticCapture.lastInstance.active, true);
    app.stop();
  });
});

describe('Face workspace app.mjs', () => {
  let doc, win, app;

  beforeEach(() => {
    doc = new MockDocument();
    win = new MockWindow();
    FakeFaceClient.lastInstance = null;
    FakeAutomaticCapture.lastInstance = null;
    app = initApp({
      doc,
      win,
      FaceClient: FakeFaceClient,
      AutomaticCapture: FakeAutomaticCapture
    });
  });

  test('connection: requires token, displays error when token is empty', async () => {
    doc.getElementById('token').value = '   ';
    await doc.getElementById('connect').click();
    assert.equal(doc.getElementById('error-detail').textContent, 'Paste the token from your local terminal, then select Connect.');
    assert.equal(doc.getElementById('connection').hidden, false);
    assert.equal(doc.getElementById('workspace').hidden, true);
  });

  test('connection: connects with token, updates UI notice based on policy, loads collections and people', async () => {
    doc.getElementById('token').value = 'secret-tok';
    await doc.getElementById('connect').click();

    const client = FakeFaceClient.lastInstance;
    assert.ok(client);
    assert.equal(client.token, 'secret-tok');
    assert.equal(doc.getElementById('token').value, '');
    assert.equal(doc.getElementById('connection').hidden, true);
    assert.equal(doc.getElementById('workspace').hidden, false);
    assert.equal(doc.getElementById('result').textContent, '');
    assert.equal(doc.getElementById('collection').value, 'team-1');
    assert.equal(doc.getElementById('recognize').disabled, false);

    // Verify people table rows rendered
    const tbody = doc.getElementById('people');
    assert.equal(tbody.children.length, 1);
    const row = tbody.children[0];
    assert.equal(row.children[0].textContent, 'Alice');
    assert.equal(row.children[0].children[0].textContent, 'p-1');
    assert.equal(row.children[1].textContent, 'Enrolled');
    assert.equal(row.children[1].getAttribute('title'), 'ACTIVE');
    const actionsCell = row.children[2];
    assert.equal(actionsCell.children.length, 6);
    assert.equal(actionsCell.children[0].textContent, 'Enroll');
    assert.equal(actionsCell.children[2].textContent, 'Check face');
    assert.equal(actionsCell.children[4].textContent, 'Delete face');
  });

  test('connection: notice reflects COLLECT mode and unapproved evaluation mode', async () => {
    // Test COLLECT mode
    const collectDoc = new MockDocument();
    class CollectClient extends FakeFaceClient {
      constructor(opts) {
        super(opts);
        this.configResponse = { contract: {}, approved: false, mode: 'COLLECT' };
      }
    }
    initApp({ doc: collectDoc, win, FaceClient: CollectClient, AutomaticCapture: FakeAutomaticCapture });
    collectDoc.getElementById('token').value = 'tok';
    await collectDoc.getElementById('connect').click();
    assert.equal(collectDoc.getElementById('collect-explanation').hidden, false);

    // Test evaluation mode
    const evalDoc = new MockDocument();
    class EvalClient extends FakeFaceClient {
      constructor(opts) {
        super(opts);
        this.configResponse = { contract: {}, approved: false, mode: 'EVAL' };
      }
    }
    initApp({ doc: evalDoc, win, FaceClient: EvalClient, AutomaticCapture: FakeAutomaticCapture });
    evalDoc.getElementById('token').value = 'tok';
    await evalDoc.getElementById('connect').click();
    assert.equal(evalDoc.getElementById('collect-explanation').hidden, true);
  });

  test('consent guard: enrollment/observation throws error when consent checkbox is unchecked', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();

    doc.getElementById('consent').checked = false;
    const enrollBtn = doc.getElementById('people').children[0].children[2].children[0];
    await enrollBtn.click();

    assert.equal(doc.getElementById('error-detail').textContent, 'Confirm consent for the selected person before capture');
    assert.equal(doc.getElementById('camera-panel').hidden, true);
    assert.equal(FakeAutomaticCapture.lastInstance, null);
    await assert.rejects(app.start('recognize'), /consent/i);
    assert.equal(FakeAutomaticCapture.lastInstance, null);
  });

  test('collection and person actions: add collection, add person, delete face', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();
    const client = FakeFaceClient.lastInstance;

    // Add collection
    doc.getElementById('collection-id').value = 'team-2';
    doc.getElementById('collection-name').value = 'Team Two';
    client.collectionsResponse = [
      { id: 'team-1', name: 'Team One' },
      { id: 'team-2', name: 'Team Two' }
    ];
    await doc.getElementById('add-collection').click();
    assert.equal(doc.getElementById('result').textContent, 'Collection created.');
    assert.equal(doc.getElementById('collection').value, 'team-2');

    // Add person
    doc.getElementById('person-id').value = 'p-2';
    doc.getElementById('person-name').value = 'Bob';
    client.peopleResponse = [
      { id: 'p-1', name: 'Alice', state: 'ACTIVE' },
      { id: 'p-2', name: 'Bob', state: 'PENDING' }
    ];
    await doc.getElementById('add-person').click();
    assert.equal(doc.getElementById('result').textContent, 'Person saved.');
    assert.equal(doc.getElementById('people').children.length, 2);

    // Delete face (canceled)
    win.confirmAnswer = false;
    const deleteBtn = doc.getElementById('people').children[0].children[2].children[4];
    await deleteBtn.click();
    assert.equal(win.lastConfirmPrompt, 'Delete the saved face and capture evidence for Alice?');
    const deleteCallsBefore = client.calls.filter(c => c.method === 'DELETE');
    assert.equal(deleteCallsBefore.length, 0);

    // Delete face (confirmed)
    win.confirmAnswer = true;
    await deleteBtn.click();
    const deleteCallsAfter = client.calls.filter(c => c.method === 'DELETE');
    assert.equal(deleteCallsAfter.length, 1);
    assert.equal(deleteCallsAfter[0].path, '/api/v1/collections/team-2/people/p-1/face');
    assert.equal(doc.getElementById('result').textContent, 'Face data deleted.');
  });

  test('collection change: updates currentCollection, reverts on guard failure', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();
    const client = FakeFaceClient.lastInstance;

    // Change collection successfully
    doc.getElementById('collection').value = 'team-1';
    await doc.getElementById('collection').dispatchEvent({ type: 'change' });
    assert.equal(doc.getElementById('collection').value, 'team-1');

    // Attempt collection change while client.pending is active -> guard fails and reverts select
    client.pending = { path: '/test', body: {} };
    doc.getElementById('collection').value = 'team-invalid';
    await doc.getElementById('collection').dispatchEvent({ type: 'change' });
    assert.equal(doc.getElementById('collection').value, 'team-1');
    assert.equal(doc.getElementById('error-title').textContent, 'We are not sure the last save finished');
  });

  test('enrollment request body and capture lifecycle', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();
    doc.getElementById('consent').checked = true;

    const enrollBtn = doc.getElementById('people').children[0].children[2].children[0];
    await enrollBtn.click();

    const capture = FakeAutomaticCapture.lastInstance;
    assert.ok(capture);
    assert.equal(capture.active, true);
    assert.equal(capture.mode, 'enroll');
    assert.equal(doc.getElementById('camera-panel').hidden, false);
    assert.equal(doc.getElementById('camera-title').textContent, 'Enroll your face');

    // Exercise camera callback
    capture.callbacks.camera({ canSwitch: true });
    assert.equal(doc.getElementById('switch-camera').disabled, false);

    // Exercise progress callback
    capture.callbacks.progress(0.75);
    assert.equal(doc.getElementById('progress').value, 0.75);

    // Exercise status callback
    capture.callbacks.status('Looking for face');
    assert.equal(doc.getElementById('camera-status').textContent, 'Looking for face');

    // Exercise batch callback for enrollment
    const client = FakeFaceClient.lastInstance;
    client.sendResponse = { state: 'PENDING' };
    const batchResult = await capture.callbacks.batch({
      observations: [{ box: [10, 20, 30, 40] }],
      template: [0.1, 0.2, 0.3],
      brightness: 120
    });

    assert.equal(batchResult, false); // enroll mode returns false to stop loop
    const enrollCalls = client.calls.filter(c => c.path.includes('/enrollments'));
    assert.equal(enrollCalls.length, 1);
    const body = enrollCalls[0].body;
    assert.equal(body.person_id, 'p-1');
    assert.equal(body.consent, true);
    assert.deepEqual(body.template, [0.1, 0.2, 0.3]);
    assert.equal(body.model_version, 'v1.0');
    assert.equal(body.preprocessing_version, 'v1.0');
    assert.equal(body.lighting, 'measured-normal');
    assert.match(body.device, /^camera-[0-9a-f]{17,24}$/);
    assert.equal(doc.getElementById('result').textContent, "Face saved for Alice. In this demo it is marked 'pending approval', which is fine for testing.");
    assert.equal(doc.getElementById('camera-status').textContent, "Face saved for Alice. In this demo it is marked 'pending approval', which is fine for testing.");
  });

  test('recognition request body and departure handling', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();
    doc.getElementById('consent').checked = true;

    await doc.getElementById('recognize').click();

    const capture = FakeAutomaticCapture.lastInstance;
    assert.ok(capture);
    assert.equal(capture.active, true);
    assert.equal(capture.mode, 'attendance');
    assert.equal(doc.getElementById('camera-title').textContent, 'Try recognition');

    const client = FakeFaceClient.lastInstance;
    client.sendResponse = { state: 'MATCHED', person_name: 'Alice' };

    const batchResult = await capture.callbacks.batch({
      observations: [{ box: [5, 5, 50, 50] }],
      template: [0.9],
      brightness: 50
    });

    assert.equal(batchResult, false);
    assert.equal(doc.getElementById('camera-panel').hidden, true);
    assert.equal(doc.getElementById('scan-again').hidden, false);
    const recCalls = client.calls.filter(c => c.path.includes('/recognitions'));
    assert.equal(recCalls.length, 1);
    const body = recCalls[0].body;
    assert.ok(body.capture_session);
    assert.equal(body.person_id, undefined); // No person_id in recognition
    assert.equal(body.consent, undefined);
    assert.equal(body.device, undefined);
    assert.equal(doc.getElementById('recognition-title').textContent, 'Looks like Alice');
    assert.equal(doc.getElementById('recognition-detail').textContent, 'Unverified suggestion — not proof of identity');
    assert.equal(doc.getElementById('result').textContent, '');
  });

  test('result event: dispatches face-result CustomEvent and formats all outcome states', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();

    const states = [
      [{ state: 'SUGGESTED', person_name: 'Bob' }, 'Looks like Bob — Unverified suggestion — not proof of identity'],
      [{ state: 'MATCHED', person_name: 'Bob' }, 'Looks like Bob — Unverified suggestion — not proof of identity'],
      [{ state: 'PENDING' }, 'Face saved for evaluation; approval is pending. Select Start recognition to try an unverified suggestion.'],
      [{ state: 'ACTIVE' }, 'Face enrolled. Select Start recognition.'],
      [{ state: 'REJECTED_DUPLICATE', ambiguous: true }, 'Face was not enrolled. This capture conflicts with multiple saved people. Check the existing people or try again.'],
      [{ state: 'REJECTED_DUPLICATE', ambiguous: false }, 'Face was not enrolled. This face is already registered to another person. Check the existing person or try again.'],
      [{ state: 'OBSERVATION_SAVED' }, 'Observation saved without changing the enrolled reference. Stop the camera or continue.'],
      [{ state: 'UNKNOWN', reason: 'Low quality' }, 'No match found. Adjust lighting or position and try again. Low quality'],
      [{ state: 'COLLECTION_ONLY' }, 'Recognition is unavailable in collection mode. Stop the camera or add another person.'],
      [{ state: 'CUSTOM_STATE' }, 'Unexpected result. Stop the camera and select Refresh before trying again.']
    ];

    for (const [result, expectedMsg] of states) {
      win.dispatchedEvents = [];
      app.showResult(result);
      assert.equal(doc.getElementById('result').textContent, expectedMsg);
      assert.equal(win.dispatchedEvents.length, 1);
      assert.equal(win.dispatchedEvents[0].type, 'face-result');
      assert.deepEqual(win.dispatchedEvents[0].detail, result);
    }
  });

  test('stop and stale callbacks: stops capture, ignores callbacks from old generations', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();
    doc.getElementById('consent').checked = true;

    const enrollBtn = doc.getElementById('people').children[0].children[2].children[0];
    await enrollBtn.click();
    const capture1 = FakeAutomaticCapture.lastInstance;

    // Stop camera
    await doc.getElementById('stop-camera').click();
    assert.equal(capture1.active, false);
    assert.equal(doc.getElementById('camera-panel').hidden, true);
    assert.equal(doc.getElementById('result').textContent, '');

    // Stale callbacks from capture1 must be ignored
    capture1.callbacks.status('Stale status');
    assert.notEqual(doc.getElementById('camera-status').textContent, 'Stale status');

    capture1.callbacks.progress(0.99);
    assert.notEqual(doc.getElementById('progress').value, 0.99);

    capture1.callbacks.error('Stale error');
    assert.notEqual(doc.getElementById('result').textContent, 'Stale error');

    const staleBatch = await capture1.callbacks.batch({ observations: [], brightness: 100 });
    assert.equal(staleBatch, false);
  });

  test('pending retry and switching guards: prevents person/collection changes, enables retry button, supports recovery', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();
    const client = FakeFaceClient.lastInstance;
    doc.getElementById('consent').checked = true;

    // Start enrollment
    const enrollBtn = doc.getElementById('people').children[0].children[2].children[0];
    await enrollBtn.click();
    const capture = FakeAutomaticCapture.lastInstance;

    // Active capture guard prevents changing person or collection
    assert.throws(() => app.guard(), /Stop the current camera before changing person or collection/);

    // Simulate batch network failure that sets client.pending
    client.sendError = new Error('Network timeout');
    client.setPendingOnError = true;

    const batchOutcome = await capture.callbacks.batch({
      observations: [],
      template: [0.1],
      brightness: 100
    });

    assert.deepEqual(batchOutcome, { pending: true });
    assert.equal(doc.getElementById('retry').hidden, false);
    assert.equal(doc.getElementById('error-title').textContent, 'We are not sure the last save finished');

    // Pending guard prevents changing person or collection
    assert.throws(() => app.guard(), /Retry the unresolved save before changing person or collection/);

    // Stop camera with pending save warns user
    await doc.getElementById('stop-camera').click();
    assert.equal(doc.getElementById('result').textContent, '');

    // Beforeunload event prevents unloading when client.pending
    let prevented = false;
    const unloadEvt = { preventDefault: () => { prevented = true; }, returnValue: 'ok' };
    win.dispatchEvent({ type: 'beforeunload', ...unloadEvt });
    for (const fn of win.listeners['beforeunload'] || []) {
      fn(unloadEvt);
    }
    assert.equal(prevented, true);

    // Click retry
    client.retryResponse = { state: 'ACTIVE', person_name: 'Alice' };
    await doc.getElementById('retry').click();
    assert.equal(doc.getElementById('retry').hidden, true);
    assert.equal(doc.getElementById('result').textContent, 'Face saved for Alice.');
    assert.equal(client.pending, null);
  });

  test('async failure in refreshPeople after batch displays confirmation warning', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();
    doc.getElementById('consent').checked = true;

    const client = FakeFaceClient.lastInstance;
    const enrollBtn = doc.getElementById('people').children[0].children[2].children[0];
    await enrollBtn.click();
    const capture = FakeAutomaticCapture.lastInstance;

    client.sendResponse = { state: 'ACTIVE' };
    client.peopleError = new Error('Network glitch on refresh');

    await capture.callbacks.batch({
      observations: [],
      template: [0.5],
      brightness: 100
    });

    assert.ok(doc.getElementById('error-detail').textContent.includes('Saved status is confirmed; refresh the list when connected.'));
  });

  test('visibilitychange and pagehide listeners communicate with capture and lifecycle', async () => {
    doc.getElementById('token').value = 'tok';
    await doc.getElementById('connect').click();
    doc.getElementById('consent').checked = true;

    await doc.getElementById('recognize').click();
    const capture = FakeAutomaticCapture.lastInstance;
    assert.equal(capture.active, true);

    // Visibility change
    doc.hidden = true;
    for (const fn of doc.listeners['visibilitychange'] || []) {
      fn();
    }
    assert.equal(capture.hidden, true);

    // Pagehide stops camera
    for (const fn of win.listeners['pagehide'] || []) {
      fn();
    }
    assert.equal(capture.active, false);
  });
});

describe('DX2 guided workspace', () => {
  const setup = (Client = FakeFaceClient, win = new MockWindow(), Capture = FakeAutomaticCapture) => {
    const doc = new MockDocument();
    const app = initApp({doc, win, FaceClient: Client, AutomaticCapture: Capture});
    const el = id => doc.getElementById(id);
    const connect = async () => { el('token').value = 'manual-token'; await el('connect').click(); };
    const step = expected => {
      assert.deepEqual([1, 2, 3, 4, 5].filter(n => el(`step-${n}`).ariaCurrent === 'step'), [expected]);
    };
    return {doc, win, app, el, connect, step};
  };

  test('tracker follows confirmed collection/person/face state and regresses after deletion', async () => {
    class EmptyClient extends FakeFaceClient {
      constructor(opts) { super(opts); this.collectionsResponse = []; this.peopleResponse = []; }
    }
    const {el, app, connect, step} = setup(EmptyClient);
    step(1);
    assert.equal(el('next-action').textContent, 'Next: Press Enter in the demo terminal, or paste a key below.');
    await connect();
    const client = FakeFaceClient.lastInstance;
    step(2);
    assert.equal(el('next-action').textContent, 'Next: Create a collection.');
    assert.equal(el('add-person').disabled, true);
    assert.equal(el('add-person-reason').textContent, 'Create or select a collection first');
    assert.equal(el('add-person').getAttribute('aria-describedby'), 'add-person-reason');
    client.collectionsResponse = [{id: 'team', name: 'Team'}];
    await app.refreshCollections();
    step(3);
    assert.equal(el('next-action').textContent, 'Next: Add a person to this collection.');
    client.peopleResponse = [{id: 'alice', name: 'Alice', state: 'RECAPTURE_REQUIRED'}];
    await app.refreshPeople();
    step(4);
    assert.equal(el('next-action').textContent, 'Next: Confirm consent, then select Enroll beside the person.');
    assert.equal(el('recognize').disabled, true);
    assert.equal(el('recognize-reason').textContent, 'Enroll a face first');
    for (const state of ['PENDING', 'ACTIVE']) {
      client.peopleResponse[0].state = state;
      await app.refreshPeople();
      step(5);
      assert.equal(el('next-action').textContent, 'Next: Select Start recognition.');
      assert.equal(el('recognize').disabled, false);
    }
    client.peopleResponse[0].state = 'RECAPTURE_REQUIRED';
    await el('people').children[0].children[2].children[4].click();
    step(4);
    client.peopleResponse = [];
    await app.refreshPeople();
    step(3);
  });

  test('row consent reasons, camera and pending priorities update without losing Retry save', async () => {
    const {doc, el, app, connect, step} = setup();
    await connect();
    const actions = el('people').children[0].children[2];
    const enroll = actions.children[0];
    const check = actions.children[2];
    assert.equal(enroll.disabled, true);
    assert.equal(check.disabled, true);
    const reason = el(enroll.getAttribute('aria-describedby'));
    assert.equal(reason.textContent, 'Tick this box before you enroll or check a face.');
    el('consent').checked = true;
    await el('consent').dispatchEvent({type: 'change'});
    assert.equal(enroll.disabled, false);
    assert.equal(reason.textContent, '');
    doc.activeElement = enroll;
    await enroll.click();
    step(5);
    assert.equal(doc.activeElement, el('camera-title'));
    assert.equal(el('next-action').textContent, 'Next: Follow the camera instructions.');
    assert.equal(el('workspace').hidden, true);
    assert.equal(el('camera-panel').hidden, false);
    assert.equal(el('result').textContent, '');
    const capture = FakeAutomaticCapture.lastInstance;
    capture.callbacks.camera({canSwitch: true});
    assert.equal(el('switch-camera').disabled, false);
    capture.callbacks.camera({canSwitch: false});
    assert.equal(el('switch-camera').disabled, true);
    assert.equal(el('switch-camera-reason').textContent, 'No other camera is available.');
    const client = FakeFaceClient.lastInstance;
    capture.callbacks.camera({canSwitch: true});
    client.sendError = Error('Network timeout');
    client.setPendingOnError = true;
    await capture.callbacks.batch({observations: [], template: [1], brightness: 100});
    assert.equal(el('next-action').textContent, 'Next: Select Retry save. A submitted request may already have saved.');
    assert.equal(el('add-person-reason').textContent, 'Retry the previous save first');
    assert.equal(el('retry').hidden, false);
    assert.equal(el('switch-camera').disabled, true);
    assert.equal(el('switch-camera-reason').textContent, 'Retry the previous save first');
    await el('stop-camera').click();
    assert.equal(el('workspace').hidden, false);
    assert.equal(doc.activeElement, enroll);
    assert.match(el('next-action').textContent, /Retry save/);
    await el('retry').click();
    step(5);
    assert.equal(app.getState().client.pending, null);
    assert.equal(el('next-action').textContent, 'Next: Select Start recognition.');
  });

  test('COLLECT mode explains unavailable recognition; failed refresh retains confirmed state', async () => {
    class CollectClient extends FakeFaceClient {
      constructor(opts) { super(opts); this.configResponse.mode = 'COLLECT'; }
    }
    const {el, app, connect, step} = setup(CollectClient);
    await connect();
    step(4);
    assert.equal(el('recognize').disabled, true);
    assert.equal(el('recognize-reason').textContent, 'Recognition is unavailable in collection mode.');
    assert.equal(el('next-action').textContent, 'Next: Stop the camera or add another person.');
    FakeFaceClient.lastInstance.peopleError = Error('Offline');
    await el('refresh').click();
    assert.equal(el('people').children[0].children[0].textContent, 'Alice');
    assert.match(el('next-action').textContent, /Refresh/);
    assert.equal(el('empty').hidden, true);
    await assert.rejects(app.start('recognize'), /Recognition is unavailable in collection mode/);
  });

  test('auto IDs slugify, bound length and suffix collisions; raw IDs override for updates', async () => {
    const {el, connect} = setup();
    await connect();
    const client = FakeFaceClient.lastInstance;
    client.peopleResponse = [
      {id: 'alice-smith', name: 'Existing', state: 'PENDING'},
      {id: 'alice-smith-2', name: 'Existing 2', state: 'ACTIVE'}
    ];
    await el('refresh').click();
    for (const [name, expected] of [
      ['  Alice -- Smith! ', 'alice-smith-3'], ['你好!!!', 'item'],
      ['A'.repeat(50), 'a'.repeat(40)], ['---B---', 'b']
    ]) {
      el('person-name').value = name;
      await el('add-person').click();
      assert.equal(client.calls.filter(c => c.method === 'POST').at(-1).body.id, expected);
    }
    el('person-id').value = 'alice-smith';
    el('person-name').value = 'Alice';
    await el('add-person').click();
    assert.equal(client.calls.filter(c => c.method === 'POST').at(-1).body.id, 'alice-smith');
    el('collection-name').value = 'Team 1';
    await el('add-collection').click();
    assert.equal(client.calls.filter(c => c.method === 'POST').at(-1).body.id, 'team-1-2');
    el('collection-id').value = 'custom-id';
    el('collection-name').value = 'Team 1';
    await el('add-collection').click();
    assert.equal(client.calls.filter(c => c.method === 'POST').at(-1).body.id, 'custom-id');
  });

  test('DX10 layout, primary action, status labels and form retention', async () => {
    const html = readFileSync(new URL('../../src/face_inference/web/index.html', import.meta.url), 'utf8');
    assert.ok(html.indexOf('id="next-action"') < html.indexOf('id="result"'));
    assert.ok(html.indexOf('id="result"') < html.indexOf('id="camera-panel"'));
    assert.match(html, /id="wizard-person"/);
    assert.match(html, /id="result"[^>]*role="status"[^>]*aria-live="polite"/);
    assert.match(html, /Name your collection/);
    assert.match(html, /Your name/);
    assert.match(html, /I agree that this demo may capture my face/);
    const {el, connect, app} = setup();
    await connect();
    const client = FakeFaceClient.lastInstance;
    assert.equal(el('collection-create').open, false);
    client.collectionsResponse = [];
    await app.refreshCollections();
    assert.equal(el('collection-create').open, true);
    assert.equal(el('add-collection').className, '');
    client.collectionsResponse = [{id: 'team-1', name: 'Team One'}];
    client.peopleResponse = [];
    await app.refreshCollections();
    assert.equal(el('add-person').className, '');
    assert.equal(el('recognize').className, '');
    client.peopleResponse = [{id: 'a', name: 'Alice', state: 'NOT_ENROLLED'}, {id: 'b', name: 'Bob', state: 'PENDING'}];
    await app.refreshPeople();
    assert.equal(el('people').children[0].children[1].textContent, 'No face yet');
    assert.equal(el('people').children[0].children[1].getAttribute('title'), 'NOT_ENROLLED');
    assert.equal(el('people').children[1].children[1].textContent, 'Saved, approval pending');
    assert.equal(el('people').children[1].children[1].getAttribute('title'), 'PENDING');
    assert.equal(el('recognize').className, '');
    client.peopleResponse[1].state = 'NOT_ENROLLED';
    await app.refreshPeople();
    const buttons = el('people').children.flatMap(row => row.children[2].children.filter(child => child.tagName === 'BUTTON'));
    assert.equal(buttons.filter(button => button.className === '').length, 1);
    assert.equal(buttons[0].textContent, 'Enroll');
    assert.equal(buttons[0].className, '');
    for (const [name, id, action] of [['collection-name', 'collection-id', 'add-collection'], ['person-name', 'person-id', 'add-person']]) {
      el(name).value = 'Test'; el(id).value = 'test';
      client.sendError = Error('Offline');
      await el(action).click();
      assert.equal(el(name).value, 'Test'); assert.equal(el(id).value, 'test');
      client.sendError = null;
      await el(action).click();
      assert.equal(el(name).value, ''); assert.equal(el(id).value, '');
    }
  });

  test('every capture replaces a previous result and restores the workspace on stop', async () => {
    const {el, connect, app} = setup();
    await connect();
    el('consent').checked = true;
    for (const mode of ['enroll', 'observe', 'recognize']) {
      el('result').textContent = 'Camera stopped.';
      await app.start(mode, mode === 'recognize' ? null : {id: 'p-1', name: 'Alice'});
      assert.equal(el('result').textContent, '');
      assert.equal(el('workspace').hidden, true);
      assert.equal(el('camera-panel').hidden, false);
      await el('stop-camera').click();
      assert.equal(el('workspace').hidden, false);
      assert.equal(el('result').textContent, '');
    }
  });

  test('permission denial stops the failed camera, restores focus and explains recovery', async () => {
    class DeniedCapture extends FakeAutomaticCapture {
      async start() { throw new DOMException('Permission denied', 'NotAllowedError'); }
    }
    const {doc, el, connect, app} = setup(FakeFaceClient, new MockWindow(), DeniedCapture);
    await connect();
    el('consent').checked = true;
    doc.activeElement = el('recognize');
    await el('recognize').click();
    assert.equal(el('camera-panel').hidden, true);
    assert.equal(app.getState().capture, null);
    assert.equal(doc.activeElement, el('recognize'));
    assert.equal(el('error-title').textContent, 'Camera access is blocked');
  });

  test('real camera permission callback restores manual camera recovery', async () => {
    class DeniedCapture extends FakeAutomaticCapture {
      async start() {
        this.stop();
        this.callbacks.error('Allow camera access, then retry');
      }
    }
    const {doc, el, connect, app} = setup(FakeFaceClient, new MockWindow(), DeniedCapture);
    await connect();
    el('consent').checked = true;
    doc.activeElement = el('recognize');
    await el('recognize').click();
    assert.equal(el('camera-panel').hidden, true);
    assert.equal(app.getState().capture, null);
    assert.equal(doc.activeElement, el('recognize'));
    assert.equal(el('error-title').textContent, 'Camera access is blocked');
    assert.equal(el('recognize').disabled, false);
  });

  test('held results ask for Stop, track reset resumes instructions, and collection changes regress guidance', async () => {
    const {el, connect, step} = setup();
    await connect();
    el('consent').checked = true;
    await el('recognize').click();
    const capture = FakeAutomaticCapture.lastInstance;
    const client = FakeFaceClient.lastInstance;
    client.sendResponse = {state: 'SUGGESTED', person_name: 'Alice'};
    assert.equal(await capture.callbacks.batch({observations: []}), false);
    assert.equal(el('camera-panel').hidden, true);
    assert.equal(el('scan-again').hidden, false);
    capture.callbacks.trackReset();
    assert.equal(el('camera-panel').hidden, true);
    client.collectionsResponse.push({id: 'empty-team', name: 'Empty team'});
    await el('refresh').click();
    client.peopleResponse = [];
    el('collection').value = 'empty-team';
    await el('collection').dispatchEvent({type: 'change'});
    await new Promise(resolve => setImmediate(resolve));
    step(3);
    assert.equal(el('next-action').textContent, 'Next: Add a person to this collection.');
  });

  test('authenticated list failure says Connected and Refresh, then recovers without another token', async () => {
    class ListFailureClient extends FakeFaceClient {
      async get(path) {
        if (path === '/api/v1/collections' && !this.recovered) throw Error('Offline');
        return super.get(path);
      }
    }
    const {el, connect, step} = setup(ListFailureClient);
    await connect();
    assert.equal(el('connection').hidden, true);
    assert.equal(el('workspace').hidden, false);
    assert.equal(el('token').value, '');
    assert.equal(el('error-detail').textContent, 'Could not load the list. Select Refresh to try again.');
    assert.match(el('next-action').textContent, /Refresh/);
    FakeFaceClient.lastInstance.recovered = true;
    await el('refresh').click();
    step(5);
  });

  test('failed list refresh cannot generate an ID from stale people', async () => {
    const {el, connect} = setup();
    await connect();
    const client = FakeFaceClient.lastInstance;
    client.peopleError = Error('Offline');
    el('person-name').value = 'Alice';
    await el('add-person').click();
    assert.equal(client.calls.filter(call => call.method === 'POST').length, 0);
    assert.match(el('next-action').textContent, /Refresh/);
  });

  test('unknown face state explains uncertainty and blocks recognition', async () => {
    const {el, connect, app} = setup();
    await connect();
    FakeFaceClient.lastInstance.peopleResponse = [{id: 'alice', name: 'Alice'}];
    await app.refreshPeople();
    assert.equal(el('next-action').textContent, 'Next: Select Refresh to check face status. You can still use the existing actions.');
    assert.equal(el('recognize').disabled, true);
    assert.equal(el('recognize-reason').textContent, 'Enroll a face first');
  });

  test('completed enrollment does not force Stop before starting recognition', async () => {
    const {el, connect, app} = setup();
    await connect();
    el('consent').checked = true;
    await el('people').children[0].children[2].children[0].click();
    const capture = FakeAutomaticCapture.lastInstance;
    assert.equal(await capture.callbacks.batch({observations: [], template: [1], brightness: 100}), false);
    // AutomaticCapture stops itself after an enrollment batch, then notifies the UI.
    capture.stop();
    capture.callbacks.stopped();
    assert.doesNotThrow(() => app.guard());
    assert.equal(el('workspace').hidden, false);
    assert.equal(el('camera-panel').hidden, true);
    assert.equal(app.getState().capture, null);
    assert.equal(el('next-action').textContent, 'Next: Select Start recognition.');
    assert.match(el('result').textContent, /Face saved for Alice/);
    assert.equal(el('recognize').hidden, false);
    assert.equal(el('recognize').disabled, false);
    await el('recognize').click();
    assert.equal(FakeAutomaticCapture.lastInstance.mode, 'attendance');
  });

  test('superseded people refresh cannot overwrite newer results or failure state', async () => {
    const {el, connect, app} = setup();
    await connect();
    const client = FakeFaceClient.lastInstance;
    let release;
    const get = client.get.bind(client);
    client.get = path => path.endsWith('/people') && !release
      ? new Promise(resolve => { release = resolve; }) : get(path);
    const older = app.refreshPeople();
    client.peopleResponse = [{id: 'a', name: 'Alice', state: 'PENDING'}];
    await app.refreshPeople();
    release([{id: 'a', name: 'Alice', state: 'NOT_ENROLLED'}]);
    await older;
    assert.equal(el('recognize').disabled, false);
    assert.equal(el('people').children[0].children[1].textContent, 'Saved, approval pending');
  });

  test('settled save after Stop reconciles retry and controls without changing the result', async () => {
    for (const fails of [false, true]) {
      const {el, connect} = setup();
      await connect();
      const client = FakeFaceClient.lastInstance;
      el('consent').checked = true;
      await el('people').children[0].children[2].children[0].click();
      let settle;
      let started;
      const sending = new Promise(resolve => { started = resolve; });
      client.send = () => {
        client.pending = {path: '/save'};
        started();
        return new Promise((resolve, reject) => { settle = () => {
          if (fails) reject(Error('Offline'));
          else { client.pending = null; resolve({state: 'ACTIVE'}); }
        }; });
      };
      const batch = FakeAutomaticCapture.lastInstance.callbacks.batch({observations: [], template: [1], brightness: 100});
      await sending;
      await el('stop-camera').click();
      const message = el('result').textContent;
      settle();
      await batch;
      assert.equal(el('result').textContent, message);
      assert.equal(el('retry').hidden, !fails);
      assert.equal(el('refresh').disabled, fails);
    }
  });

  test('old capture refresh cannot update a replacement camera on success or failure', async () => {
    for (const fails of [false, true]) {
      const {el, connect, app} = setup();
      await connect();
      const client = FakeFaceClient.lastInstance;
      el('consent').checked = true;
      await el('people').children[0].children[2].children[0].click();
      let settle;
      let started;
      const refreshing = new Promise(resolve => { started = resolve; });
      client.get = () => new Promise((resolve, reject) => { settle = () => fails ? reject(Error('Offline')) : resolve(client.peopleResponse); started(); });
      const batch = FakeAutomaticCapture.lastInstance.callbacks.batch({observations: [], template: [1], brightness: 100});
      await refreshing;
      await el('stop-camera').click();
      await app.start('recognize');
      FakeAutomaticCapture.lastInstance.callbacks.status('New camera');
      settle();
      await batch;
      assert.equal(el('camera-status').textContent, 'New camera');
      assert.equal(el('result').textContent, '');
      assert.equal(el('next-action').textContent, 'Next: Follow the camera instructions.');
    }
  });

  test('failed refresh disables stale actions and selects Refresh guidance', async () => {
    const {el, connect, step} = setup();
    await connect();
    el('consent').checked = true;
    FakeFaceClient.lastInstance.peopleError = Error('Offline');
    await el('refresh').click();
    assert.equal(el('recognize').disabled, true);
    assert.equal(el('people').children[0].children[2].children[0].disabled, true);
    assert.match(el('next-action').textContent, /Refresh/);
    assert.notEqual(el('step-5').ariaCurrent, 'step');
  });

  test('people without faces only offer enrollment and consent reason is shared', async () => {
    const {el, connect, app} = setup();
    await connect();
    FakeFaceClient.lastInstance.peopleResponse = [
      {id: 'a', name: 'Alice', state: 'NOT_ENROLLED'},
      {id: 'b', name: 'Bob', state: 'ACTIVE'}
    ];
    await app.refreshPeople();
    const rows = el('people').children;
    const first = rows[0].children[2].children;
    const second = rows[1].children[2].children;
    assert.deepEqual(first.filter(node => node.tagName === 'BUTTON').map(node => node.textContent), ['Enroll']);
    assert.equal(first[0].getAttribute('aria-describedby'), second[0].getAttribute('aria-describedby'));
    assert.equal(first[0].getAttribute('aria-describedby'), second[2].getAttribute('aria-describedby'));
    assert.ok(![...first, ...second].some(node => node.tagName === 'SPAN' && /consent/i.test(node.textContent)));
  });

  test('auto-ID refresh cannot save into a different collection or bypass a new pending save', async () => {
    for (const pending of [false, true]) {
      class DelayedClient extends FakeFaceClient {
        async get(path) {
          if (this.delayPeople && path.endsWith('/team-1/people')) {
            return new Promise(resolve => { this.release = () => resolve(this.peopleResponse); });
          }
          return super.get(path);
        }
      }
      const {el, connect} = setup(DelayedClient);
      await connect();
      const client = FakeFaceClient.lastInstance;
      client.delayPeople = true;
      el('person-name').value = 'Alice';
      const adding = el('add-person').click();
      await new Promise(resolve => setImmediate(resolve));
      if (pending) client.pending = {path: '/test', body: {}};
      else {
        el('collection').value = 'other-team';
        await el('collection').dispatchEvent({type: 'change'});
      }
      client.release();
      await adding;
      assert.equal(client.calls.filter(call => call.method === 'POST').length, 0);
      assert.match(el(pending ? 'error-title' : 'error-detail').textContent, pending ? /not sure the last save finished/ : /Collection changed/);
    }
  });

  test('handoff scrubs before the first real fetch, uses only Authorization and writes no storage', async () => {
    const {FaceClient} = await import('../../src/face_inference/web/client.mjs');
    for (const hostname of ['127.0.0.1', 'localhost', '[::1]']) {
      const win = new MockWindow();
      const order = [];
      const token = 'synthetic_demo_token_123456';
      win.location = {hostname, hash: '#demo_token=' + token, pathname: '/', search: '?demo=1'};
      win.history.replaceState = (...args) => { order.push(['scrub', ...args]); win.location.hash = ''; };
      for (const name of ['localStorage', 'sessionStorage', 'navigator', 'console']) {
        Object.defineProperty(win, name, {get() { assert.fail('Unexpected access to ' + name); }});
      }
      const responses = [{contract: {}, mode: 'EVALUATION', approved: false}, [], []];
      class RealClient extends FaceClient {
        constructor(opts) {
          super({...opts, fetcher: async (url, init) => {
            order.push(['fetch', url]);
            assert.equal(win.location.hash, '');
            assert.equal(init.headers.Authorization, 'Bearer ' + token);
            assert.equal(url.includes(token), false);
            return {ok: true, json: async () => ({data: responses.shift()})};
          }});
        }
      }
      const {el} = setup(RealClient, win);
      assert.deepEqual(order[0], ['scrub', null, '', '/?demo=1']);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(order[1][0], 'fetch');
      assert.equal(el('token').value, '');
      assert.equal(el('connection').hidden, true);
    }
  });

  test('invalid or non-loopback handoff is ignored and never sent', async () => {
    for (const [hostname, hash] of [
      ['example.com', '#demo_token=synthetic_demo_token_123456'],
      ['127.0.0.1.evil.test', '#demo_token=synthetic_demo_token_123456'],
      ['localhost', '#demo_token=short'], ['localhost', '#demo_token=' + 'a'.repeat(257)],
      ['localhost', '#demo_token=' + 'a'.repeat(16) + '%0A'],
      ['localhost', '#token=synthetic_demo_token_123456']
    ]) {
      FakeFaceClient.lastInstance = null;
      const win = new MockWindow();
      win.location.hostname = hostname;
      win.location.hash = hash;
      const {el, step} = setup(FakeFaceClient, win);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(FakeFaceClient.lastInstance, null);
      // a malformed demo_token on loopback is scrubbed too; other hosts/params are left untouched
      assert.equal(win.location.hash, hostname === 'localhost' && hash.startsWith('#demo_token=') ? '' : hash);
      assert.equal(el('connection').hidden, false);
      step(1);
    }
  });

  test('failed handoff uses safe errors and preserves manual Connect recovery', async () => {
    for (const [failure, expected] of [
      [Object.assign(Error('secret'), {code: 'AUTH_REQUIRED'}), 'This key is not valid any more'],
      [new TypeError('secret'), "Can't reach the demo server"],
      [Object.assign(Error('secret'), {name: 'AbortError'}), "Can't reach the demo server"],
      [Error('secret'), 'Something went wrong']
    ]) {
      let rejected = true;
      class FailingClient extends FakeFaceClient {
        async get(path) { if (rejected) throw failure; return super.get(path); }
      }
      const win = new MockWindow();
      win.location.hash = '#demo_token=synthetic_demo_token_123456';
      const {el, connect, step} = setup(FailingClient, win);
      await new Promise(resolve => setImmediate(resolve));
      step(1);
      assert.equal(win.location.hash, '');
      assert.equal(el('token').value, '');
      assert.equal(el('connection').hidden, false);
      assert.equal(el('error-title').textContent, expected);
      assert.doesNotMatch(el('error-detail').textContent, /secret/);
      rejected = false;
      await connect();
      assert.equal(el('connection').hidden, true);
    }
  });
});

test('W1 wizard exposes one screen per step and a private-key command', () => {
  const html = readFileSync(new URL('../../src/face_inference/web/index.html', import.meta.url), 'utf8');
  for (const id of ['connection', 'wizard-person', 'camera-panel', 'wizard-recognize']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /face-inference token --config ~\/\.face-inference-demo\/config\.json/);
  assert.match(html, /Who is enrolling\?/);
  assert.match(html, /Try recognition/);
});


test('W1 consent and name gate the next step', async () => {
  const doc = new MockDocument();
  initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  doc.getElementById('token').value = 'token';
  await doc.getElementById('connect').click();
  const next = doc.getElementById('wizard-next');
  assert.equal(next.disabled, true);
  assert.match(doc.getElementById('wizard-hint').textContent, /name/i);
  doc.getElementById('person-name').value = 'Aman';
  await doc.getElementById('person-name').dispatchEvent({type: 'input'});
  assert.equal(next.disabled, true);
  assert.match(doc.getElementById('wizard-hint').textContent, /consent/i);
  doc.getElementById('consent').checked = true;
  await doc.getElementById('consent').dispatchEvent({type: 'change'});
  assert.equal(next.disabled, false);
});

test('W1 selects an existing person, retries capture and advances after save', async () => {
  const doc = new MockDocument(), win = new MockWindow();
  initApp({doc, win, FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  const el = id => doc.getElementById(id);
  el('token').value = 'token';
  await el('connect').click();
  assert.equal(el('wizard-person').hidden, false);
  assert.equal(el('wizard-recognize').hidden, true);
  await el('existing-people').children[0].click();
  assert.equal(el('person-name').value, 'Alice');
  el('consent').checked = true;
  await el('consent').dispatchEvent({type: 'change'});
  await el('wizard-next').click();
  const first = FakeAutomaticCapture.lastInstance;
  assert.equal(el('camera-panel').hidden, false);
  assert.equal(el('wizard-person').hidden, true);
  first.callbacks.captureState({state: 'DIFFERENT_FACE_DETECTED', retry: true});
  assert.equal(el('error-card').hidden, false);
  assert.equal(el('error-action').textContent, 'Try again');
  await el('error-action').click();
  const second = FakeAutomaticCapture.lastInstance;
  assert.notEqual(second, first);
  assert.equal(second.active, true);
  await second.callbacks.batch({observations: [], template: [1], brightness: 100});
  second.stop();
  assert.equal(el('camera-panel').hidden, true);
  assert.equal(el('wizard-recognize').hidden, false);
  assert.match(el('result').textContent, /Face saved for Alice/);
  assert.equal(FakeFaceClient.lastInstance.calls.filter(call => call.path.endsWith('/people') && call.method === 'POST').length, 0);
});

test('W1 maps errors to clear actions and opens Manage', async () => {
  for (const [failure, title, action] of [
    [new TypeError('fetch failed'), "Can't reach the demo server", 'Try again'],
    [Object.assign(Error('hidden'), {code: 'AUTH_REQUIRED'}), 'This key is not valid any more', 'Paste a key instead'],
    [Object.assign(Error('hidden'), {name: 'NotAllowedError'}), 'Camera access is blocked', 'Try again'],
    [Error('Face capture timed out. Please try again.'), 'We could not get 5 clear photos in time', 'Try again'],
    [Object.assign(Error('hidden'), {code: 'REJECTED_DUPLICATE'}), 'This face is already saved for another person', 'Manage']
  ]) {
    class FailingClient extends FakeFaceClient { async get(path) { if (path === '/api/v1/config' && (failure instanceof TypeError || failure.code === 'AUTH_REQUIRED')) throw failure; return super.get(path); } }
    const doc = new MockDocument();
    const app = initApp({doc, win: new MockWindow(), FaceClient: FailingClient, AutomaticCapture: FakeAutomaticCapture});
    doc.getElementById('token').value = 'token';
    await doc.getElementById('connect').click();
    if (!(failure instanceof TypeError) && failure.code !== 'AUTH_REQUIRED') {
      doc.getElementById('consent').checked = true;
      await app.start('enroll', {id: 'p-1', name: 'Alice'});
      const capture = FakeAutomaticCapture.lastInstance;
      if (failure.code) { FakeFaceClient.lastInstance.sendError = failure; await capture.callbacks.batch({observations: [], template: [1], brightness: 100}); }
      else capture.callbacks.error(failure.name === 'NotAllowedError' ? 'Allow camera access, then retry' : failure.message);
    }
    assert.equal(doc.getElementById('error-title').textContent, title);
    assert.equal(doc.getElementById('error-action').textContent, action);
  }
  const doc = new MockDocument();
  initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  doc.getElementById('token').value = 'token';
  await doc.getElementById('connect').click();
  await doc.getElementById('manage-link').click();
  assert.equal(doc.getElementById('manage').open, true);
  assert.equal(doc.getElementById('people').children[0].children[0].textContent, 'Alice');
});

test('W1 preserves error mapping when loading collections after connecting', async () => {
  for (const [failure, title] of [
    [Object.assign(Error('expired'), {code: 'TOKEN_EXPIRED'}), 'This key is not valid any more'],
    [new TypeError('fetch failed'), "Can't reach the demo server"]
  ]) {
    class FailingClient extends FakeFaceClient {
      async get(path) { if (path === '/api/v1/collections') throw failure; return super.get(path); }
    }
    const doc = new MockDocument();
    initApp({doc, win: new MockWindow(), FaceClient: FailingClient, AutomaticCapture: FakeAutomaticCapture});
    doc.getElementById('token').value = 'token';
    await doc.getElementById('connect').click();
    assert.equal(doc.getElementById('error-title').textContent, title);
  }
});

test('W1 returns to Connect if the key expires while refreshing after a save', async () => {
  const doc = new MockDocument();
  const app = initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  doc.getElementById('token').value = 'token';
  await doc.getElementById('connect').click();
  doc.getElementById('consent').checked = true;
  await app.start('enroll', {id: 'p-1', name: 'Alice'});
  FakeFaceClient.lastInstance.get = async () => { throw Object.assign(Error('expired'), {code: 'TOKEN_EXPIRED'}); };
  await FakeAutomaticCapture.lastInstance.callbacks.batch({observations: [], template: [1], brightness: 100});
  assert.equal(doc.getElementById('error-title').textContent, 'This key is not valid any more');
  assert.equal(doc.getElementById('connection').hidden, false);
});

test('W1 copies only the documented command and requires a collection', async () => {
  class EmptyClient extends FakeFaceClient {
    constructor(options) { super(options); this.collectionsResponse = []; }
  }
  const doc = new MockDocument(), win = new MockWindow();
  let copied;
  win.navigator = {clipboard: {writeText: async value => { copied = value; }}};
  initApp({doc, win, FaceClient: EmptyClient, AutomaticCapture: FakeAutomaticCapture});
  await doc.getElementById('copy-command').click();
  assert.equal(copied, 'face-inference token --config ~/.face-inference-demo/config.json');
  doc.getElementById('token').value = 'token';
  await doc.getElementById('connect').click();
  doc.getElementById('person-name').value = 'Aman';
  doc.getElementById('consent').checked = true;
  await doc.getElementById('consent').dispatchEvent({type: 'change'});
  assert.equal(doc.getElementById('wizard-next').disabled, true);
  assert.match(doc.getElementById('wizard-hint').textContent, /collection/i);
});

test('W1 retries an unresolved person creation before opening the camera', async () => {
  const doc = new MockDocument();
  initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  const el = id => doc.getElementById(id);
  el('token').value = 'token';
  await el('connect').click();
  const client = FakeFaceClient.lastInstance;
  client.sendError = Error('network'); client.setPendingOnError = true;
  el('person-name').value = 'New Person'; el('consent').checked = true;
  await el('wizard-next').click();
  const pending = client.pending;
  assert.equal(pending.body.id, 'new-person');
  assert.equal(el('retry').hidden, false);
  await el('retry').click();
  assert.equal(client.calls.find(call => call.method === 'RETRY').request, pending);
  assert.equal(FakeAutomaticCapture.lastInstance.mode, 'enroll');
  assert.equal(el('camera-panel').hidden, false);
});

test('W1 uses capture error codes even when browser messages are opaque', async () => {
  for (const [code, title] of [['CAMERA_DENIED', 'Camera access is blocked'], ['NO_CAMERA', 'No camera found'], ['CAPTURE_TIMEOUT', 'We could not get 5 clear photos in time']]) {
    const doc = new MockDocument();
    const app = initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
    doc.getElementById('token').value = 'token';
    await doc.getElementById('connect').click();
    doc.getElementById('consent').checked = true;
    await app.start('enroll', {id: 'p-1', name: 'Alice'});
    FakeAutomaticCapture.lastInstance.callbacks.error('opaque browser error', code);
    assert.equal(doc.getElementById('error-title').textContent, title);
    assert.equal(doc.getElementById('error-action').textContent, 'Try again');
    assert.equal(doc.getElementById('error-card').getAttribute('data-code'), code);
  }
});

test('W2 wizard has one canvas guide and a modal Manage entry', () => {
  const html = readFileSync(new URL('../../src/face_inference/web/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../../src/face_inference/web/style.css', import.meta.url), 'utf8');
  assert.match(html, /<dialog id="manage"/);
  assert.doesNotMatch(css, /\.camera::after/);
  assert.match(html, /Your name.*Enroll.*Recognize/s);
});

test('W2 hides noise and unavailable camera switching', async () => {
  const doc = new MockDocument();
  const app = initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  const el = id => doc.getElementById(id);
  el('token').value = 'token';
  await el('connect').click();
  assert.equal(el('result').textContent, '');
  el('consent').checked = true;
  await app.start('enroll', {id: 'p-1', name: 'Alice'});
  FakeAutomaticCapture.lastInstance.callbacks.camera({canSwitch: false});
  assert.equal(el('switch-camera').hidden, true);
  await el('stop-camera').click();
  assert.equal(el('result').textContent, '');
});


test('W2 recognition moves through ready, scanning, and result states', async () => {
  const doc = new MockDocument();
  const app = initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  const el = id => doc.getElementById(id);
  el('token').value = 'token';
  await el('connect').click();
  el('consent').checked = true;
  await app.start('recognize');
  assert.equal(el('progress').hidden, true);
  assert.equal(el('progress-text').hidden, true);
  FakeFaceClient.lastInstance.sendResponse = {state: 'UNKNOWN'};
  await FakeAutomaticCapture.lastInstance.callbacks.batch({observations: []});
  assert.equal(el('recognition-title').textContent, 'No match found');
  assert.equal(el('recognition-result').hidden, false);
  assert.equal(el('recognize').hidden, true);
  assert.equal(el('scan-again').hidden, false);
  await el('stop-recognition').click();
  assert.equal(el('recognition-result').hidden, true);
  assert.equal(el('recognize').hidden, false);
});

test('W2 Manage opens and closes', async () => {
  const doc = new MockDocument();
  initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  const el = id => doc.getElementById(id);
  assert.equal(el('manage-link').hidden, true);
  el('token').value = 'token';
  await el('connect').click();
  await el('manage-link').click();
  assert.equal(el('manage').open, true);
  await el('manage-close').click();
  assert.equal(el('manage').open, false);
});

test('W2 starting capture from Manage closes the dialog', async () => {
  const doc = new MockDocument();
  const app = initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  const el = id => doc.getElementById(id);
  el('token').value = 'token';
  await el('connect').click();
  el('consent').checked = true;
  await el('manage-link').click();
  await app.start('enroll', {id: 'p-1', name: 'Alice'});
  assert.equal(el('manage').open, false);
  assert.equal(el('camera-panel').hidden, false);
});


test('W2 labels rejected and recapture statuses', async () => {
  const doc = new MockDocument();
  const app = initApp({doc, win: new MockWindow(), FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  const el = id => doc.getElementById(id);
  el('token').value = 'token';
  await el('connect').click();
  FakeFaceClient.lastInstance.peopleResponse = [
    {id: 'a', name: 'A', state: 'REJECTED_DUPLICATE'},
    {id: 'b', name: 'B', state: 'RECAPTURE_REQUIRED'}
  ];
  await app.refreshPeople();
  assert.equal(el('people').children[0].children[1].textContent, 'Not saved: face belongs to another person');
  assert.equal(el('people').children[1].children[1].textContent, 'Needs a new capture');
});

test('existing-person choices only say "face saved" for a saved face', async () => {
  class StatesClient extends FakeFaceClient {
    constructor(...args) {
      super(...args);
      this.peopleResponse = [
        {id: 'a', name: 'Ann', state: 'PENDING'}, {id: 'b', name: 'Bob', state: 'REJECTED_DUPLICATE'},
        {id: 'c', name: 'Cy', state: 'NOT_ENROLLED'}, {id: 'd', name: 'Di', state: 'ACTIVE'}];
    }
  }
  const doc = new MockDocument(), win = new MockWindow();
  initApp({doc, win, FaceClient: StatesClient, AutomaticCapture: FakeAutomaticCapture});
  const el = id => doc.getElementById(id);
  el('token').value = 'token';
  await el('connect').click();
  assert.deepEqual(el('existing-people').children.map(button => button.textContent), [
    'Continue as Ann · face saved', 'Continue as Bob · no face saved yet',
    'Continue as Cy · no face saved yet', 'Continue as Di · face saved']);
});


test('RC2 connect screen shows press-Enter primary instructions and collapses paste-key', () => {
  const html = readFileSync(new URL('../../src/face_inference/web/index.html', import.meta.url), 'utf8');
  assert.match(html, /Connect to your demo/);
  assert.match(html, /This tab is not connected \(for example after a reload or a demo restart\)\./);
  assert.match(html, /<ol class="connect-steps">/);
  assert.match(html, /Go to the terminal window where the demo is running\./);
  assert.match(html, /Press Enter\. This page opens again, already connected\./);
  assert.match(html, /Using another terminal\? Run:/);
  assert.match(html, /face-inference demo --open/);
  assert.match(html, /<details id="token-details">/);
  assert.match(html, /<summary>Paste a key instead<\/summary>/);
  assert.match(html, /id="copy-demo-command"[^>]*>Copy</);
  assert.match(html, /id="copy-command"[^>]*>Copy</);
  assert.match(html, /id="token"/);
  assert.match(html, /id="connect"/);
  // details collapsed by default (no open attribute)
  assert.doesNotMatch(html, /<details[^>]*id="token-details"[^>]*\bopen\b/);
});

test('RC2 copy buttons copy commands, never a key', async () => {
  const doc = new MockDocument(), win = new MockWindow();
  const copied = [];
  win.navigator = {clipboard: {writeText: async value => { copied.push(value); }}};
  initApp({doc, win, FaceClient: FakeFaceClient, AutomaticCapture: FakeAutomaticCapture});
  await doc.getElementById('copy-demo-command').click();
  await doc.getElementById('copy-command').click();
  assert.equal(copied[0], 'face-inference demo --open');
  assert.equal(copied[1], 'face-inference token --config ~/.face-inference-demo/config.json');
  for (const value of copied) {
    assert.doesNotMatch(value, /^[A-Za-z0-9_-]{16,256}$/);
    assert.doesNotMatch(value, /secret|token=/i);
  }
});

test('RC2 auth error mentions pressing Enter and opens details for a pasted key', async () => {
  class AuthFailClient extends FakeFaceClient {
    async get(path) {
      if (path === '/api/v1/config') throw Object.assign(Error('secret'), {code: 'TOKEN_INVALID'});
      return super.get(path);
    }
  }
  const doc = new MockDocument(), win = new MockWindow();
  initApp({doc, win, FaceClient: AuthFailClient, AutomaticCapture: FakeAutomaticCapture});
  doc.getElementById('token').value = 'bad-key';
  await doc.getElementById('connect').click();
  assert.equal(doc.getElementById('error-title').textContent, 'This key is not valid any more');
  assert.match(doc.getElementById('error-detail').textContent, /Press Enter in the demo terminal to reopen this page connected/);
  assert.doesNotMatch(doc.getElementById('error-detail').textContent, /secret/);
  assert.equal(doc.getElementById('token-details').open, true);
});
