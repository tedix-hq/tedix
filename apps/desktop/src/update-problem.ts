/** Why an update did not finish, and what the person reads about it. */
import { lstatSync, readdirSync, statfsSync } from "node:fs";
import { join } from "node:path";

export interface UpdateProblem {
	kind: "space" | "connection" | "damaged" | "other";
	/** For `space`: how many bytes to free, when that is known. */
	missing?: number;
}

/** Notes the kind of problem on the error, which stays the same object. */
export function withProblem(error: unknown, problem: UpdateProblem): unknown {
	return error instanceof Object
		? Object.assign(error, { updateProblem: problem })
		: error;
}

export function problemOf(error: unknown): UpdateProblem | undefined {
	if (!(error instanceof Object)) return;
	const { updateProblem, cause } = error as {
		updateProblem?: UpdateProblem;
		cause?: unknown;
	};
	return updateProblem ?? problemOf(cause);
}

/** Node names a full disk by code; ditto only says so in its output. */
export function isDiskFull(error: unknown): boolean {
	const { code, message } = (error ?? {}) as {
		code?: unknown;
		message?: unknown;
	};
	return (
		code === "ENOSPC" ||
		code === "EDQUOT" ||
		/No space left on device|Disc quota exceeded/i.test(String(message))
	);
}

/** Bytes this person can still write there; nothing when macOS does not say. */
export function freeBytes(path: string): number | undefined {
	try {
		const { bavail, bsize } = statfsSync(path);
		return bavail * bsize;
	} catch {
		return;
	}
}

/** Room the unpacked app may need beyond the size of the installed one. */
const SPARE_BYTES = 50_000_000;

/** What the next app takes unpacked: about what the installed one takes. */
export function unpackedBytes(installed: string): number {
	const size = (path: string): number => {
		const stat = lstatSync(path);
		if (!stat.isDirectory()) return stat.size;
		return readdirSync(path).reduce(
			(sum, name) => sum + size(join(path, name)),
			0,
		);
	};
	// Electron otherwise reads app.asar as a folder.
	const { noAsar } = process;
	process.noAsar = true;
	try {
		return size(installed) + SPARE_BYTES;
	} catch {
		return SPARE_BYTES;
	} finally {
		process.noAsar = noAsar;
	}
}

function amount(bytes: number, locale: string): string {
	const megabytes = Math.ceil(bytes / 1_000_000);
	return megabytes < 1000
		? `${megabytes} MB`
		: `${(Math.ceil(megabytes / 100) / 10).toLocaleString(locale)} GB`;
}

/**
 * The short line of the update entry and the sentence behind it, German for a
 * German app and English otherwise. Nothing for a problem without its own text.
 */
export function problemText(
	{ kind, missing }: UpdateProblem,
	locale: string,
): { text: string; label: string } | undefined {
	const german = locale.split("-")[0] === "de";
	if (kind === "space") {
		const more = missing ? amount(missing, german ? "de" : "en") : undefined;
		if (german)
			return {
				text: more
					? `Speicher voll · ${more} fehlen`
					: "Speicher voll · Nochmal",
				label: `Nicht genug Speicherplatz für das Update. Gib ${more ?? "Speicherplatz"} frei und versuche es erneut.`,
			};
		return {
			text: more ? `Disk full · Free ${more}` : "Disk full · Try again",
			label: `Not enough disk space to update. Free ${more ?? "some space"}, then try again.`,
		};
	}
	if (kind === "connection")
		return german
			? {
					text: "Keine Verbindung · Nochmal",
					label:
						"Keine Verbindung zum Update-Server. Prüfe das Internet und versuche es erneut.",
				}
			: {
					text: "No connection · Try again",
					label:
						"No connection to the update server. Check the internet, then try again.",
				};
	if (kind === "damaged")
		return german
			? {
					text: "Datei beschädigt · Nochmal",
					label:
						"Die heruntergeladene Datei ist beschädigt. Versuche es erneut.",
				}
			: {
					text: "Damaged file · Try again",
					label: "The downloaded file is damaged. Try again.",
				};
}
