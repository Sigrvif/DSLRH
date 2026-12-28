# 07 — Testing the apps on the Windows box

The operational checklist for the Windows testing round of the apps feature (the `app_*` tools and the Apps panel). `06-testing-the-apps.md` is the short form for both platforms; this file is the Windows-only, step-by-step version: what to run, what "good" looks like, what to capture, and where the logs live. Nothing here needs building — the archive is self-contained.

## Before you start

- **Install**: extract the Windows archive (`dslrh-windows-x64-<version>.7z`) to a short path without spaces if possible (e.g. `C:\DSLRH\`), and keep the loose `run-app-selftest.mjs` copy beside it. Run `dsh-gui.cmd` — a console window opens (it doubles as the live log) and the bundled LibreWolf comes up with the web UI.
- **Sign in**: configure any provider so a session can run (SLR Runtime or a keyed provider, as usual).
- **One-time compile heads-up**: the first `app_start` compiles the helper with the machine's own `csc.exe` (`.NET Framework 4`, present on every Windows 10/11) into `<home>\app-runner\helper\<hash>\`. Expect a pause of seconds, and Windows Defender may inspect the fresh `Helper.exe`. If Defender quarantines it, that is a finding — capture the Defender notification and the hash from `<home>\app-runner\helper\<hash>\Helper.exe`.
- **Where logs live**: the `dsh-gui` console (mirrors everything), `<home>\gui.log`, and `<home>\app-runner\helper\<hash>\` (the readable `Helper.cs` + `Helper.exe`).
- **The model needs image input** for anything graphical; pick a vision-capable model if you have one — otherwise the tools still work text-first where programs expose an accessibility tree.

## Session 1 — the helper's first compile and Notepad

Everything in one session against Notepad, the gentlest target:

1. In the session, ask the model: *"Start notepad with app_start, then look at it and tell me what you see."*
   - **Good**: Notepad appears **at the bottom of the window stack**, focus stays on whatever you were using, and the model reports elements (menu bar, edit area).
   - **Check the flag**: click directly on Notepad's window — it must **not** activate, not even then.
   - **Capture**: the helper directory now contains `Helper.cs` and `Helper.exe`; the compile happened once, and a second `app_start` (close Notepad first) starts without the pause.
2. Ask the model to *"type hello into notepad and press Enter"*.
   - **Good**: the text lands via posted characters; the model's `app_type` result quotes the new state.
3. Panel check: the **Apps** tab opens by itself in the right Sidebar the first time a target starts. Good: a chip for Notepad, a live view of its window (a few frames a second), an action log line per tool call.
4. **Selftest** — run each primitive against Notepad and get one verdict per primitive. The runner is the loose copy **beside the archive**; from the folder holding the extracted tree and that copy, with the tree's own Node (no install, nothing else runs):

   ```cmd
   DSLRH-Windows\node\node.exe run-app-selftest.mjs DSLRH-Windows
   ```

   Good: every verdict `ok` — `launch`, `read`, `keys`, `key`, `mouse`, `capture`, `policy`, `close` — and a Notepad the test opened is closed again by it; the second run takes about two seconds on the compile cache. A failed `keys` verdict means posted characters reached neither a Value-pattern edit nor the document's text (the verdict reads them back through whichever route this Notepad build exposes, so `capture` the note text either way). (The script ships in the checkout at `bundle-tools/run-app-selftest.mjs`; the beside-the-archive copy is what runs on the box.)

## Session 2 — background behavior and Take over

With a program running (Notepad again or something bigger like mspaint):

1. Work in your own windows for five minutes while the session idles with a target open. **Good**: the target never comes forward, never flashes, never takes focus — not once.
2. Ask the model to do something in the target. **Good**: its actions land without any window coming forward; your typing and clicks never land in the target by accident.
3. **Take over** (panel button): the window comes to the front and takes the keyboard. Use it, type in the program, then **Hand back**: flagged again, back to the bottom. **Good**: only these buttons ever moved it, and after Hand back clicking it still does not activate.
4. If the model opens one of the program's own menus or a modal dialog (File → Page Setup), the focus guard returns your foreground at once — a classic menu dropdown may close as a result (a Win32 limit); a modal dialog stays bottom-flagged with the model able to click its buttons. **Good**: your typing is never diverted into the program, and foreground never rests anywhere but your window.

## Session 3 — a real program with a tree (and the coordinate route)

Pick a classic Win32 program with a rich UI — **mspaint** is the verified one; notepad also works. Do not use `calc.exe`: Windows 10's Store Calculator is a UWP stub the launcher exits, with the real window owned by `ApplicationFrameHost`, so `app_start` cannot track it (a known limit).

1. `app_start` it; `app_look`. **Good**: the model sees the program's real controls (buttons named as the program names them) and can click them **through the elements** — watch the action log say which route each click used.
2. Ask for a coordinate click and a scroll. **Good**: reported best-effort; whatever the program does with posted mouse messages is its own answer. Note which interactions worked and which didn't — that is the posted-input boundary this round is mapping. One thing that can still happen: the program raises its **own dialog** onto your desktop (mspaint's coordinate click once surfaced the system "Open with" chooser). That is the program's window, not the driver's doing — note it, but it is not a focus-promise breach.

## Session 4 — a game

1. `app_start` a game (local executable is fine; Steam adds its own launcher noise).
2. **Good**: the panel's live view shows the game's frames — this is the graphics-card case, so note whether it renders hardware or falls back. The tree is usually empty (games publish no accessibility tree), making the panel the whole interface.
3. Ask the model to read the screen and act. **Good**: it works from screenshots by coordinates; note honestly what playable means here.
4. Watch for fullscreen: a game that takes exclusive fullscreen takes your screen (a stated limit); windowed/borderless keeps the promise.

## Session 4b — a launcher/wrapper

1. Create a small `.cmd` wrapper that runs `mspaint.exe` (for example `start "" mspaint.exe`) and `app_start { command: "<path-to-wrapper>.cmd" }`.
2. **Good**: the target is Paint's window, not the `cmd`/console window; the wrapper's console never appears, and `app_stop` closes the target and its process tree.
3. A wrapper that shows only a console window or no GUI window is refused with the real-executable alternative and `app_start { url }` for a web page; console host windows are never returned as the target.

## Session 5 — the browser tab

1. `app_start { url }` for any page (local or public).
2. **Good**: a background tab of the bundled LibreWolf. If the GUI launcher's browser has the debugging port (it does when the launcher started after the marker file existed — this round it will), the tab is in **your** LibreWolf window: click the tab to look, nothing switched on its own. **Show tab** in the panel brings it forward; that is the only raise.
3. Ask the model to read the page and click something on it. **Good**: the outline comes from the page's own DOM, clicks land through the page.
4. **Security check** (expect nothing visible; this is a "no finding is the finding"): while a page is open in that browser, no page can drive the debugging port — handshakes carrying an `Origin` header are refused. If you want to see it for yourself: from any page's devtools console, `new WebSocket('ws://127.0.0.1:<port>/session')` must fail where `<port>` is the launcher's chosen port (`<home>\app-runner\browser-port`).

## Session 6 — the focus guarantee, end to end

The round's headline check, after everything above is familiar:

1. Run two targets at once (Notepad + mspaint). Work in your own windows. Ask the model to alternate between them.
2. **Good**: nothing ever covers your window, takes your caret, or steals a click; the panel shows both chips; actions interleave in the log; each action's result reflects that target's fresh state.
3. Close both with the panel's **Stop** (not asking the model). **Good**: the programs exit; the chips disappear.

## What to send back

For each session: pass/fail per numbered check, the model+provider used, anything Defender said, and the exact wording of any failure (from the result text, the Apps panel log, or `gui.log`). Screenshots of the panel's live view are worth a thousand words for the game and capture cases.

## Known limits to keep in mind (not findings)

Posted keys and coordinate clicks do not reach every program (element actions do most of the work; posted text reaches the window's focused child); posted modifier chords (`ctrl+o`) do not trigger accelerator tables and posted `Escape` does not close a Win32 modal dialog — both loops read the thread's live key state, so work them through element clicks instead; a classic Win32 menu bar (`File`, `Format`) cannot hold its dropdown open while the focus guard returns the user's foreground — ribbon and toolbar controls (`InvokePattern`) need no activation and work cleanly in the background; a program that demands exclusive fullscreen takes the screen; programs can play sound; elevation shows the UAC prompt as usual; apps can raise their own dialogs onto the desktop — the promise covers the driver's operations, not windows the program raises; UWP/Store apps (`calc.exe`) cannot be tracked; console host windows are ignored as targets (a launcher's GUI child is followed instead); a pinned target without `WS_EX_APPWINDOW` (Notepad) is invisible to the taskbar and Alt-Tab until **Take over**, while frameworks that set `WS_EX_APPWINDOW` (WinForms) keep a taskbar button even when pinned; the panel's live view captures the main window only (`PrintWindow`), so an owned modal dialog (`Page Setup`, `Font`) is invisible in the view even though `app_look` reads and drives it. On the browser side, Firefox caps concurrent WebDriver BiDi sessions — a stray external session on the debugging port blocks page targets until the browser restarts. The full list lives in [05](05-fork-changes.md) and the package README.
