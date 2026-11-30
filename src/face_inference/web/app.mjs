import {AutomaticCapture as DefaultAutomaticCapture} from './browser-face/capture.mjs';
import {FaceClient as DefaultFaceClient, buildCameraFingerprint} from './client.mjs';

/**
 * Initializes the Face workspace browser application.
 * Supports minimal test seams for injecting custom DOM and client/capture fakes.
 */
export function initApp(options = {}) {
    const {
        FaceClient = DefaultFaceClient,
        AutomaticCapture = DefaultAutomaticCapture,
        doc = globalThis.document,
        win = globalThis.window,
    } = options;

    let demoToken = '';
    if (['127.0.0.1', 'localhost', '[::1]'].includes(win?.location?.hostname)) {
        const value = new URLSearchParams(win.location.hash.slice(1)).get('demo_token');
        if (value !== null) {
            if (/^[A-Za-z0-9_-]{16,256}$/.test(value)) demoToken = value;
            // scrub even a malformed value so it never lingers in the URL or history
            win.history.replaceState(null, '', win.location.pathname + win.location.search);
        }
    }

    const $ = id => doc.getElementById(id);
    const confirm = (msg) => (win?.confirm ? win.confirm(msg) : globalThis.confirm?.(msg) ?? true);
    const dispatchEvent = (evt) => (win?.dispatchEvent ? win.dispatchEvent(evt) : globalThis.dispatchEvent?.(evt));

    let client = null;
    let config = null;
    let capture = null;
    let generation = 0;
    let currentCollection = '';
    let operation = null;
    let collections = [];
    let people = null;
    let peopleCollection = '';
    let peopleControls = [];
    let peopleRequest = 0;
    let loadFailed = false;
    let heldResult = false;
    let canSwitch = false;
    let returnFocus = null;
    let connecting = false;
    const consentReason = doc.createElement('span');
    consentReason.id = 'consent-reason';
    consentReason.className = 'disabled-reason';
    $('consent').parentElement.append(consentReason);

    function disabled(button, reasonId, reason) {
        button.disabled = Boolean(reason);
        const description = $(reasonId);
        if (description) {
            button.setAttribute('aria-describedby', reasonId);
            description.textContent = reason;
        }
    }

    function guide() {
        const busy = client?.pending ? 'Retry the previous save first'
            : capture?.active ? 'Stop the camera first' : '';
        const noCollection = currentCollection ? '' : 'Create or select a collection first';
        const knownPeople = !loadFailed && peopleCollection === currentCollection ? people : null;
        const stale = loadFailed ? 'Select Refresh to load the list first' : '';
        const eligible = knownPeople?.some(person => ['ACTIVE', 'PENDING'].includes(person.state));
        disabled($('collection'), 'collection-reason', busy || noCollection);
        disabled($('refresh'), 'refresh-reason', busy);
        disabled($('add-collection'), 'add-collection-reason', busy);
        disabled($('add-person'), 'add-person-reason', busy || noCollection || stale);
        disabled($('recognize'), 'recognize-reason', busy || noCollection || stale ||
            (config?.mode === 'COLLECT' ? 'Recognition is unavailable in collection mode.' : !eligible ? 'Enroll a face first' : ''));
        disabled($('switch-camera'), 'switch-camera-reason', client?.pending
            ? 'Retry the previous save first' : canSwitch ? '' : 'No other camera is available.');
        const needsConsent = !$('consent').checked && peopleControls.some(control => control.consent);
        consentReason.textContent = needsConsent ? 'Tick this box before you enroll or check a face.' : '';
        for (const {button, reasonId, person, consent} of peopleControls) {
            const reason = busy || stale;
            disabled(button, reasonId, reason ? person.name + ': ' + reason : '');
            if (!reason && consent && needsConsent) {
                button.disabled = true;
                button.setAttribute('aria-describedby', consentReason.id);
            }
        }

        const unknownState = knownPeople?.some(person =>
            !['ACTIVE', 'PENDING', 'NOT_ENROLLED', 'RECAPTURE_REQUIRED', 'REJECTED_DUPLICATE'].includes(person.state));
        const step = loadFailed ? 0 : !client ? 1 : !currentCollection ? 2 : !knownPeople?.length ? 3
            : eligible && config?.mode !== 'COLLECT' ? 5 : 4;
        $('connect').className = step === 1 ? '' : 'secondary';
        $('add-collection').className = step === 2 ? '' : 'secondary';
        $('add-person').className = step === 3 ? '' : 'secondary';
        $('recognize').className = step === 5 ? '' : 'secondary';
        let primaryEnroll = false;
        for (const control of peopleControls) {
            const primary = step === 4 && control.button.textContent === 'Enroll' && !primaryEnroll;
            control.button.className = primary ? '' : 'secondary';
            if (primary) primaryEnroll = true;
        }
        for (let n = 1; n <= 5; n++) {
            const item = $('step-' + n);
            if (item) item.ariaCurrent = n === step ? 'step' : null;
        }
        let next;
        if (client?.pending) next = 'Select Retry save. A submitted request may already have saved.';
        else if (capture) next = heldResult ? 'Select Stop.' : 'Follow the camera instructions.';
        else if (loadFailed) next = 'Select Refresh to load the list. The last confirmed list is still shown.';
        else if (!client) next = 'Paste the token from your local terminal, then select Connect.';
        else if (!currentCollection) next = 'Create a collection.';
        else if (!knownPeople) next = 'Select Refresh to load people before checking enrollment status.';
        else if (!knownPeople.length) next = 'Add a person to this collection.';
        else if (config?.mode === 'COLLECT') next = 'Stop the camera or add another person.';
        else if (eligible) next = 'Select Start recognition.';
        else if (unknownState) next = 'Select Refresh to check face status. You can still use the existing actions.';
        else next = 'Confirm consent, then select Enroll beside the person.';
        const region = $('next-action');
        if (region && region.textContent !== 'Next: ' + next) region.textContent = 'Next: ' + next;
    }

    function autoId(name, items) {
        const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'item';
        let id = base;
        for (let n = 2; items.some(item => item.id === id); n++) {
            const suffix = '-' + n;
            id = base.slice(0, 40 - suffix.length).replace(/-+$/g, '') + suffix;
        }
        return id;
    }

    function message(value, kind = 'info') {
        $('result').textContent = value;
        $('result').className = kind;
    }

    function error(err) {
        message(err.name === 'NotAllowedError'
            ? 'Allow camera access in your browser and device settings, then try again.'
            : err.message || String(err), 'error');
        $('retry').hidden = !client?.pending;
        guide();
    }

    function path(resource, collection = currentCollection) {
        return '/api/v1/collections/' + encodeURIComponent(collection) + '/' + resource;
    }

    function guard() {
        if (client?.pending) {
            throw Error('Retry the unresolved save before changing person or collection');
        }
        if (capture?.active) {
            throw Error('Stop the current camera before changing person or collection');
        }
    }

    function stop() {
        generation++;
        capture?.stop();
        capture = null;
        operation = null;
        $('camera-panel').hidden = true;
        $('workspace').hidden = !client;
        heldResult = false;
        canSwitch = false;
        guide();
        if (returnFocus?.isConnected !== false) returnFocus?.focus?.();
        returnFocus = null;
    }

    function ready() {
        return Boolean(client && currentCollection);
    }

    async function refreshPeople() {
        const selected = currentCollection;
        const request = ++peopleRequest;
        if (!selected) {
            $('people').replaceChildren();
            people = [];
            peopleCollection = '';
            peopleControls = [];
            $('empty').hidden = false;
            $('empty').textContent = 'No collections yet. Create a collection to begin.';
            guide();
            return;
        }

        let loaded;
        try {
            loaded = await client.get(path('people', selected));
        } catch (failure) {
            if (selected === currentCollection && request === peopleRequest) { loadFailed = true; guide(); }
            throw failure;
        }
        if (selected !== currentCollection || request !== peopleRequest) return;
        people = loaded;
        peopleCollection = selected;
        loadFailed = false;
        peopleControls = [];

        $('people').replaceChildren();
        $('empty').hidden = people.length > 0;
        $('empty').textContent = 'No people yet. Add a person to this collection.';

        for (const person of people) {
            const row = doc.createElement('tr');
            for (const value of [person.name, person.id]) {
                const cell = doc.createElement('td');
                cell.textContent = value;
                row.append(cell);
            }

            const status = doc.createElement('td');
            status.textContent = {NOT_ENROLLED: 'No face yet', PENDING: 'Saved, approval pending', ACTIVE: 'Enrolled'}[person.state] || person.state;
            status.setAttribute('title', person.state);
            row.append(status);

            const actions = doc.createElement('td');
            const actionConfigs = [
                ['Enroll', () => start('enroll', person)],
                ['Check face', () => start('observe', person)],
                ['Delete face', async () => {
                    guard();
                    if (!confirm('Delete the saved face and capture evidence for ' + person.name + '?')) {
                        return;
                    }
                    await client.send(path('people/' + encodeURIComponent(person.id) + '/face'), {}, 'DELETE');
                    message('Face data deleted.');
                    await refreshPeople();
                }]
            ];

            for (const [label, handler] of actionConfigs) {
                if (person.state === 'NOT_ENROLLED' && label !== 'Enroll') continue;
                const button = doc.createElement('button');
                button.type = 'button';
                button.className = 'secondary';
                button.textContent = label;
                button.addEventListener('click', () => Promise.resolve().then(handler).catch(error));
                const reason = doc.createElement('span');
                reason.id = 'person-reason-' + peopleControls.length;
                reason.className = 'disabled-reason';
                peopleControls.push({button, reasonId: reason.id, person, consent: label !== 'Delete face'});
                actions.append(button, reason);
            }

            row.append(actions);
            $('people').append(row);
        }
        guide();
    }

    async function refreshCollections(preferred = currentCollection) {
        let items;
        try {
            items = await client.get('/api/v1/collections');
        } catch (failure) {
            loadFailed = true;
            guide();
            throw failure;
        }
        collections = items;
        $('collection-create').open = items.length === 0;
        loadFailed = false;
        $('collection').replaceChildren();

        for (const item of items) {
            const option = doc.createElement('option');
            option.value = item.id;
            option.textContent = item.name;
            $('collection').append(option);
        }

        currentCollection = items.some(item => item.id === preferred)
            ? preferred
            : (items[0]?.id || '');

        $('collection').value = currentCollection;
        await refreshPeople();
    }

    function showResult(result) {
        const recognitionNext = config?.mode === 'COLLECT'
            ? ' Stop the camera or add another person.'
            : ' Select Start recognition' + (result.state === 'PENDING' ? ' to try an unverified suggestion.' : '.');
        const text = {
            PENDING: 'Face saved for evaluation; approval is pending.' + recognitionNext,
            ACTIVE: 'Face enrolled.' + recognitionNext,
            REJECTED_DUPLICATE: result.ambiguous
                ? 'Face was not enrolled. This capture conflicts with multiple saved people. Check the existing people or try again.'
                : 'Face was not enrolled. This face is already registered to another person. Check the existing person or try again.',
            OBSERVATION_SAVED: 'Observation saved without changing the enrolled reference. Stop the camera or continue.',
            UNKNOWN: 'No match found. Adjust lighting or position and try again.' + (result.reason ? ' ' + result.reason : ''),
            COLLECTION_ONLY: 'Recognition is unavailable in collection mode. Stop the camera or add another person.'
        };

        const resultMessage = result.state === 'SUGGESTED'
            ? 'Possible match: ' + result.person_name + ' (unverified). Move away before the next scan.'
            : result.state === 'MATCHED'
                ? 'Matched: ' + result.person_name + '. Move away before the next scan.'
                : (text[result.state] || 'Unexpected result. Stop the camera and select Refresh before trying again.');

        message(resultMessage, ['ACTIVE', 'PENDING', 'OBSERVATION_SAVED', 'MATCHED', 'SUGGESTED'].includes(result.state) ? 'success' : 'info');
        dispatchEvent(new CustomEvent('face-result', {detail: result}));
        guide();
    }

    async function start(mode, person = null) {
        guard();
        if (!ready()) throw Error('Select a collection first');
        if (mode === 'recognize' && config.mode === 'COLLECT') {
            throw Error('Recognition is unavailable in collection mode. Stop the camera or add another person.');
        }
        if (person && !$('consent').checked) {
            throw Error('Confirm consent for the selected person before capture');
        }

        const own = ++generation;
        let live = false; // AutomaticCapture.start() calls stop() first, which fires stopped; ignore that one
        const collection = currentCollection;
        const captureSession = crypto.randomUUID();

        operation = {mode, collection, person};
        returnFocus = doc.activeElement;
        heldResult = false;
        canSwitch = false;
        message('');
        $('workspace').hidden = true;
        $('camera-panel').hidden = false;
        $('progress').value = 0;
        $('camera-title').textContent = person
            ? 'Capture ' + person.name
            : 'Recognize in ' + $('collection').selectedOptions[0].textContent;
        $('camera-title')?.focus?.();

        let held = '';

        capture = new AutomaticCapture($('video'), $('overlay'), {...config.contract, diagnostics: false}, {
            status: value => {
                if (own === generation && !held) {
                    $('camera-status').textContent = value;
                }
            },
            progress: value => {
                if (own === generation) {
                    $('progress').value = value;
                }
            },
            camera: cam => {
                if (own === generation) {
                    $('switch-camera').disabled = !cam.canSwitch;
                    canSwitch = cam.canSwitch;
                    guide();
                }
            },
            trackReset: () => {
                if (own !== generation) return;
                held = '';
                heldResult = false;
                guide();
            },
            stopped: () => {
                if (own === generation && live) {
                    capture = null;
                    operation = null;
                    $('camera-panel').hidden = true;
                    $('workspace').hidden = !client;
                    heldResult = false;
                    canSwitch = false;
                    guide();
                    if (returnFocus?.isConnected !== false) returnFocus?.focus?.();
                    returnFocus = null;
                }
            },
            error: value => {
                if (own === generation) {
                    stop();
                    error(Error(value === 'Allow camera access, then retry'
                        ? 'Allow camera access in your browser and device settings, then try again.' : value));
                }
            },
            batch: async batch => {
                const resource = mode === 'enroll'
                    ? 'enrollments'
                    : mode === 'observe'
                        ? 'observations'
                        : 'recognitions';

                const body = {
                    capture_session: mode === 'recognize' ? crypto.randomUUID() : captureSession,
                    observations: batch.observations,
                    model_version: config.contract.model_version,
                    preprocessing_version: config.contract.preprocessing_version
                };

                if (person) {
                    const settings = $('video').srcObject?.getVideoTracks()[0]?.getSettings() || {};
                    const device = await buildCameraFingerprint(settings);

                    const lighting = batch.brightness < 70
                        ? 'measured-dark'
                        : batch.brightness > 180
                            ? 'measured-bright'
                            : 'measured-normal';

                    Object.assign(body, {
                        person_id: person.id,
                        consent: true,
                        template: batch.template,
                        device,
                        lighting
                    });
                }

                if (own !== generation) return false;

                try {
                    const result = await client.send(path(resource, collection), body);
                    if (own !== generation) return false;

                    showResult(result);

                    try {
                        await refreshPeople();
                    } catch {
                        if (own !== generation) return false;
                        message($('result').textContent + ' Saved status is confirmed; refresh the list when connected.');
                    }
                    if (own !== generation) return false;

                    if (mode !== 'recognize') {
                        held = $('result').textContent;
                        heldResult = true;
                        guide();
                        $('camera-status').textContent = held;
                        return false;
                    }

                    if (['MATCHED', 'SUGGESTED'].includes(result.state)) {
                        held = $('result').textContent;
                        heldResult = true;
                        guide();
                        $('camera-status').textContent = held;
                        return {waitForDeparture: true};
                    }

                    return true;
                } catch (failure) {
                    if (own === generation) {
                        error(failure);
                        $('camera-status').textContent = failure.message;
                    }
                    return client.pending ? {pending: true} : false;
                } finally {
                    $('retry').hidden = !client?.pending;
                    guide();
                }
            }
        });

        try {
            const started = capture.start(mode === 'recognize' ? 'attendance' : 'enroll');
            live = true;
            guide();
            await started;
        } catch (failure) {
            if (own === generation) stop();
            throw failure;
        }
    }

    function bind(id, callback) {
        $(id)?.addEventListener('click', () => Promise.resolve().then(callback).catch(error));
    }

    async function connect(token = $('token').value.trim()) {
        guard();
        if (!token) throw Error('Paste the token from your local terminal, then select Connect.');
        if (connecting) return;
        connecting = true;

        const next = new FaceClient({token});
        let nextConfig;
        try {
            nextConfig = await next.get('/api/v1/config');
        } catch (failure) {
            message(['AUTH_REQUIRED', 'TOKEN_SCOPE', 'TOKEN_INVALID', 'TOKEN_EXPIRED'].includes(failure.code)
                ? 'The token was not accepted. Copy the token from the terminal running this demo and try again.'
                : failure instanceof TypeError || ['AbortError', 'TimeoutError'].includes(failure.name)
                    ? "Can't reach the local service. Check that it is running, then try Connect again."
                    : 'Could not connect. Check the service and token, then try again.');
            $('result').className = 'error';
            guide();
            return;
        } finally {
            connecting = false;
        }
        client = next;
        config = nextConfig;

        $('token').value = '';
        $('connection').hidden = true;
        $('workspace').hidden = false;
        $('notice').hidden = false;

        $('notice').textContent = config.approved
            ? 'Approved matching policy loaded. Use this workspace only for the policy’s validated scope.'
            : config.mode === 'COLLECT'
                ? 'Collection mode: faces are saved; recognition is unavailable.'
                : 'Evaluation mode: recognition suggestions are provisional and unverified. They do not establish liveness or trigger actions.';

        try {
            await refreshCollections();
            message('Connected.', 'success');
        } catch {
            message('Connected, but the list could not load. Select Refresh to try again.');
        }
        guide();
    }
    bind('connect', () => connect());

    bind('add-collection', async () => {
        guard();
        const name = $('collection-name').value.trim();
        const id = $('collection-id').value.trim() || autoId(name, collections);
        await client.send('/api/v1/collections', {
            id,
            name
        });
        $('collection-name').value = '';
        $('collection-id').value = '';
        await refreshCollections(id);
        message('Collection created.', 'success');
    });

    bind('add-person', async () => {
        guard();
        if (!ready()) throw Error('Create a collection first');
        const collection = currentCollection;
        const name = $('person-name').value.trim();
        const explicitId = $('person-id').value.trim();
        // Generate against a fresh list so a failed refresh cannot reuse an existing ID.
        if (!explicitId) await refreshPeople();
        guard();
        if (collection !== currentCollection) throw Error('Collection changed. Select Add person again.');
        await client.send(path('people', collection), {
            id: explicitId || autoId(name, people),
            name,
            metadata: {}
        });
        $('person-name').value = '';
        $('person-id').value = '';
        await refreshPeople();
        message('Person saved.', 'success');
    });

    bind('refresh', async () => {
        guard();
        await refreshCollections();
    });

    bind('recognize', () => start('recognize'));

    bind('switch-camera', async () => {
        await capture?.switchCamera();
    });

    bind('stop-camera', () => {
        stop();
        message(client?.pending
            ? 'Camera stopped. A submitted request may have saved; use Retry save.'
            : 'Camera stopped.');
    });

    bind('retry', async () => {
        const result = await client.retry();
        $('retry').hidden = true;
        stop();
        showResult(result);
        await refreshCollections();
    });

    $('collection')?.addEventListener('change', () => {
        const selected = $('collection').value;
        Promise.resolve().then(() => {
            guard();
            currentCollection = selected;
            return refreshPeople();
        }).catch(failure => {
            $('collection').value = currentCollection;
            error(failure);
        });
    });

    $('consent')?.addEventListener('change', guide);

    doc?.addEventListener('visibilitychange', () => {
        capture?.setVisibility(doc.hidden);
    });

    win?.addEventListener('pagehide', stop);

    win?.addEventListener('beforeunload', event => {
        if (client?.pending) {
            event.preventDefault();
            event.returnValue = '';
        }
    });

    guide();
    if (demoToken) {
        $('token').value = '';
        connect(demoToken).catch(error);
        demoToken = '';
    }

    return {
        getState: () => ({ client, config, capture, generation, currentCollection, operation }),
        guard,
        stop,
        start,
        ready,
        refreshPeople,
        refreshCollections,
        showResult
    };
}

// Auto-initialize when loaded in a browser document
if (typeof document !== 'undefined' && document.getElementById && document.getElementById('connect')) {
    initApp();
}

export {DefaultAutomaticCapture as AutomaticCapture, DefaultFaceClient as FaceClient};
