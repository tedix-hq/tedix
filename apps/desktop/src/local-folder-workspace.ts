import { WORK_DISPATCH_ENTRY } from "@tedix/api-contract/schemas/app-entries";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { type WorkDispatchConfig } from "@tedix/api-contract/schemas/os-session-apps";
import { call, LocalApiError } from "./local-rpc";
import { FOLDER_PROJECT_KEY } from "./local-task-discovery";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";

export type FolderWorkspace = {
	workspaceId: string;
	projectId: string;
	appId: string;
};

type TaskChoices = NonNullable<WorkDispatchConfig["choices"]>;

/** What the workspace's Tasks app offers under "Who should do this task?", in order. */
function taskChoices(sources: readonly TaskChoices[number][]): TaskChoices {
	return [
		// The first choice is preselected. Let the person choose before sharing a task.
		{ executor: "human", label: "Me" },
		// Always a choice: without a model, the task says how to turn one on.
		{ executor: "tedi", label: "Tedi" },
		...sources.flatMap(({ executor, label }) =>
			executor === "tedi" || executor === "local-model"
				? []
				: [{ executor, label }],
		),
	];
}

/**
 * Opens the folder's workspace, creating it on first use: a project for its
 * tasks, a workspace named after the folder, and a Tasks app whose choices
 * are the agents on this Mac. Reuses what `saved` names while it exists.
 */
export async function openFolderWorkspace(
	folder: string,
	sources: readonly TaskChoices[number][],
	saved?: FolderWorkspace,
): Promise<FolderWorkspace> {
	const name = (basename(folder) || folder).slice(0, 100);
	const config: WorkDispatchConfig = {
		version: 1,
		projectId: saved?.projectId ?? "",
		choices: taskChoices(sources),
	};
	if (saved) {
		try {
			await call("projects/get", { id: saved.projectId });
			const { workspace } = await call<{ workspace: { status: string } }>(
				"osWorkspaces/workspaces/get",
				{ workspaceId: saved.workspaceId },
			);
			const current = await call<{
				gadget: { status: string };
				currentRevision: { manifest: { config?: unknown } } | null;
			}>("osWorkspaces/gadgets/get", {
				workspaceId: saved.workspaceId,
				gadgetId: saved.appId,
			});
			if (workspace.status === "active" && current.gadget.status === "active") {
				if (
					JSON.stringify(current.currentRevision?.manifest.config) !==
					JSON.stringify(config)
				)
					await reviseTasksApp(saved, config);
				return saved;
			}
		} catch (error) {
			if (!(error instanceof LocalApiError) || error.code !== "NOT_FOUND")
				throw error;
		}
	}

	// One project per folder, so choosing the same folder again finds it.
	const key = `${FOLDER_PROJECT_KEY}${createHash("sha256").update(folder).digest("hex").slice(0, 12)}`;
	const project = await call<{ id: string }>("projects/create", {
		organizationId: ORGANIZATION_ID,
		key,
		name,
		description: `Tasks for the folder ${folder} on this Mac.`.slice(0, 5000),
	}).catch(async (error: unknown) => {
		const { data } = await call<{ data: { id: string; key: string }[] }>(
			"projects/list",
			{ organizationId: ORGANIZATION_ID, limit: 100 },
		);
		const found = data.find((row) => row.key === key);
		if (!found) throw error;
		return found;
	});
	const { workspace } = await call<{ workspace: { id: string } }>(
		"osWorkspaces/workspaces/create",
		{
			name,
			description:
				`The folder ${folder} on this Mac. Agents on this Mac run its tasks.`.slice(
					0,
					1000,
				),
		},
	);
	await call("osWorkspaces/work/attachProject", {
		workspaceId: workspace.id,
		projectId: project.id,
	});
	const { gadget } = await call<{ gadget: { id: string } }>(
		"osWorkspaces/gadgets/create",
		{
			workspaceId: workspace.id,
			name: "Tasks",
			description: "Post tasks for the agents on this Mac and read results.",
		},
	);
	const opened = {
		workspaceId: workspace.id,
		projectId: project.id,
		appId: gadget.id,
	};
	await updateFolderTaskChoices(opened, sources);
	return opened;
}

export function updateFolderTaskChoices(
	target: FolderWorkspace,
	sources: readonly TaskChoices[number][],
): Promise<void> {
	return reviseTasksApp(target, {
		version: 1,
		projectId: target.projectId,
		choices: taskChoices(sources),
	});
}

async function reviseTasksApp(
	target: FolderWorkspace,
	config: WorkDispatchConfig,
): Promise<void> {
	await call("osWorkspaces/gadgets/revise", {
		workspaceId: target.workspaceId,
		gadgetId: target.appId,
		manifest: {
			entry: WORK_DISPATCH_ENTRY,
			capabilities: [],
			config: { ...config, projectId: target.projectId },
		},
	});
}

/** The page that opens the workspace with its Tasks app in front. */
export function folderWorkspacePath(target: FolderWorkspace): string {
	return `/workspace/${target.workspaceId}?workpiece=gadget:${target.appId}`;
}
