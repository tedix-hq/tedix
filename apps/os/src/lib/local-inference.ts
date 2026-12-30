import { thisComputer } from "@/lib/this-computer";
declare const __LOCAL_DEMO_ENABLED__: boolean;

export function isLocalSession(): boolean {
	return (
		typeof __LOCAL_DEMO_ENABLED__ !== "undefined" && __LOCAL_DEMO_ENABLED__
	);
}

export function isLocalCloudOnlyPath(path: string): boolean {
	return (
		isLocalSession() &&
		/^\/(?:usage|compute|admin\/(?:billing|payments))(?:\/|$)/.test(path)
	);
}

/** "Try on this Mac": the local workspace inside the desktop app. */
export function isDesktopTry(): boolean {
	return isLocalSession() && thisComputer() === "desktop-app";
}

export const LOCAL_AI_UNAVAILABLE =
	"AI replies are off. To turn them on, restart with a model: see “Turn on model calls” in the Getting started guide.";

export function desktopDemoChatOff(): string | undefined {
	if (
		typeof navigator !== "undefined" &&
		navigator.userAgent.includes("TedixDesktop/")
	)
		// One short line: the message box in a narrow chat shows no second one.
		return "AI is off. Turn it on in Options.";
}

/**
 * How local Tedix answers with AI: "" (off), "local", "direct" or "gateway".
 * `scripts/local-stack.ts` writes it into the built page at every start, so one
 * build serves every choice. It does not prove provider connectivity.
 */
export function localAiMode(): string {
	return typeof document === "undefined"
		? ""
		: (document.documentElement.dataset.localAi ?? "");
}

export function isLocalAiUnavailable(): boolean {
	return isLocalSession() && !localAiMode();
}

/** What an empty chat says instead of inviting a question nobody can answer. */
export function localChatOffHint(): string | undefined {
	if (!isLocalAiUnavailable()) return;
	return desktopDemoChatOff()
		? "Chat is off on this Mac. To chat, sign in to Tedix Cloud or turn on AI in Options."
		: LOCAL_AI_UNAVAILABLE;
}

export function isLocalWorkersAi(): boolean {
	return isLocalSession() && localWorkersAiRouteLabel() !== null;
}

export function localWorkersAiRouteLabel(): string | null {
	const mode = localAiMode();
	if (mode === "gateway") return "Workers AI via AI Gateway";
	if (mode === "direct") return "Direct Workers AI";
	return null;
}
