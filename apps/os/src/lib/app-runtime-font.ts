import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import {
	googleFontsStylesheetUrl,
	loadableSlideFontFamily,
} from "./slide-fonts";

const fonts = new Map<string, Promise<string>>();

/** A family's faces with their files inside, for frames without a network. */
async function embeddedFontFaces(family: string): Promise<string> {
	let response = await fetch(googleFontsStylesheetUrl(family));
	if (!response.ok)
		response = await fetch(googleFontsStylesheetUrl(family, false));
	if (!response.ok) throw new Error("Font not found");
	// Each alphabet is a file of its own; these two cover European languages.
	const faces = [
		...(await response.text()).matchAll(
			/\/\* latin(?:-ext)? \*\/\s*(@font-face\s*\{[^}]*\})/g,
		),
	].map(([, face]) => face!);
	const files = new Map<string, Promise<string>>();
	const embed = async (face: string) => {
		const url = /url\((https:\/\/fonts\.gstatic\.com\/[^)\s]+)\)/.exec(
			face,
		)?.[1];
		if (!url) return "";
		// One file often holds every weight.
		let file = files.get(url);
		if (!file) {
			file = fetch(url)
				.then((result) => {
					if (!result.ok) throw new Error("Font file not found");
					return result.arrayBuffer();
				})
				.then((bytes) => {
					let text = "";
					for (const byte of new Uint8Array(bytes))
						text += String.fromCharCode(byte);
					return `data:font/woff2;base64,${btoa(text)}`;
				});
			files.set(url, file);
		}
		return face.replace(url, await file);
	};
	return (await Promise.all(faces.map(embed))).join("\n");
}

/** Fonts a document or presentation names, handed into its closed frame. */
export async function readAppRuntimeFont(
	{ context }: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		typeof args.font !== "string"
	)
		return { ok: false, error: "bad_arguments" };
	if (
		!appRuntimePermission({
			...context,
			operation: "outputs.read",
			slot: args.slot,
		}).allowed
	)
		return { ok: false, error: "not_permitted" };
	const family = loadableSlideFontFamily(args.font);
	if (!family) return { ok: true, value: "" };
	const key = family.toLowerCase();
	let faces = fonts.get(key);
	if (!faces) {
		faces = embeddedFontFaces(family);
		fonts.set(key, faces);
		faces.catch(() => fonts.delete(key));
	}
	try {
		return { ok: true, value: await faces };
	} catch {
		return { ok: false, error: "host_unavailable" };
	}
}
