/**
 * Pi Hold-to-Talk
 *
 * Hold Space to dictate, release to transcribe — using the installed
 * @earendil-works/pi-voice extension for capture and transcription.
 *
 * Normal typing keeps working: a Space tap inserts a space immediately. Only
 * when Space is held past a short warmup does the inserted space get removed
 * and recording begin, Claude Code-style.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CustomEditor,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  isKeyRelease,
  isKeyRepeat,
  isKittyProtocolActive,
  matchesKey,
} from "@earendil-works/pi-tui";

const CONFIG_FILENAME = "hold-to-talk.json";
const STATUS_KEY = "hold-to-talk";
const EDITOR_FACTORY_MARK = Symbol.for("pi-hold-to-talk.editor-factory");
const EDITOR_WRAPPED_MARK = Symbol.for("pi-hold-to-talk.editor-wrapped");

/** How long Space must be held before it becomes push-to-talk instead of a tap. */
const WARMUP_MS = 300;
/** Pi Voice can take a moment to load its runtime and open the microphone. */
const MIN_START_SETTLE_MS = 900;
/** Avoid colliding with Pi Voice's exclusive transcription operation. */
const STOP_COOLDOWN_MS = 350;

type EditorFactory = NonNullable<
  ReturnType<ExtensionContext["ui"]["getEditorComponent"]>
>;
type Editor = ReturnType<EditorFactory>;

type Phase = "idle" | "warmup" | "starting" | "settling" | "cooldown";
type VoiceLookup =
  | { ok: true; command: string }
  | { ok: false; reason: string };

function configPath(): string {
  return join(getAgentDir(), CONFIG_FILENAME);
}

function loadEnabled(): boolean {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), "utf8")) as {
      enabled?: unknown;
    };
    return parsed?.enabled === true;
  } catch {
    return false;
  }
}

function saveEnabled(enabled: boolean): string | undefined {
  try {
    const path = configPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ enabled }, null, 2)}\n`);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Space keydown, repeat, or release — modifiers must be empty. */
function isSpace(data: string): boolean {
  return matchesKey(data, "space");
}

export default function piHoldToTalk(pi: ExtensionAPI): void {
  let enabled = loadEnabled();
  let context: ExtensionContext | undefined;
  let unsubscribeInput: (() => void) | undefined;
  let installTimer: ReturnType<typeof setTimeout> | undefined;
  let warmupTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingRemoveSpace: (() => void) | undefined;
  let pendingCommand: string | undefined;
  let phase: Phase = "idle";
  let holding = false;
  let keyDown = false;
  let pressStartedAt = 0;
  let warnedProtocol = false;

  function clearTimer(
    timer: ReturnType<typeof setTimeout> | undefined,
  ): undefined {
    if (timer) clearTimeout(timer);
    return undefined;
  }

  function resetState(): void {
    warmupTimer = clearTimer(warmupTimer);
    settleTimer = clearTimer(settleTimer);
    cooldownTimer = clearTimer(cooldownTimer);
    pendingRemoveSpace = undefined;
    pendingCommand = undefined;
    phase = "idle";
    holding = false;
    keyDown = false;
  }

  function updateStatus(ctx: ExtensionContext | undefined): void {
    if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) return;
    ctx.ui.setStatus(
      STATUS_KEY,
      enabled ? ctx.ui.theme.fg("accent", "hold-to-talk: hold Space") : undefined,
    );
  }

  function showListeningStatus(ctx: ExtensionContext | undefined): void {
    if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) return;
    ctx.ui.setStatus(
      STATUS_KEY,
      ctx.ui.theme.fg("accent", "hold-to-talk: listening..."),
    );
  }

  function findVoiceCommand(): VoiceLookup {
    const command = pi
      .getCommands()
      .find(
        (entry) =>
          entry.source === "extension" &&
          (entry.name === "voice" || entry.name.startsWith("voice:")),
      );
    if (!command) {
      return {
        ok: false,
        reason:
          "Pi Voice is not installed. Install npm:@earendil-works/pi-voice and run /voice-settings once.",
      };
    }

    const settingsPath = join(getAgentDir(), "pi-voice.json");
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        model?: { path?: unknown };
      };
      const modelPath = settings?.model?.path;
      if (typeof modelPath !== "string" || !existsSync(modelPath)) {
        return {
          ok: false,
          reason:
            "Pi Voice is not configured (model missing). Run /voice-settings once.",
        };
      }
    } catch {
      return {
        ok: false,
        reason: "Pi Voice is not configured. Run /voice-settings once.",
      };
    }

    return { ok: true, command: command.name };
  }

  function sendVoiceCommand(command: string): void {
    // Dispatch /voice through Pi's extension command path. The command runs
    // immediately and does not create a conversation turn.
    pi.sendUserMessage(`/${command}`, { expandPromptTemplates: true });
  }

  function warnProtocolOnce(ctx: ExtensionContext): void {
    if (warnedProtocol) return;
    warnedProtocol = true;
    ctx.ui.notify(
      [
        "Hold-to-talk needs Kitty keyboard protocol key-release events.",
        "Use a terminal that supports it (Ghostty, Kitty, WezTerm, foot, …) and restart Pi.",
      ].join(" "),
      "warning",
    );
  }

  function beginRecordingAfterWarmup(): void {
    warmupTimer = undefined;
    if (phase !== "warmup") return;
    const removeSpace = pendingRemoveSpace;
    const command = pendingCommand;
    pendingRemoveSpace = undefined;
    pendingCommand = undefined;

    // Remove the space that was inserted on keydown — this press is a hold.
    removeSpace?.();
    if (!command) {
      phase = "idle";
      return;
    }

    holding = true;
    pressStartedAt = Date.now();
    phase = "starting";
    showListeningStatus(context);
    sendVoiceCommand(command);
  }

  function finishHold(): void {
    holding = false;
    keyDown = false;
    const lookup = findVoiceCommand();
    const stop = () => {
      settleTimer = undefined;
      if (!lookup.ok) {
        phase = "idle";
        updateStatus(context);
        return;
      }
      sendVoiceCommand(lookup.command);
      phase = "cooldown";
      cooldownTimer = clearTimer(cooldownTimer);
      cooldownTimer = setTimeout(() => {
        cooldownTimer = undefined;
        if (phase === "cooldown") phase = "idle";
      }, STOP_COOLDOWN_MS);
      updateStatus(context);
    };

    const elapsed = Date.now() - pressStartedAt;
    const remaining = Math.max(0, MIN_START_SETTLE_MS - elapsed);
    if (remaining > 0) {
      phase = "settling";
      settleTimer = clearTimer(settleTimer);
      settleTimer = setTimeout(stop, remaining);
    } else {
      stop();
    }
  }

  /**
   * Registered once per session, before Pi Voice registers its own recording
   * key listener. It consumes Space repeats/releases during warmup/hold so
   * Pi Voice's default Space-to-stop binding cannot fire on key repeat, while
   * a quick tap simply leaves the inserted space in the editor.
   */
  function onTerminalInput(data: string) {
    if (!enabled) return undefined;
    if (!isSpace(data)) return undefined;

    if (isKeyRepeat(data)) {
      return keyDown ? { consume: true } : undefined;
    }

    if (isKeyRelease(data)) {
      if (phase === "warmup") {
        // Released during warmup: it was a normal Space tap. Keep the space.
        keyDown = false;
        warmupTimer = clearTimer(warmupTimer);
        pendingRemoveSpace = undefined;
        pendingCommand = undefined;
        phase = "idle";
        return { consume: true };
      }
      if (holding) {
        finishHold();
        return { consume: true };
      }
      return undefined;
    }

    // While Space is physically held, terminals without Kitty repeat events
    // deliver auto-repeat as repeated presses. Swallow them so they neither
    // reach the editor, nor Pi Voice's Space-to-stop listener.
    if (keyDown) return { consume: true };

    // Other presses are handled in the editor wrapper so overlays keep their
    // own Space key behavior.
    return undefined;
  }

  function wrapEditor(editor: Editor): void {
    const marked = editor as unknown as Record<PropertyKey, unknown>;
    if (marked[EDITOR_WRAPPED_MARK]) return;

    const original = editor.handleInput.bind(editor);
    editor.handleInput = (data: string) => {
      if (!enabled) {
        original(data);
        return;
      }

      const isPress =
        !isKeyRelease(data) && !isKeyRepeat(data) && isSpace(data);
      if (!isPress) {
        original(data);
        return;
      }

      // Respect modal editors (e.g. pi-vim): Space stays a vim command
      // outside insert mode, as in Claude Code.
      const getMode = (editor as unknown as { getMode?: () => string }).getMode;
      if (typeof getMode === "function" && getMode.call(editor) !== "insert") {
        original(data);
        return;
      }

      const ctx = context;
      if (!ctx) {
        original(" ");
        return;
      }

      // Keep slash-command typing usable (e.g. /hold-to-talk off).
      const getText = (editor as unknown as { getText?: () => string })
        .getText;
      const inSlashCommand =
        typeof getText === "function" &&
        getText.call(editor).trimStart().startsWith("/");

      // A press while Space is already held/warming up is an auto-repeat
      // (some terminals report repeats as plain presses): ignore it.
      if (keyDown || phase === "warmup" || phase === "starting" || phase === "settling") {
        return;
      }

      // Insert the space immediately so ordinary typing never lags.
      original(" ");

      if (inSlashCommand) return;
      if (phase !== "idle") return;

      if (!isKittyProtocolActive()) {
        warnProtocolOnce(ctx);
        return;
      }

      const lookup = findVoiceCommand();
      if (!lookup.ok) return; // leave it as a normal typed space

      keyDown = true;
      pendingRemoveSpace = () => original("\x7f");
      pendingCommand = lookup.command;
      phase = "warmup";
      warmupTimer = clearTimer(warmupTimer);
      warmupTimer = setTimeout(beginRecordingAfterWarmup, WARMUP_MS);
    };

    marked[EDITOR_WRAPPED_MARK] = true;
  }

  function installEditorWrapper(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    const previous = ctx.ui.getEditorComponent() as
      | (EditorFactory & Record<PropertyKey, unknown>)
      | undefined;
    if (previous?.[EDITOR_FACTORY_MARK]) return;

    const factory: EditorFactory = (tui, theme, keybindings) => {
      const editor = previous
        ? previous(tui, theme, keybindings)
        : new CustomEditor(tui, theme, keybindings);
      wrapEditor(editor);
      return editor;
    };
    (factory as unknown as Record<PropertyKey, unknown>)[EDITOR_FACTORY_MARK] =
      true;
    ctx.ui.setEditorComponent(factory);
  }

  function setEnabled(
    next: boolean,
    ctx: ExtensionContext,
    persist: boolean,
  ): void {
    enabled = next;
    if (!next) resetState();
    updateStatus(ctx);

    if (persist) {
      const error = saveEnabled(next);
      if (error) ctx.ui.notify(`Could not save hold-to-talk config: ${error}`, "warning");
    }

    if (!next) {
      ctx.ui.notify(
        "Hold-to-talk off — Space types normally again.",
        "info",
      );
      return;
    }

    installEditorWrapper(ctx);
    if (!isKittyProtocolActive()) {
      ctx.ui.notify(
        [
          "Terminal has not enabled Kitty keyboard protocol, so key releases",
          "will not arrive. Hold-to-talk needs Ghostty, Kitty, WezTerm, foot,",
          "or another terminal with the Kitty keyboard protocol.",
        ].join(" "),
        "warning",
      );
    }
    const lookup = findVoiceCommand();
    if (!lookup.ok) {
      ctx.ui.notify(lookup.reason, "warning");
    }
    ctx.ui.notify(
      "Hold-to-talk on — tap Space normally; hold Space past the warmup to dictate and release to transcribe.",
      "info",
    );
  }

  pi.registerCommand("hold-to-talk", {
    description: "Toggle hold-Space push-to-talk dictation (requires Pi Voice)",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        ctx.ui.notify("hold-to-talk requires Pi's interactive TUI.", "warning");
        return;
      }

      const arg = args.trim().toLowerCase();
      if (arg === "status") {
        const lookup = findVoiceCommand();
        ctx.ui.notify(
          [
            `hold-to-talk: ${enabled ? "on" : "off"}`,
            `kitty keyboard protocol: ${isKittyProtocolActive() ? "active" : "inactive"}`,
            `pi voice: ${lookup.ok ? `/${lookup.command} ready` : lookup.reason}`,
          ].join("\n"),
          "info",
        );
        return;
      }

      if (arg === "" || arg === "toggle") {
        setEnabled(!enabled, ctx, true);
        return;
      }
      if (arg === "on" || arg === "enable") {
        setEnabled(true, ctx, true);
        return;
      }
      if (arg === "off" || arg === "disable") {
        setEnabled(false, ctx, true);
        return;
      }

      ctx.ui.notify(
        "Usage: /hold-to-talk [on|off|toggle|status]",
        "warning",
      );
    },
  });

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    if (ctx.mode !== "tui" || !ctx.hasUI) return;

    resetState();
    warnedProtocol = false;
    unsubscribeInput?.();
    unsubscribeInput = ctx.ui.onTerminalInput(onTerminalInput);
    updateStatus(ctx);

    // Install after the session_start batch so editors from other extensions
    // (for example pi-vim) are in place first; we wrap their factory instead
    // of replacing it.
    installTimer = clearTimer(installTimer);
    installTimer = setTimeout(() => {
      installTimer = undefined;
      installEditorWrapper(ctx);
    }, 0);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    installTimer = clearTimer(installTimer);
    unsubscribeInput?.();
    unsubscribeInput = undefined;
    resetState();
    if (ctx.mode === "tui" && ctx.hasUI) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
    context = undefined;
  });
}
