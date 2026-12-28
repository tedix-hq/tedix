import { open } from "node:fs/promises";

/** Apps, installers and scripts, by what follows the last dot of the name. */
const REFUSED = new Set(
	`action apk aab app appimage appinstaller applescript appx appxbundle bash
	bat bin cjs cmd com command cpl crx csh deb desktop dll dmg dylib elf exe
	fileloc fish flatpak gadget hta img inetloc inf ipa iso jar jnlp js jse kext
	ksh lnk mjs mobileconfig mpkg msc msi msix msixbundle msp mst osax pif pkg
	php pl prefpane ps1 psd1 psm1 py pyc pyw qlgenerator rb reg rpm run saver
	scpt scptd scr service sh snap so sys terminal toast tool url vb vbe vbs
	vsix webloc wflow workflow ws wsf wsh xapk xip xpi zsh`.split(/\s+/),
);
const REFUSED_TYPES =
	/^(?:application|text)\/(?:x-)?(?:apple-diskimage|bat|csh|deb|debian-package|dosexec|elf|executable|java-archive|java-jnlp-file|javascript|mach-binary|ms-?dos-program|msdownload|msi|ms-installer|perl|php|httpd-php|python|redhat-package-manager|rpm|ruby|sh|sharedlib|shellscript|vbscript|xar|xpinstall|chrome-extension|vnd\.android\.package-archive|vnd\.apple\.installer\+xml|vnd\.debian\.binary-package|vnd\.microsoft\.portable-executable)$/;

/** A name that can only name a file, and looks like what it is. */
export function safeFileName(name: string) {
	const clean = name
		.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}/\\:]+/gu, "")
		.replace(/^[\s.]+|[\s.]+$/g, "");
	const letters = [...clean];
	if (letters.length <= 200) return clean || "download";
	const ending = /\.[^.]{1,16}$/u.exec(clean)?.[0] ?? "";
	return letters.slice(0, 200 - ending.length).join("") + ending;
}

/** Whether the site names the file as an app, an installer or a script. */
export function isRefusedType(name: string, mimeType: string) {
	const ending = /\.([^.]+)$/.exec(safeFileName(name))?.[1] ?? "";
	return (
		REFUSED.has(ending.trim().toLowerCase()) ||
		REFUSED_TYPES.test(mimeType.split(";")[0]!.trim().toLowerCase())
	);
}

/** Whether the file is a program or script whatever the site calls it. */
export async function holdsProgram(path: string) {
	const file = await open(path, "r");
	try {
		const { size } = await file.stat();
		const start = Buffer.alloc(Math.min(size, 4096));
		await file.read(start, 0, start.length, 0);
		const end = Buffer.alloc(Math.min(size, 512));
		await file.read(end, 0, end.length, size - end.length);
		const text = (from: number, length: number) =>
			start.toString("latin1", from, from + length);
		const windows = () => {
			if (text(0, 2) !== "MZ" || start.length < 64) return false;
			return text(start.readUInt32LE(60), 2) === "PE" || start[2] === 0x90;
		};
		return (
			// macOS and Java programs, then Linux ones.
			/^(?:feedface|feedfacf|cefaedfe|cffaedfe|cafebabe|cafebabf|7f454c46)/.test(
				start.toString("hex", 0, 4),
			) ||
			windows() ||
			/^(?:\ufeff|\xef\xbb\xbf)?#!/.test(text(0, 5)) ||
			// Installer packages, Debian packages and Mac disk images.
			text(0, 4) === "xar!" ||
			text(0, 21) === "!<arch>\ndebian-binary" ||
			(end.length === 512 && end.toString("latin1", 0, 4) === "koly")
		);
	} finally {
		await file.close();
	}
}
