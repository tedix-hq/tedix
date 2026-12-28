import { constants, copyFileSync } from "node:fs";
import { join, parse } from "node:path";
import { app } from "electron";

/** Puts a file in Downloads without replacing or reading anything there. */
export function saveInDownloads(file: string, name: string) {
	const { name: base, ext } = parse(name);
	for (let copy = 1; ; copy++) {
		const path = join(
			app.getPath("downloads"),
			`${base}${copy > 1 ? ` (${copy})` : ""}${ext}`,
		);
		try {
			copyFileSync(file, path, constants.COPYFILE_EXCL);
			return path;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || copy > 99)
				throw error;
		}
	}
}
