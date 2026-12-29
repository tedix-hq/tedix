import { computer, thisComputer } from "@/lib/this-computer";
declare const __LOCAL_DEMO_ENABLED__: boolean;

export function isLocalSession(): boolean {
	return (
		typeof __LOCAL_DEMO_ENABLED__ !== "undefined" && __LOCAL_DEMO_ENABLED__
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
		return `AI replies are off on this ${computer}. Choose Options above to set up chat.`;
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

export function isLocalWorkersAi(): boolean {
	return isLocalSession() && localWorkersAiRouteLabel() !== null;
}

export function localWorkersAiRouteLabel(): string | null {
	const mode = localAiMode();
	if (mode === "gateway") return "Workers AI via AI Gateway";
	if (mode === "direct") return "Direct Workers AI";
	return null;
}
