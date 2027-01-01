import { germanCopy } from "@/shared/os-copy-de";

/** Google Drive for desktop keeps these in place of the files themselves. */
const GOOGLE_SHORTCUT =
	/\.(?:gdoc|gsheet|gslides|gdraw|gform|gsite|gmap|gjam|gscript|gtable|gvid|glink)$/i;

/** What to do instead, for a file that only points to one in Google Drive. */
export function googleShortcutProblem(filename: string): string | undefined {
	if (!GOOGLE_SHORTCUT.test(filename)) return undefined;
	return germanCopy(
		"This is only a link to a Google file, without its content. Download the file from Google Drive as Word, Excel or PowerPoint and upload that.",
		"Das ist nur ein Link zu einer Google-Datei, ohne ihren Inhalt. Lade die Datei in Google Drive als Word, Excel oder PowerPoint herunter und lade sie dann hier hoch.",
	);
}
