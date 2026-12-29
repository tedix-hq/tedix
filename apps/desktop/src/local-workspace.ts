import { app, Notification } from "electron";
import { basename } from "node:path";
import {
	folderWorkspacePath,
	openFolderWorkspace,
	updateFolderTaskChoices,
} from "./local-folder-workspace";
import {
	type DemoCloudflare,
	type DemoProgress,
	demoInference,
	startBundledLocal,
} from "./local-service";
import {
	findModelServer,
	installedTaskSources,
	taskSources,
} from "./local-task-sources";
import { runFolderTasks } from "./local-tasks";
import type { OpenFolder } from "./mac-handoff";
import { canNotify } from "./mac-notifications";
import { saveSettings, settings } from "./setup-runtime";

let folderTasks: AbortController | undefined;
let current: OpenFolder | undefined;
/** Kept so that macOS can still report a click. */
const notices = new Set<Notification>();

/** The folder whose tasks run now, for jobs handed over from Control Mac. */
export const openFolder = () => current;

export function stopFolderTasks() {
	folderTasks?.abort();
	folderTasks = undefined;
	current = undefined;
}
// Ends the coding apps that work for this one.
app.on("will-quit", stopFolderTasks);

export async function startLocalWorkspace(
	folder: string,
	cloudflare: DemoCloudflare | null,
	progress: DemoProgress,
	openPage: (path: string) => void,
	/** The bar above the workspace offers Mac notifications from now on. */
	offerNotices: () => void,
): Promise<string> {
	const server = await findModelServer(settings().localModels?.modelKey);
	await startBundledLocal(
		progress,
		cloudflare ?? (server && { port: server.port, ids: server.ids }),
	);
	progress(`Opening the workspace for ${basename(folder) || folder}`);
	const chat = demoInference();
	let sources = await taskSources(
		server,
		chat && ("port" in chat ? chat.ids[0] : "Cloudflare Workers AI"),
	);
	const saved = settings().localFolders?.[folder];
	const target = await openFolderWorkspace(folder, sources, saved);
	saveSettings({
		localFolders: { ...settings().localFolders, [folder]: target },
	});
	stopFolderTasks();
	folderTasks = new AbortController();
	current = { name: basename(folder) || folder, target, sources };
	runFolderTasks(
		folder,
		target,
		async () => {
			if (sources.length) return sources;
			const installed = installedTaskSources();
			if (installed.length) {
				await updateFolderTaskChoices(target, installed);
				sources = installed;
				if (current?.target === target) current = { ...current, sources };
			}
			return sources;
		},
		folderTasks.signal,
		{
			needsApproval: (item, { workspaceId, chatId }) => {
				if (!canNotify()) return offerNotices();
				const notice = new Notification({
					title: "A task needs your approval",
					body: item.title,
				});
				notices.add(notice);
				notice.once("close", () => notices.delete(notice));
				notice.once("click", () => {
					notices.delete(notice);
					openPage(
						`/chat?conversation=${encodeURIComponent(`ws:${workspaceId}:${chatId}`)}`,
					);
				});
				notice.show();
			},
			openRuns: {
				read: () => settings().localOpenRuns ?? [],
				write: (localOpenRuns) => saveSettings({ localOpenRuns }),
			},
		},
	);
	return folderWorkspacePath(target);
}
