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
export const desktopProtocol = isolatedDesktop
	? `tedix-${desktopChannel}`
	: "tedix";

export function desktopUserAgent(base: string, version: string): string {
	return `${base} TedixDesktop/${version} TedixChannel/${desktopChannel}`;
}
