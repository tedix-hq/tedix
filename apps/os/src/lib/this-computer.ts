/** How the person can set up Tedix on the computer they are using now. */

/** The link the Tedix desktop app answers by opening "Set up this Mac". */
export const DESKTOP_SETUP_LINK = "tedix://setup";

/** The app is not yet signed by Apple, so macOS asks once. */
export const MAC_FIRST_OPEN_NOTE =
	"The first time you open it, macOS asks you to confirm: go to System Settings → Privacy & Security and choose Open Anyway.";

const DESKTOP_LATEST_URL = "https://downloads.tedix.dev/desktop/latest.json";

/**
 * What the desktop app's pages call the person's computer: "Mac", or
 * "computer" on Linux and inside the desktop app on another system.
 */
export const computer =
	typeof navigator !== "undefined" &&
	(navigator.userAgent.includes("Linux") ||
		navigator.userAgent.includes("TedixDesktop/")) &&
	!navigator.userAgent.includes("Macintosh")
		? "computer"
		: "Mac";

export const Computer = computer === "Mac" ? "Mac" : "Computer";
/** Several of them: "Linked Macs", or "Linked computers" on Linux. */
export const computers = computer === "Mac" ? "Macs" : "computers";

/** What the desktop app's "Set up this Mac" window does, in three lines. */
export const MAC_SETUP_LINES = [
	`Sign in to Tedix on this ${computer}.`,
	"Choose which apps to connect, like Claude Code or Codex.",
	"Decide which apps can start assigned work automatically.",
];

export type ThisComputer = "desktop-app" | "mac" | "other";

export function thisComputer(): ThisComputer {
	if (navigator.userAgent.includes("TedixDesktop/")) return "desktop-app";
	// iPads report a Mac platform; they have touch points and cannot run the app.
	return /Mac/.test(navigator.platform) && navigator.maxTouchPoints < 2
		? "mac"
		: "other";
}

/** A phone or tablet has no coding tools to set up. */
export function isPhoneOrTablet(): boolean {
	return (
		/iPhone|iPad|Android/.test(navigator.userAgent) ||
		(/Mac/.test(navigator.platform) && navigator.maxTouchPoints >= 2)
	);
}

export interface MacDownload {
	version: string;
	appleSilicon: string;
	intel: string;
	/** The one download for this Mac, when the browser says which chip it has. */
	forThisMac: string | null;
}

/** Only Chromium browsers say which chip a Mac has; Safari and Firefox do not. */
async function macChip(): Promise<"arm" | "x86" | null> {
	const data = (
		navigator as Navigator & {
			userAgentData?: {
				getHighEntropyValues(
					hints: string[],
				): Promise<{ architecture?: string }>;
			};
		}
	).userAgentData;
	const architecture = (
		await data?.getHighEntropyValues(["architecture"]).catch(() => null)
	)?.architecture;
	return architecture === "arm" || architecture === "x86" ? architecture : null;
}

const DOWNLOAD_UNAVAILABLE = "The download is not available right now.";

/** The published release record, or null when it is missing, slow or not an object. */
async function latestRelease(): Promise<Record<string, unknown> | null> {
	try {
		// The timeout also covers reading the body, so a stalled CDN cannot hang.
		const response = await fetch(DESKTOP_LATEST_URL, {
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) return null;
		const body: unknown = await response.json();
		return body && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export async function latestMacDownload(): Promise<MacDownload> {
	const release = await latestRelease();
	if (!release) throw new Error(DOWNLOAD_UNAVAILABLE);
	const { version, installerFormat } = release;
	if (typeof version !== "string" || !/^\d+\.\d+\.\d+[\w.-]*$/.test(version))
		throw new Error(DOWNLOAD_UNAVAILABLE);
	const file = (chip: string) =>
		`https://downloads.tedix.dev/desktop/releases/${version}/Tedix-${version}-darwin-${chip}.${installerFormat === "dmg" ? "dmg" : "zip"}`;
	const chip = await macChip();
	const appleSilicon = file("arm64");
	const intel = file("x64");
	return {
		version,
		appleSilicon,
		intel,
		forThisMac: chip === "arm" ? appleSilicon : chip === "x86" ? intel : null,
	};
}
