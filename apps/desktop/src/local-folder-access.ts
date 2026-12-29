import { stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { app, shell } from "electron";
import { serveFolders } from "./local-folder-server";
import { settings } from "./setup-runtime";

/** macOS runs or installs these when they are opened. */
const RUNS = new Set(
	".action .app .applescript .bundle .command .dmg .fileloc .inetloc .jar .mobileconfig .mpkg .pkg .prefpane .scpt .scptd .terminal .tool .webloc .workflow".split(
		" ",
	),
);

let served: ReturnType<typeof serveFolders> | undefined;

/** The folders people chose, for the workspace on this Mac. Started once. */
export function folderAccess() {
	served ??= serveFolders({
		changesDir: join(app.getPath("userData"), "Folder changes"),
		folderOf: (workspaceId) =>
			Object.entries(settings().localFolders ?? {}).find(
				([, target]) => target.workspaceId === workspaceId,
			)?.[0],
		reveal: async (path, how) => {
			const info = await stat(path);
			const runs =
				RUNS.has(extname(path).toLowerCase()) ||
				(info.isFile() && (info.mode & 0o111) !== 0);
			if (how === "show" || runs) return shell.showItemInFolder(path);
			const error = await shell.openPath(path);
			// No app opens this kind of file; Finder lets the person choose one.
			if (error) shell.showItemInFolder(path);
		},
	});
	return served;
}
