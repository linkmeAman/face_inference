# Test it yourself

## 1. Quick webcam demo

From a local checkout, you need Python 3.10 or newer, a current browser, a webcam, and network access to install the package and fetch missing models. On macOS or Linux, run from the repository root:

```sh
python3 -m venv .venv-demo
.venv-demo/bin/python -m pip install .
.venv-demo/bin/face-inference demo
```

On Windows PowerShell (not manually verified):

```powershell
python -m venv .venv-demo
.\.venv-demo\Scripts\python.exe -m pip install .
.\.venv-demo\Scripts\face-inference.exe demo
```

The terminal should show `Models: PASS`, a `Demo: http://127.0.0.1:<port>/` address, the data directory, `Demo collection ready`, enrollment guidance, instructions to stop with Ctrl+C, and `Lost the page? Press Enter here to open it again, already connected.` Leave it running. Pressing Enter in this terminal reopens the page already connected and prints `Opened the demo page again.` The browser opens already connected to the ready Demo collection. The page header is **Face demo**, with **Step N of 3** and steps **Your name**, **Enroll**, **Recognize**:

1. **Your name — Who is enrolling?** Enter **Your name**, or choose `Continue as <name> · face saved` / `Continue as <name> · no face saved yet` for someone already in this collection. Tick `I agree that this demo may capture my face and store it, encrypted, on this computer.` **Next: open camera** stays disabled with a hint until a name and consent are given; then select it and allow camera access.
2. **Enroll — Enroll your face:** Keep one face inside the single guide circle in good light. Follow the live instruction, such as `Capturing...` or `Move closer`, and the progress bar labeled `N of 5 good photos`. Allow about 10–15 seconds. If you leave the circle, the page says `Your face left the circle, so the capture started again. Hold still.` **Cancel** stops the capture. After saving, it says `Face saved for <name>. In this demo it is marked 'pending approval', which is fine for testing.` and advances to step 3.
3. **Recognize — Try recognition:** Select **Start scanning** and face the camera. The result card shows `Looks like <name>` with `Unverified suggestion — not proof of identity`, or `No match found`. Use **Scan again** to retry, **Enroll someone else** to return to step 1, or **Done** to finish.

The footer's **Manage** link opens a dialog with the collection selector, **Refresh**, **Create another collection**, and a **Person | Face status | Actions** table. Actions include **Enroll**, **Check face**, and **Delete face**; checking or deleting a face appears only after face data exists.

Failures show a card explaining what happened and what to do, with an action button such as **Try again**. Examples include `Can't reach the demo server`, `This key is not valid any more`, `Camera access is blocked`, and `This face is already saved for another person`. For a duplicate, use **Manage** to check saved people.

If the browser does not connect automatically, or you reload the tab, it shows **Connect to your demo**. Follow its instructions: `Go to the terminal window where the demo is running.` / `Press Enter. This page opens again, already connected.` / `Using another terminal? Run: face-inference demo --open`. The key is kept only in the tab's memory; reopening from the terminal reconnects you without copying it.

From another terminal, run `face-inference demo --open`. From this checkout, use:

```sh
.venv-demo/bin/face-inference demo --open
```

On Windows PowerShell, use `.\.venv-demo\Scripts\face-inference.exe demo --open`. Success prints `Opened the running demo at http://127.0.0.1:<port>/ (already connected).` If no demo is running, it prints `No demo is running. Start it with: face-inference demo` and exits with status 1. `--open` cannot be combined with `--reset` or `--port`.

As a fallback, expand **Paste a key instead**. Its **Copy** button copies `face-inference token --config ~/.face-inference-demo/config.json`; on macOS, add `| pbcopy` to copy the key straight to your clipboard. From this checkout, run the following in another terminal, paste the resulting token into **Private key**, and select **Connect**; never share the token.

```sh
.venv-demo/bin/face-inference token --config ~/.face-inference-demo/config.json
```

On Windows, use `.\.venv-demo\Scripts\face-inference.exe token --config "$HOME\.face-inference-demo\config.json"` in PowerShell. The browser opens through the private file `~/.face-inference-demo/open.html`, readable only by you, which forwards to the page and is deleted when the demo stops. The token never appears in a command line. Every `face-inference demo` start creates a new API token: old tabs and tokens stop working, but data and enrolled faces are kept. The command above prints the current token. Treat it as an administrative secret.

## 2. Troubleshooting

| Problem | What to try |
| --- | --- |
| No page | Keep the launcher running and press Enter in its terminal, or run `face-inference demo --open` from another terminal (use the virtual-environment executable above). |
| Camera denied | Allow camera access in the browser and operating system, close other apps using it, and retry on the printed local URL. |
| Models missing | Run the `face-inference models fetch --config ...` command printed by the launcher, using the virtual-environment executable, then start the demo again. |
| Port busy | Choose another port: `.venv-demo/bin/face-inference demo --port 6123` (use the Windows executable above on Windows). |
| Token rejected / page asks for a key | Press Enter in the demo terminal, or run `face-inference demo --open` from another terminal. Each demo start changes the token. As a fallback, expand **Paste a key instead**, get the current token from the demo config with the command above, paste it into **Private key**, and select **Connect**. Use only the URL of your own local demo. |

See [common problems](common-problems.md) for more help.

## 3. Stop, keep or reset your data

Press Ctrl+C in the launcher terminal and confirm the process exits. The demo data remains in `~/.face-inference-demo`, including its encrypted templates, config and key; restarting the demo keeps the data and encryption key but changes the API token. To permanently delete the marked demo directory, run:

```sh
.venv-demo/bin/face-inference demo --reset
```

Confirm the prompt with `y`; `--yes` skips the prompt. On Windows, use `.\.venv-demo\Scripts\face-inference.exe demo --reset`. Reset refuses while the demo is running: `A demo is still running on http://127.0.0.1:<port>/. Stop it (Ctrl+C) before resetting.` Reset deletes the marked demo directory and its data, not backups or browser caches. See [deletion](deletion.md) for limitations.

## 4. Run the automated checks

These checks need no physical camera. From the repository root on macOS or Linux, prepare a development environment and browser-test dependencies; Chrome is required for browser e2e:

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -e ".[dev]"
npm ci
scripts/check.sh
```

The script does not install dependencies. Its stages are Ruff, Pytest, Build package, JS app tests, Package tests, and Browser e2e. Expect Ruff to pass, zero failed tests, and a Playwright summary. Use `scripts/check.sh --no-e2e` to skip browser e2e. To run the stages individually:

```sh
python -m ruff check src tests tools
python -m pytest -q
npm run build --prefix packages/face-capture
node --test tests/js/*.test.mjs
npm test --prefix packages/face-capture
npm run test:e2e --prefix packages/face-capture
```

The e2e suite uses Chrome's fake camera. The shell check and Windows commands have not been manually verified on Windows.

### Optional real-face check (synthetic faces)

With the development environment above, ffmpeg on PATH, Chrome, and the checked-in synthetic-face dataset, run:

```sh
npm run test:real-face --prefix packages/face-capture
```

This exercises enrollment and recognition with synthetic faces through a fake camera and the real models; it needs no physical webcam. It is slow: run it alone, without other test suites.

## 5. What this does NOT prove

These results are unverified evaluation suggestions, not proof of identity or accuracy certification. With synthetic faces, a lookalike from the same narrow group can be suggested, and a different photo of the same person may not be recognized. Thresholds are not tuned for production. The system has no liveness detection; a no match or a false suggestion is possible. Read the [demo assessment](demo-assessment.md) before using results for decisions.
