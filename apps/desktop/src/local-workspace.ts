import { basename } from "node:path";
import {
	folderWorkspacePath,
	openFolderWorkspace,
} from "./local-folder-workspace";
import {
	type DemoCloudflare,
	type DemoProgress,
	startBundledLocal,
} from "./local-service";
import { findModelServer, taskSources } from "./local-task-sources";
import { runFolderTasks } from "./local-tasks";
import { saveSettings, settings } from "./setup-runtime";

let folderTasks: AbortController | undefined;

export function stopFolderTasks() {
	folderTasks?.abort();
	folderTasks = undefined;
}

export async function startLocalWorkspace(
	folder: string,
	cloudflare: DemoCloudflare | null,
	progress: DemoProgress,
): Promise<string> {
	const server = await findModelServer(settings().localModels?.modelKey);
	await startBundledLocal(
		progress,
		cloudflare ?? (server && { port: server.port, ids: server.ids }),
	);
	progress(`Opening the workspace for ${basename(folder) || folder}`);
	const sources = await taskSources(server);
	const saved = settings().localFolders?.[folder];
	const target = await openFolderWorkspace(folder, sources, saved);
	saveSettings({
		localFolders: { ...settings().localFolders, [folder]: target },
	});
	stopFolderTasks();
	folderTasks = new AbortController();
	runFolderTasks(folder, target, sources, folderTasks.signal);
	return folderWorkspacePath(target);
}
