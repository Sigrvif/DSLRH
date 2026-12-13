# 06 — Testing the apps on your machines

The apps feature ran its automated gates on the development pod (Linux, AMD GPU, the bundled compositor runtime and the bundled browser). What the pod **cannot** decide is the hardware round: hidden compositors on NVIDIA's proprietary driver, real installed programs' accessibility trees, and Defender's posture toward the one-time helper compile. This file is the checklist for those runs. Every item states which side proved it already (pod) and what your machine adds.

## Windows

Run the shipped `DSLRH-Windows` tree. Each step names what "good" looks like.

1. **The helper's one-time compile.** Start a session, let the model run `app_start { command: "notepad.exe" }`. First time only, the app-runner compiles its helper with `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` into `<DSH_HOME>\app-runner\helper\<hash>\` — expect a few seconds' pause, and Defender may inspect the fresh `Helper.exe`. Good: Notepad's window appears **at the bottom of the stack**, focus stays where you had it, and `Helper.cs` sits readable beside the executable. *Pod: compile logic covered by the fake-compiler suite; the real `csc.exe` run is yours.*
2. **The helper self-test.** Run it with the tree's own Node via `bundle-tools/run-app-selftest.mjs` (see [07](07-testing-windows.md) for the exact command). Good: one verdict per primitive — `launch`, `read`, `keys`, `key`, `mouse`, `capture`, `policy`, `close` — with `keys` proving posted characters reached Notepad's edit.
3. **Background-window behavior.** With Notepad running from `app_start`, type into your own editor, click other windows, open the Start menu. Good: the model's window never comes forward, never takes focus, stays under everything you raise. Then click **directly on the model's window** — good is: it still does not activate (the flag survives clicking).
4. **Take over / Hand back.** Panel → Take over: the window comes to the front and takes the keyboard. Hand back: flagged again, back to the bottom, still visible. Good: only these buttons move it.
5. **A game.** `app_start` a game (Steam or a local executable). Good: the tree may be empty (games publish no accessibility tree) — the panel's live view is then the whole interface, and the model works from screenshots. Watch for: fullscreen games take the screen (a stated limit); posted keys reach some games and not others — the action log tells you which route each action used.
6. **The browser tab.** `app_start { url: "https://example.org" }`. Good: a background tab in the bundled LibreWolf (if the GUI launcher started it with the debugging port — the marker file under the harness home asks for that at its next start) or in the driver's own headless browser; the panel shows the page; **Show tab** brings it forward. A page open in that browser must not be able to drive it — that refusal is verified against the bundled browser; your machine confirms it in situ.

## Linux (outside the pod, on the Wayland PC)

7. **Hidden mode shows nothing.** `app_start` a native Wayland program (e.g. `gnome-calculator`). Good: nothing appears on your desktop, your compositor's window list shows nothing new, and your keyboard focus never moves. The panel's live view shows the program on its private desktop.
8. **The GPU is real.** With a hardware-rendering program running on the private desktop, check the renderer is hardware, not llvmpipe (`WAYLAND_DISPLAY=<the session's> swaymsg -t get_outputs` on the private socket, or the program's own renderer string). Also run an X11 program (`xcalc` or similar) — good: it lands on the private desktop through Xwayland from the machine.
9. **Real programs expose their trees.** `app_start` a real installed GTK or Qt program. Good: `app_look` returns its actual accessibility tree (buttons named as the program names them), and element clicks work through the elements' own actions.
10. **"In a window" mode** (if enabled in settings): the private desktop becomes a window on your desktop. Good: full-speed interaction inside that window, your compositor's window list shows it, and the model's input still does not touch your focus.
11. **Panel input.** Click, type, scroll in the panel's live view. Good: the private desktop's program receives it all at ~12 frames a second; the model's own typed input is unaffected.
12. **The background tab** as in Windows step 6, on Linux's bundled browser.

## What the pod already proved

The private desktop on the AMD GPU (hardware renderer confirmed; native Wayland and X11 programs; tree, click, type, key, capture, panel input); the assembled compositor runtime against the pod's newer system libraries; the bundled browser headless over BiDi (background tab, outline, keys, background screenshot, the foreign-Origin refusal); the Windows protocol end to end against a fake helper; the panel through the client test runtime. The hardware rounds above are the ones only your machines can answer.
