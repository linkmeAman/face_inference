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
    let recognitionResult = false;
    let canSwitch = false;
    let returnFocus = null;
    let connecting = false;
    let pastedConnect = false;
    let screen = 0;
    let selectedPerson = null;
    let retryOperation = null;
    let errorAction = null;
    let command = 'face-inference token --config ~/.face-inference-demo/config.json';
    let serveMode = false;
    let launcherKnown = false;
    $('connection').hidden = true;
    const demoCommand = 'face-inference demo --open';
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
        const nameMissing = !$('person-name').value.trim();
        const consentMissing = !$('consent').checked;
        if ($('wizard-next')) $('wizard-next').disabled = !launcherKnown || !currentCollection || nameMissing || consentMissing || Boolean(client?.pending || capture?.active);
        if ($('wizard-hint')) $('wizard-hint').textContent = !currentCollection ? 'Create a collection first.' : nameMissing ? 'Enter a name.' : consentMissing ? 'Confirm consent.' : '';
        const busy = client?.pending ? 'Retry the previous save first'
            : capture?.active ? 'Stop the camera first' : '';
        const noCollection = currentCollection ? '' : 'Create or select a collection first';
        const knownPeople = !loadFailed && peopleCollection === currentCollection ? people : null;
        const stale = loadFailed ? 'Select Refresh to load the list first' : '';
        const eligible = knownPeople?.some(person => ['ACTIVE', 'PENDING'].includes(person.state));
        const checkingLauncher = launcherKnown ? '' : 'Checking the server…';
        disabled($('collection'), 'collection-reason', busy || noCollection);
        disabled($('refresh'), 'refresh-reason', busy);
        disabled($('add-collection'), 'add-collection-reason', busy);
        disabled($('add-person'), 'add-person-reason', busy || noCollection || stale);
        disabled($('recognize'), 'recognize-reason', busy || noCollection || stale ||
            (config?.mode === 'COLLECT' ? 'Recognition is unavailable in collection mode.' : !eligible ? 'Enroll a face first' : '') || checkingLauncher);
        disabled($('switch-camera'), 'switch-camera-reason', client?.pending
            ? 'Retry the previous save first' : canSwitch ? '' : 'No other camera is available.');
        $('switch-camera').hidden = !canSwitch;
        $('switch-camera-reason').hidden = true;
        const needsConsent = !$('consent').checked && peopleControls.some(control => control.consent);
        consentReason.textContent = needsConsent ? 'Tick this box before you enroll or check a face.' : '';
        for (const {button, reasonId, person, consent} of peopleControls) {
            const reason = busy || stale || (consent && !needsConsent ? checkingLauncher : '');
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
        $('recognize').className = '';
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
        else if (!client) next = serveMode ? 'Paste the key printed by face-inference token, then select Connect.' : 'Press Enter in the demo terminal, or paste a key below.';
        else if (!currentCollection) next = 'Create a collection.';
        else if (!knownPeople) next = 'Select Refresh to load people before checking enrollment status.';
        else if (!knownPeople.length) next = 'Add a person to this collection.';
        else if (config?.mode === 'COLLECT') next = 'Stop the camera or add another person.';
        else if (eligible) next = 'Select Start recognition.';
        else if (unknownState) next = 'Select Refresh to check face status. You can still use the existing actions.';
        else next = 'Confirm consent, then select Enroll beside the person.';
        const region = $('next-action');
        if (region && region.textContent !== 'Next: ' + next) region.textContent = 'Next: ' + next;
        if ($('wizard-person')) $('wizard-person').hidden = screen !== 1;
        if ($('wizard-recognize')) $('wizard-recognize').hidden = screen !== 3;
        if ($('step-label')) {
            $('step-label').hidden = screen === 0;
            $('step-label').textContent = 'Step ' + screen + ' of 3';
            $('steps').hidden = screen === 0;
            for (let n = 1; n <= 3; n++) $('step-' + n).ariaCurrent = n === screen ? 'step' : null;
        }
        $('manage-link').hidden = screen === 0;
        $('recognition-result').hidden = !recognitionResult;
        $('recognize-intro').hidden = recognitionResult;
        $('recognize').hidden = recognitionResult;
        $('scan-again').hidden = !recognitionResult;
        $('stop-recognition').hidden = !recognitionResult;
        for (let n = 1; n <= 3; n++) {
            const item = $('step-' + n);
            if (item.firstElementChild) item.firstElementChild.textContent = n < screen ? '✓' : String(n);
        }
        if ($('first-collection')) $('first-collection').hidden = Boolean(currentCollection);
        if ($('collect-explanation')) $('collect-explanation').hidden = config?.mode !== 'COLLECT';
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
        const code = err.code || '';
        const detail = err.message || String(err);
        let title = 'Something went wrong', explanation = detail, action = 'Try again';
        errorAction = () => retryOperation?.mode === 'create-person' ? $('wizard-next').click()
            : retryOperation ? start(retryOperation.mode, retryOperation.person) : client ? refreshCollections() : connect();
        if (client?.pending) {
            title = 'We are not sure the last save finished'; explanation = 'Retry the same save to check its result.'; action = 'Retry save';
            errorAction = () => $('retry').click();
        } else if (['AUTH_REQUIRED', 'TOKEN_INVALID', 'TOKEN_EXPIRED', 'TOKEN_SCOPE'].includes(code)) {
            title = serveMode ? 'That key was not accepted' : 'This key is not valid any more'; explanation = serveMode ? 'Run face-inference token on the server and paste the key again.' : 'Every demo restart creates a new key. Press Enter in the demo terminal to reopen this page connected.';
            if (capture) stop();
            client = null; screen = 0; $('connection').hidden = !launcherKnown; $('workspace').hidden = true;
            if (pastedConnect) { const d = $('token-details'); if (d) d.open = true; }
            action = serveMode ? 'Enter the key again' : 'Paste a key instead';
            errorAction = () => { const d = $('token-details'); if (d) d.open = true; $('token').focus(); };
        } else if (err instanceof TypeError || ['AbortError', 'TimeoutError'].includes(err.name) || /fetch|network/i.test(detail)) {
            title = serveMode ? "Can't reach the face server" : "Can't reach the demo server";
            explanation = serveMode ? 'The face-inference server may have stopped. Start it again, then reload this page.' : 'The terminal running face-inference demo may have stopped. Start it again, then reload this page.';
            errorAction = () => win.location.reload();
        } else if (code === 'CONSENT_REQUIRED') {
            title = 'Consent is required'; explanation = 'Please confirm consent before capturing a face.'; screen = 1; errorAction = () => $('consent').focus();
        } else if (code === 'REJECTED_DUPLICATE') {
            title = 'This face is already saved for another person'; explanation = 'Check the saved people in Manage.'; action = 'Manage'; errorAction = openManage;
        } else if (['PERSON_NOT_FOUND', 'COLLECTION_NOT_FOUND'].includes(code)) {
            title = 'That person/collection no longer exists'; explanation = 'Refresh the list to see the current people and collections.'; action = 'Refresh'; errorAction = refreshCollections;
        } else if (['RATE_LIMIT', 'STORAGE_BUSY', 'SERVICE_UNAVAILABLE'].includes(code)) {
            title = serveMode ? 'The server is busy, try again in a moment' : 'The demo is busy, try again in a moment'; explanation = 'Wait a moment and try again.';
        } else if (['MODEL_MISMATCH', 'INCOMPATIBLE_GALLERY'].includes(code)) {
            title = 'Saved faces were made with a different model'; explanation = 'Review saved faces in Manage.'; action = 'Manage'; errorAction = openManage;
        } else if (code === 'CAMERA_DENIED' || err.name === 'NotAllowedError' || /allow camera access|permission denied/i.test(detail)) {
            title = 'Camera access is blocked'; explanation = 'Open your browser site settings, allow Camera for this page, and check camera access in your device settings.';
        } else if (code === 'NO_CAMERA' || /no camera|notfounderror|device.*not found|requested device not found/i.test(detail)) {
            title = 'No camera found'; explanation = 'Connect a camera and check your device settings, then try again.';
        } else if (code === 'CAMERA_IN_USE' || code === 'CAMERA_STOPPED') {
            title = 'Camera stopped'; explanation = 'Close other apps using the camera, then try again.';
        } else if (code === 'CAPTURE_TIMEOUT' || /timed? out|timeout/i.test(detail)) {
            title = 'We could not get 5 clear photos in time'; explanation = 'Use good light, keep one face in view, and hold still.';
        }
        if ($('error-card')) {
            $('error-card').hidden = false; $('error-card').setAttribute('data-code', code);
            $('error-title').textContent = title; $('error-detail').textContent = explanation; $('error-action').textContent = action;
            $('error-action').hidden = Boolean(client?.pending);
        }
        if (pastedConnect) { const d = $('token-details'); if (d) d.open = true; }
        message('', 'error');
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
        if (screen === 2) screen = 1;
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
            const cell = doc.createElement('td');
            cell.textContent = person.name;
            const id = doc.createElement('small');
            id.textContent = person.id;
            cell.append(id);
            row.append(cell);

            const status = doc.createElement('td');
            status.textContent = {NOT_ENROLLED: 'No face yet', PENDING: 'Saved, approval pending', ACTIVE: 'Enrolled', REJECTED_DUPLICATE: 'Not saved: face belongs to another person', RECAPTURE_REQUIRED: 'Needs a new capture'}[person.state] || 'Unknown status';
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
        if ($('existing-people')) {
            $('existing-people').replaceChildren();
            for (const person of people) {
                const button = doc.createElement('button');
                button.type = 'button'; button.className = 'secondary';
                button.textContent = 'Continue as ' + person.name + (['PENDING', 'ACTIVE'].includes(person.state) ? ' · face saved' : ' · no face saved yet');
                button.addEventListener('click', () => { selectedPerson = person; $('person-name').value = person.name; guide(); });
                $('existing-people').append(button);
            }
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
        if (result.state === 'REJECTED_DUPLICATE') error(Object.assign(Error('Check the saved people in Manage.'), {code: result.state}));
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
            ? 'Looks like ' + result.person_name + ' — Unverified suggestion — not proof of identity'
            : result.state === 'MATCHED'
                ? 'Looks like ' + result.person_name + ' — Unverified suggestion — not proof of identity'
                : (text[result.state] || 'Unexpected result. Stop the camera and select Refresh before trying again.');

        message(resultMessage, ['ACTIVE', 'PENDING', 'OBSERVATION_SAVED', 'MATCHED', 'SUGGESTED'].includes(result.state) ? 'success' : 'info');
        dispatchEvent(new CustomEvent('face-result', {detail: result}));
        guide();
    }

    async function start(mode, person = null) {
        guard();
        if (!launcherKnown) throw Error('Checking the server, try again in a moment');
        if (!ready()) throw Error('Select a collection first');
        if (mode === 'recognize' && config.mode === 'COLLECT') {
            throw Error('Recognition is unavailable in collection mode. Stop the camera or add another person.');
        }
        if (!$('consent').checked) {
            throw Error('Confirm consent for the selected person before capture');
        }

        const own = ++generation;
        let live = false; // AutomaticCapture.start() calls stop() first, which fires stopped; ignore that one
        const collection = currentCollection;
        const captureSession = crypto.randomUUID();

        operation = {mode, collection, person};
        retryOperation = {mode, person};
        screen = mode === 'recognize' ? 3 : 2;
        if ($('error-card')) $('error-card').hidden = true;
        returnFocus = $('manage').open ? $('manage-link') : doc.activeElement;
        if ($('manage').open) $('manage').close();
        heldResult = false;
        recognitionResult = false;
        canSwitch = false;
        message('');
        $('workspace').hidden = true;
        $('camera-panel').hidden = false;
        $('progress').value = 0;
        $('progress').hidden = mode === 'recognize';
        $('progress-text').hidden = mode === 'recognize';
        $('stop-camera').textContent = mode === 'recognize' ? 'Stop' : 'Cancel';
        if ($('scan-again-camera')) $('scan-again-camera').hidden = true;
        if ($('enroll-another-camera')) $('enroll-another-camera').hidden = true;
        $('camera-title').textContent = person ? 'Enroll your face' : 'Try recognition';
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
                    if ($('progress-text')) $('progress-text').textContent = Math.round(value * config.contract.batch_size) + ' of ' + config.contract.batch_size + ' good photos';
                }
            },
            captureState: state => {
                if (own === generation && state.retry) {
                    stop();
                    error(Error('Start a fresh capture and keep one face in the guide.'));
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
                    if (screen === 2) screen = 1;
                    heldResult = false;
                    canSwitch = false;
                    guide();
                    if (returnFocus?.isConnected !== false) returnFocus?.focus?.();
                    returnFocus = null;
                }
            },
            error: (value, code) => {
                if (own === generation) {
                    stop();
                    error(Object.assign(Error(value === 'Allow camera access, then retry'
                        ? 'Allow camera access in your browser and device settings, then try again.' : value), {code}));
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
                    retryOperation = null;

                    try {
                        await refreshPeople();
                    } catch (failure) {
                        if (own !== generation) return false;
                        error(failure.code || failure instanceof TypeError || ['AbortError', 'TimeoutError'].includes(failure.name)
                            ? failure : Error('Saved status is confirmed; refresh the list when connected.'));
                    }
                    if (own !== generation) return false;

                    if (mode !== 'recognize') {
                        if (mode === 'enroll' && ['ACTIVE', 'PENDING'].includes(result.state)) {
                            screen = 3;
                            message("Face saved for " + person.name + "." + (result.state !== 'PENDING' ? '' : ' ' + (serveMode ? 'It' : 'In this demo it') + " is marked 'pending approval', which is fine for testing."), 'success');
                        }
                        held = $('result').textContent;
                        heldResult = true;
                        guide();
                        $('camera-status').textContent = held;
                        return false;
                    }

                    const matched = ['MATCHED', 'SUGGESTED'].includes(result.state);
                    $('recognition-title').textContent = matched ? 'Looks like ' + result.person_name : 'No match found';
                    $('recognition-detail').textContent = matched ? 'Unverified suggestion — not proof of identity' : 'Adjust lighting or position and try again.';
                    $('recognition-result').className = matched ? 'success' : 'info';
                    message('');
                    stop();
                    recognitionResult = true;
                    guide();
                    return false;
                } catch (failure) {
                    if (own === generation) {
                        error(failure);
                        $('camera-status').textContent = 'Please try again.';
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

    async function connect(token = $('token').value.trim(), fromPaste = false) {
        guard();
        pastedConnect = fromPaste;
        if (!token) throw Error('Paste the token from your local terminal, then select Connect.');
        if (connecting) return;
        connecting = true;

        const next = new FaceClient({token});
        let nextConfig;
        try {
            nextConfig = await next.get('/api/v1/config');
        } catch (failure) {
            error(failure.code || failure instanceof TypeError || ['AbortError', 'TimeoutError'].includes(failure.name)
                ? failure : Error('Could not connect. Check the service and key, then try again.'));
            return;
        } finally {
            connecting = false;
        }
        client = next;
        config = nextConfig;
        screen = 1;

        $('token').value = '';
        $('connection').hidden = true;
        $('workspace').hidden = false;
        try {
            await refreshCollections();
        } catch (failure) {
            error(failure.code || failure instanceof TypeError || ['AbortError', 'TimeoutError'].includes(failure.name)
                ? failure : Error('Could not load the list. Select Refresh to try again.'));
        }
        guide();
    }
    bind('connect', () => connect($('token').value.trim(), true));
    bind('copy-command', () => win.navigator.clipboard.writeText(command));
    bind('copy-demo-command', () => win.navigator.clipboard.writeText(demoCommand));
    bind('error-action', async () => { $('error-card').hidden = true; await errorAction?.(); });
    function openManage() { $('manage').showModal(); }
    bind('manage-link', openManage);
    bind('manage-close', () => $('manage').close());
    bind('manage-add-collection', async () => { $('collection-name').value = $('manage-collection-name').value; await $('add-collection').click(); });
    bind('wizard-next', async () => {
        guard();
        if (!$('consent').checked || !$('person-name').value.trim()) return;
        let person = selectedPerson;
        if (!person) {
            const collection = currentCollection;
            const name = $('person-name').value.trim();
            await refreshPeople();
            guard();
            if (collection !== currentCollection) throw Error('Collection changed. Try again.');
            person = {id: autoId(name, people), name};
            retryOperation = {mode: 'create-person', person, collection};
            await client.send(path('people', collection), {...person, metadata: {}});
            await refreshPeople();
            guard();
            if (collection !== currentCollection) throw Error('Collection changed. Try again.');
        }
        await start('enroll', person);
    });
    bind('scan-again', () => { stop(); return start('recognize'); });
    bind('scan-again-camera', () => { stop(); return start('recognize'); });
    bind('stop-recognition', () => { stop(); recognitionResult = false; message(''); guide(); });
    bind('enroll-another', () => { stop(); recognitionResult = false; message(''); screen = 1; selectedPerson = null; $('person-name').value = ''; $('consent').checked = false; guide(); });
    bind('enroll-another-camera', () => $('enroll-another').click());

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

    bind('stop-camera', () => { stop(); message(''); });

    bind('retry', async () => {
        const previous = retryOperation;
        const result = await client.retry();
        $('retry').hidden = true;
        if ($('error-card')) $('error-card').hidden = true;
        stop();
        await refreshCollections();
        if (previous?.mode === 'create-person') {
            if (currentCollection !== previous.collection) throw Error('Collection changed. Try again.');
            await start('enroll', previous.person);
            return;
        }
        showResult(result);
        if (previous?.mode === 'enroll' && ['ACTIVE', 'PENDING'].includes(result.state)) {
            screen = 3;
            message("Face saved for " + previous.person.name + "." + (result.state !== 'PENDING' ? '' : ' ' + (serveMode ? 'It' : 'In this demo it') + " is marked 'pending approval', which is fine for testing."), 'success');
            guide();
        }
    });

    $('collection')?.addEventListener('change', () => {
        const selected = $('collection').value;
        Promise.resolve().then(() => {
            guard();
            currentCollection = selected;
            selectedPerson = null;
            return refreshPeople();
        }).catch(failure => {
            $('collection').value = currentCollection;
            error(failure);
        });
    });

    $('consent')?.addEventListener('change', guide);
    $('person-name')?.addEventListener('input', () => { selectedPerson = null; guide(); });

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

    // The same page serves `face-inference serve` (and Docker), which has no demo terminal to press Enter in.
    function useServeCopy() {
        serveMode = true;
        command = 'face-inference token';
        doc.title = 'Face inference';
        doc.querySelector('header h1').textContent = 'Face inference';
        const section = $('connection');
        section.querySelector('h2').textContent = 'Connect to the face server';
        section.querySelector('p').textContent = 'Paste the private API key. To print it, run this on the server:';
        section.querySelector('.connect-steps').hidden = true;
        const demoCommandBox = $('copy-demo-command').parentElement;
        demoCommandBox.hidden = demoCommandBox.previousElementSibling.hidden = true;
        const details = $('token-details');
        details.open = true;
        details.querySelector('summary').hidden = true;
        $('copy-command').previousElementSibling.textContent = command;
        $('copy-command').nextElementSibling.textContent = 'If the server was started with --config, FACE_INFERENCE_HOME or FACE_STANDALONE_CONFIG, run the exact token command it printed at startup. Docker: docker compose exec face face-inference token. Tip: add | pbcopy (macOS) to copy the key.';
        $('consent').nextSibling.textContent = 'I agree that my face may be captured and stored, encrypted, on this face server.';
        if (capture?.active) stop();
        if ($('consent').checked) $('consent').checked = false;
        doc.querySelector('footer').firstChild.textContent = 'No liveness check: do not use results for unattended security decisions. ';
        guide();
    }
    let healthTimer;
    const healthTimeout = new Promise(resolve => { healthTimer = setTimeout(resolve, 5000); });
    Promise.race([
        Promise.resolve().then(() => win?.fetch?.('/health')).then(response => response?.json()),
        healthTimeout
    ]).then(body => {
        if (body?.data?.launcher !== 'demo') useServeCopy();
    }, useServeCopy).catch(() => {}).finally(() => {
        clearTimeout(healthTimer);
        launcherKnown = true;
        $('connection').hidden = Boolean(client);
        guide();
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
