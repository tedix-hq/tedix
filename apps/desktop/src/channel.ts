declare const DESKTOP_CHANNEL: "stable" | "nightly" | "local" | undefined;
declare const DESKTOP_BUILT_AT: string | undefined;

export const desktopChannel =
	typeof DESKTOP_CHANNEL === "undefined" ? "stable" : DESKTOP_CHANNEL;
/** When this copy was built, as an ISO time; unknown when run from source. */
export const desktopBuiltAt =
	typeof DESKTOP_BUILT_AT === "undefined" ? undefined : DESKTOP_BUILT_AT;
export const isolatedDesktop = desktopChannel !== "stable";
export const desktopName =
	desktopChannel === "nightly"
		? "Tedix Nightly"
		: desktopChannel === "local"
			? "Tedix Local Build"
			: "Tedix";

export const newChatKeys = {
	stable: "Alt+Space",
	nightly: "Control+Shift+Space",
	local: "Command+Shift+Space",
} as const;

/**
 * Each copy has its own Control Mac keys. With the same keys in two open
 * copies, one press would open, stop or approve in both.
 */
const keys = {
	stable: { modifiers: "Alt+Shift", symbols: "⌥⇧", words: "Option–Shift" },
	nightly: {
		modifiers: "Control+Alt+Shift",
		symbols: "⌃⌥⇧",
		words: "Control–Option–Shift",
	},
	local: {
		modifiers: "Alt+Shift+Command",
		symbols: "⌥⇧⌘",
		words: "Option–Shift–Command",
	},
}[desktopChannel];
export const controlMacKeys = {
	/** Opens Control Mac, and stops a running session. */
	open: `${keys.modifiers}+Space`,
	approve: `${keys.modifiers}+Return`,
	/** As on the keys: ⌥⇧. */
	symbols: keys.symbols,
	/** As spoken and in running text: Option–Shift. */
	words: keys.words,
};
/**
 * Whether Control Mac asks before it acts ("ask": one approval per task and a
 * card for each risky step) or acts at once and only writes to the log what it
 * would have asked ("log"). Only Nightly logs. Any other name asks.
 */
export const controlMacApprovalFor = (channel: string | undefined) =>
	channel === "nightly" ? ("log" as const) : ("ask" as const);
export const controlMacApproval = controlMacApprovalFor(desktopChannel);
export const desktopProtocol = isolatedDesktop
	? `tedix-${desktopChannel}`
	: "tedix";

export function desktopUserAgent(base: string, version: string): string {
	return `${base} TedixDesktop/${version} TedixChannel/${desktopChannel}`;
}
