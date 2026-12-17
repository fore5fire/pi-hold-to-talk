# pi-hold-to-talk

Hold <kbd>Space</kbd> to dictate, release to transcribe — Claude Code-style push-to-talk for [Pi](https://pi.dev), backed by the local [Pi Voice](https://github.com/earendil-works/pi-voice) extension.

Pi Voice already does local speech-to-text, but its shortcut is toggle-style (`Ctrl+Alt+Z` by default). This extension wraps it with a hold-to-talk Spacebar mode.

## Requirements

- Pi with an interactive TUI
- [`@earendil-works/pi-voice`](https://www.npmjs.com/package/@earendil-works/pi-voice) installed and configured once via `/voice-settings`
- A terminal that supports the Kitty keyboard protocol key-release events (Ghostty, Kitty, WezTerm, foot, …). Without key-release events a "hold" key cannot be detected.

## Install

```bash
pi install git:github.com/fore5fire/pi-hold-to-talk
```

Then restart Pi (or run `/reload`).

## Usage

```text
/hold-to-talk          # toggle on/off
/hold-to-talk on       # enable
/hold-to-talk off      # disable
/hold-to-talk status   # show protocol, Pi Voice, and mode status
```

When enabled:

- **Tap `Space`** normally — typing works exactly as before, with no delay.
- **Hold `Space`** for a short warmup, then speak.
- **Release `Space`** to stop recording; Pi Voice transcribes locally and pastes the text into the prompt.
- Press <kbd>Enter</kbd> to send it.

Slash commands keep normal Space typing, so `/hold-to-talk off` works while the mode is on.

The mode is saved in `~/.pi/agent/hold-to-talk.json` and restored on the next session. A footer status shows `hold-to-talk: hold Space` while enabled, and `hold-to-talk: listening...` while recording.

### While hold-to-talk is on

- The Space is inserted on keydown as usual. If you release within the warmup, it stays a space. If you keep holding, the inserted space is removed and dictation starts.
- <kbd>Esc</kbd> while recording discards the recording (handled by Pi Voice).
- The mode only triggers while the prompt editor is focused and in insert mode; overlays and modal editors such as `pi-vim` normal mode keep their own Space behavior.
- Pi Voice's normal toggle shortcut (`Ctrl+Alt+Z` by default) still works alongside hold-to-talk.

## How it works

- Registers `/hold-to-talk` and persists the toggle.
- Wraps the active prompt editor factory (including `pi-vim`'s editor when installed) to catch a bare `Space` press in insert mode.
- Inserts the space immediately on keydown, then starts a 300 ms warmup timer. Releasing during warmup leaves the space in place (normal typing); holding past it removes that space with a backspace and starts recording.
- Uses a raw terminal input listener for Kitty key-release and key-repeat events. Space repeats and releases are consumed while holding so Pi Voice's built-in Space-to-stop binding does not fire on key repeat.
- Starts and stops recording by dispatching Pi Voice's `/voice` extension command.
- Waits briefly before stopping if the key was released very quickly, so Pi Voice's cold-start runtime/microphone setup finishes before the stop command arrives.

## Troubleshooting

Run `/hold-to-talk status`:

- **kitty keyboard protocol: inactive** — your terminal did not negotiate the Kitty protocol. Hold-to-talk will pass Space through as normal typing and warn once. Try Ghostty, Kitty, WezTerm, or foot.
- **Pi Voice is not configured** — run `/voice-settings` once in Pi's interactive TUI and download/select a model.

## License

MIT
