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

The terminal should show `Models: PASS`, a `Demo: http://127.0.0.1:<port>/` address, the data directory, `Demo collection ready`, enrollment guidance, and instructions to stop with Ctrl+C. Leave it running. The browser opens already connected; follow the page's **Next:** guidance:

1. **Connect:** confirm the page is connected. If the browser did not open, open the printed URL and use the token command below.
2. **Collection:** select the ready Demo collection.
3. **Add person:** enter a name and add the person.
4. **Enroll:** obtain and tick consent, click **Enroll**, allow camera access, and follow the positioning guidance. Until consent is ticked, **Enroll** is disabled with `Check consent for this person first`. Expect `Face saved for evaluation; approval is pending. Select Start recognition to try an unverified suggestion.` and `PENDING` in the person row. A duplicate shows `Face was not enrolled. This face is already registered to another person. Check the existing person or try again.`
5. **Recognize:** start recognition and face the camera again. Expect `Possible match: <name> (unverified). Move away before the next scan.` (state `SUGGESTED`) or `No match found. Adjust lighting or position and try again.` In non-evaluation setups a match shows `Matched: <name>. Move away before the next scan.` Stop the camera when finished.

If the browser does not open, open the printed URL and run the following in another terminal. Paste the resulting token into the page's API token field and select **Connect**; never share the token.

```sh
.venv-demo/bin/face-inference token --config ~/.face-inference-demo/config.json
```

On Windows, use `.\.venv-demo\Scripts\face-inference.exe token --config "$HOME\.face-inference-demo\config.json"` in PowerShell. The automatic handoff uses a URL fragment that the page removes immediately; browser or local process observers may still see it. Treat the token as an administrative secret.

## 2. Troubleshooting

| Problem | What to try |
| --- | --- |
| No page | Keep the launcher running and open its printed loopback URL; use the token command above if needed. |
| Camera denied | Allow camera access in the browser and operating system, close other apps using it, and retry on the printed local URL. |
| Models missing | Run the `face-inference models fetch --config ...` command printed by the launcher, using the virtual-environment executable, then start the demo again. |
| Port busy | Choose another port: `.venv-demo/bin/face-inference demo --port 6123` (use the Windows executable above on Windows). |
| Token rejected | Get the token from the demo config with the command above, paste it into **API token**, and select **Connect**. Use only the URL of your own local demo. |

See [common problems](common-problems.md) for more help.

## 3. Stop, keep or reset your data

Press Ctrl+C in the launcher terminal and confirm the process exits. The demo data remains in `~/.face-inference-demo`, including its encrypted templates, config and key; restarting the demo reuses it. To permanently delete the marked demo directory, run:

```sh
.venv-demo/bin/face-inference demo --reset
```

Confirm the prompt with `y`; `--yes` skips the prompt. On Windows, use `.\.venv-demo\Scripts\face-inference.exe demo --reset`. Reset deletes the marked demo directory and its data, not backups or browser caches. See [deletion](deletion.md) for limitations.

## 4. Run the automated checks

These checks need no physical camera. From the repository root on macOS or Linux, prepare a development environment and browser-test dependencies; Chrome is required for browser e2e:

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -e ".[dev]"
npm ci
scripts/check.sh
```

The script does not install dependencies. It runs Ruff, pytest, JavaScript app tests, package tests, and browser e2e. Expect Ruff to pass, zero failed tests, and a Playwright summary. Use `scripts/check.sh --no-e2e` to skip browser e2e. To run the stages individually:

```sh
python -m ruff check src tests tools
python -m pytest -q
node --test tests/js/*.test.mjs
npm test --prefix packages/face-capture
npm run test:e2e --prefix packages/face-capture
```

The e2e suite uses Chrome's fake camera. The shell check and Windows commands have not been manually verified on Windows.

## 5. What this does NOT prove

These results are unverified evaluation suggestions, not proof of identity or accuracy certification. The system has no liveness detection; a no match or a false suggestion is possible. Read the [demo assessment](demo-assessment.md) before using results for decisions.
