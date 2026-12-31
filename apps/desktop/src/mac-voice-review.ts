import { execFile } from "node:child_process";
import { type BrowserWindow, globalShortcut, screen } from "electron";
import { controlMacKeys } from "./channel";
import { type MacVoiceAction, parseMacVoiceAction } from "./mac-voice-actions";

const approvalShortcut = controlMacKeys.approve;
const interrupted = "Action interrupted.";
type Target = { pid: number; window: number; name: string };

export function createMacVoiceReview(
	window: BrowserWindow,
	helper: string,
	displayId: () => string | undefined,
	active: () => boolean,
) {
	let revision = 0;
	let muted = false;
	let sampled = false;
	let sample:
		| { target: Target | null; display: string; expires: number }
		| undefined;
	let pending: { approve: () => void; cancel: () => void } | undefined;

	function run(args: string[], signal?: AbortSignal, input?: object) {
		return new Promise<string>((resolve) => {
			const child = execFile(
				helper,
				args,
				{ signal, timeout: 2500, env: {} },
				(error, stdout) => {
					resolve(
						stdout.trim() ||
							(error ? "The Mac input helper could not run." : ""),
					);
				},
			);
			child.stdin?.on("error", () => {});
			child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
		});
	}

	function invalidate(nextMuted = muted) {
		muted = nextMuted;
		sampled = false;
		sample = undefined;
		pending?.cancel();
		return ++revision;
	}

	const registered = globalShortcut.register(approvalShortcut, () =>
		pending?.approve(),
	);
	window.once("closed", () => {
		invalidate();
		if (registered) globalShortcut.unregister(approvalShortcut);
	});

	function targetsToolbar(action: MacVoiceAction, display: string) {
		if (!("x" in action)) return false;
		const bounds = screen
			.getAllDisplays()
			.find(({ id }) => String(id) === display)?.bounds;
		if (!bounds) return true;
		const x = bounds.x + (action.x * bounds.width) / 1000;
		const y = bounds.y + (action.y * bounds.height) / 1000;
		const toolbar = window.getBounds();
		return (
			x >= toolbar.x &&
			x < toolbar.x + toolbar.width &&
			y >= toolbar.y &&
			y < toolbar.y + toolbar.height
		);
	}

	async function target(token: unknown) {
		const display = displayId();
		if (!display || !active() || muted || sampled || token !== revision) return;
		sampled = true;
		const result = await run(["target", display]);
		if (!active() || muted || token !== revision) return;
		let foreground: Target | null;
		try {
			foreground = JSON.parse(result) as Target | null;
		} catch {
			foreground = null;
		}
		if (foreground?.pid === process.pid) foreground = null;
		sample = { target: foreground, display, expires: Date.now() + 30_000 };
		return { appName: foreground?.name };
	}

	function review(value: unknown) {
		const request = value as {
			name?: unknown;
			arguments?: unknown;
			revision?: unknown;
		} | null;
		const action = parseMacVoiceAction(request?.name, request?.arguments);
		if (
			!active() ||
			muted ||
			request?.revision !== revision ||
			!sample ||
			pending
		)
			return interrupted;
		const { target, display, expires } = sample;
		sample = undefined;
		if (!registered)
			return `The ${controlMacKeys.words}–Return approval shortcut is unavailable.`;
		if (!action || Date.now() >= expires)
			return "That action is invalid or its display image expired.";
		if ((action.name === "type_text" || action.name === "press_key") && !target)
			return "Focus an app window on the shared display and ask again.";
		if (targetsToolbar(action, display))
			return "That point is on the voice toolbar.";
		return new Promise<string>((resolve) => {
			const controller = new AbortController();
			let approved = false;
			const cancel = () => {
				controller.abort();
				finish(interrupted);
			};
			const finish = (message: string) => {
				clearTimeout(timer);
				if (pending?.cancel === cancel) pending = undefined;
				resolve(message);
			};
			const timer = setTimeout(
				() => finish("Action approval expired. Ask again."),
				Math.min(expires - Date.now(), 15_000),
			);
			pending = {
				cancel,
				approve: () => {
					if (approved) return;
					if (
						!active() ||
						muted ||
						Date.now() >= expires ||
						targetsToolbar(action, display)
					)
						return cancel();
					approved = true;
					clearTimeout(timer);
					void run(["apply", display], controller.signal, {
						...action,
						pid: target?.pid,
						window: target?.window,
					}).then(finish);
				},
			};
		});
	}

	return { invalidate, review, target, permission: () => run(["permission"]) };
}
