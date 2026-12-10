/** The system-wide shortcut that opens New Chat. Pure, so it can be tested without Electron. */
export const DEFAULT_HOTKEY = "Alt+Space";

export type HotkeyPrefs = { enabled: boolean; accelerator: string };

const MODIFIERS = new Set([
	"command",
	"cmd",
	"control",
	"ctrl",
	"commandorcontrol",
	"cmdorctrl",
	"alt",
	"option",
	"altgr",
	"shift",
	"super",
	"meta",
]);

/** True for an Electron accelerator like `Alt+Space`: at least one modifier, then one key. */
export function isValidAccelerator(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const parts = value.split("+").map((part) => part.trim());
	if (parts.length < 2 || parts.some((part) => part === "")) return false;
	const key = parts[parts.length - 1] as string;
	const mods = parts.slice(0, -1);
	return (
		mods.every((part) => MODIFIERS.has(part.toLowerCase())) &&
		!MODIFIERS.has(key.toLowerCase())
	);
}

/** Reads the saved preference; anything missing or invalid becomes the default, on. */
export function readHotkeyPrefs(raw: string | undefined): HotkeyPrefs {
	let saved: { enabled?: unknown; accelerator?: unknown } = {};
	try {
		const parsed: unknown = raw ? JSON.parse(raw) : {};
		if (parsed && typeof parsed === "object") saved = parsed;
	} catch {}
	return {
		enabled: saved.enabled !== false,
		accelerator: isValidAccelerator(saved.accelerator)
			? saved.accelerator
			: DEFAULT_HOTKEY,
	};
}

/**
 * Registers the shortcut. Returns the accelerator now in use, or undefined when
 * it is off, or the key is taken (or refused), so the caller stays quiet.
 */
export function registerHotkey(
	prefs: HotkeyPrefs,
	register: (accelerator: string, handler: () => void) => boolean,
	handler: () => void,
): string | undefined {
	if (!prefs.enabled) return undefined;
	try {
		return register(prefs.accelerator, handler) ? prefs.accelerator : undefined;
	} catch {
		return undefined;
	}
}
