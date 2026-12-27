import { basename } from "node:path";
import {
	folderWorkspacePath,
	openFolderWorkspace,
	updateFolderTaskChoices,
} from "./local-folder-workspace";
import {
	type DemoCloudflare,
	type DemoProgress,
	startBundledLocal,
} from "./local-service";
import {
	findModelServer,
	installedTaskSources,
	taskSources,
} from "./local-task-sources";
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
	let sources = await taskSources(server);
	const saved = settings().localFolders?.[folder];
	const target = await openFolderWorkspace(folder, sources, saved);
	saveSettings({
		localFolders: { ...settings().localFolders, [folder]: target },
	});
	stopFolderTasks();
	folderTasks = new AbortController();
	runFolderTasks(
		folder,
		target,
		async () => {
			if (sources.length) return sources;
			const installed = installedTaskSources();
			if (installed.length) {
				await updateFolderTaskChoices(target, installed);
				sources = installed;
			}
			return sources;
		},
		folderTasks.signal,
	);
	return folderWorkspacePath(target);
}
