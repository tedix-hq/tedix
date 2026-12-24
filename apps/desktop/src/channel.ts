declare const DESKTOP_CHANNEL: "stable" | "nightly" | "local" | undefined;

export const desktopChannel =
	typeof DESKTOP_CHANNEL === "undefined" ? "stable" : DESKTOP_CHANNEL;
export const isolatedDesktop = desktopChannel !== "stable";
export const desktopName =
	desktopChannel === "nightly"
		? "Tedix Nightly"
		: desktopChannel === "local"
			? "Tedix Local Build"
			: "Tedix";
export const desktopProtocol = isolatedDesktop
	? `tedix-${desktopChannel}`
	: "tedix";

export function desktopUserAgent(base: string, version: string): string {
	return `${base} TedixDesktop/${version} TedixChannel/${desktopChannel}`;
}
