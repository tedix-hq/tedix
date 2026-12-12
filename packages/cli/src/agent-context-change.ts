import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	resolveAgentContextWithRepo,
	type AgentContextOptions,
	type AgentContextResult,
} from "./agent-context";
import {
	changeDefaultCapture,
	insideBoundRepository,
	refuseWideCaptureStop,
} from "./agent-context-capture";
import { repoAt, type Repo } from "./agent-context-git";
import {
	readStore,
	WORKSPACE,
	writeStore,
	type CaptureOptIn,
	type ChatSelection,
	type ContextTarget,
} from "./agent-context-store";
import {
	chatBinding,
	chatIdentity,
	checkedBinding,
	contextTarget,
	selectedWork,
} from "./agent-context-targets";
import { credentialDirectory } from "./credential-store";
import { withFileLockSync } from "./local-file-lock";
import { looksLikeUuid } from "./shared";

export function changeAgentContext(
	action:
		| "bind"
		| "connect"
		| "select"
		| "clear"
		| "unbind"
		| "connect-output"
		| "disconnect-output"
		| "connect-preferences"
		| "disconnect-preferences"
		| "enable-decision-capture"
		| "disable-decision-capture",
	input: {
		workspace?: string;
		organization?: string;
		projectId?: string;
		workItemId?: string;
		osWorkspaceId?: string;
		contextOutputId?: string;
		/** disable-decision-capture: confirm stopping other bound repositories too. */
		organizationWide?: boolean;
	},
	options?: AgentContextOptions,
): AgentContextResult {
	let repo: Repo | undefined;
	let repositoryError: unknown;
	try {
		repo = repoAt(options);
	} catch (error) {
		repositoryError = error;
	}
	if (
		action === "enable-decision-capture" ||
		action === "disable-decision-capture"
	) {
		if (!repo || !insideBoundRepository(repo, options))
			return changeDefaultCapture(
				action === "enable-decision-capture",
				input.projectId,
				input.organizationWide === true,
				options,
			);
	} else if (!repo) throw repositoryError;
	const sessionId = chatIdentity(options);
	const directory = credentialDirectory(options);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	withFileLockSync(join(directory, "locks", "agent-contexts"), () => {
		const store = readStore(options);
		let binding = store.repositories.find(
			(row) => row.commonDir === repo.commonDir,
		);
		if (action === "bind") {
			if (
				!input.workspace ||
				!WORKSPACE.test(input.workspace) ||
				!input.projectId ||
				!looksLikeUuid(input.projectId)
			)
				throw new Error(
					"bind requires --workspace <profile> and --project <UUID>",
				);
			const selectedTarget = contextTarget(
				input.workspace,
				input.organization,
				options,
			);
			if (!repo.origin)
				throw new Error("Bind a repository with an explicit origin remote");
			if (
				binding &&
				(binding.workspace !== input.workspace ||
					binding.org !== selectedTarget.org ||
					binding.projectId !== input.projectId ||
					binding.mcpUrl !== selectedTarget.mcpUrl ||
					binding.origin !== repo.origin)
			)
				throw new Error(
					"A different binding exists; unbind it explicitly before choosing another target",
				);
			binding ??= {
				commonDir: repo.commonDir,
				origin: repo.origin,
				workspace: input.workspace,
				...selectedTarget,
				projectId: input.projectId,
				selections: [],
			};
			if (!store.repositories.includes(binding))
				store.repositories.push(binding);
		} else if (action === "connect") {
			if (!binding)
				throw new Error("This repository is not bound; use context bind first");
			if (!sessionId || !repo.branch)
				throw new Error(
					"connect requires a chat identity (Codex chat or Claude Code session) and named branch",
				);
			if (binding.origin !== repo.origin)
				throw new Error(
					"Repository origin changed; bind the intended repository explicitly",
				);
			if (
				!input.workspace ||
				!WORKSPACE.test(input.workspace) ||
				!input.projectId ||
				!looksLikeUuid(input.projectId)
			)
				throw new Error(
					"connect requires --workspace <profile> and --project <UUID>",
				);
			const selectedTarget = contextTarget(
				input.workspace,
				input.organization,
				options,
			);
			const rows = (binding.chats ?? []).filter(
				(row) =>
					row.root === repo.root && row.sessionId.toLowerCase() === sessionId,
			);
			if (rows.length > 1)
				throw new Error(
					"Duplicate chat context; inspect the local context store",
				);
			const row = rows[0];
			if (row && row.branch !== repo.branch)
				throw new Error(
					"Chat branch changed; clear and disconnect-output before connecting",
				);
			const target = {
				workspace: input.workspace,
				...selectedTarget,
				projectId: input.projectId,
			};
			const old = row?.target ?? binding;
			const changed =
				old.workspace !== target.workspace ||
				old.org !== target.org ||
				old.mcpUrl !== target.mcpUrl ||
				old.projectId !== target.projectId;
			if (changed && (row?.workItemId || row?.contextOutputId))
				throw new Error(
					"Clear Work and disconnect-output before changing the chat target",
				);
			binding.chats = (binding.chats ?? []).filter(
				(r) => r.root !== repo.root || r.sessionId.toLowerCase() !== sessionId,
			);
			binding.chats.push({
				...row,
				root: repo.root,
				branch: repo.branch,
				sessionId,
				target,
			});
		} else if (action === "unbind") {
			store.repositories = store.repositories.filter(
				(row) => row.commonDir !== repo.commonDir,
			);
		} else if (
			action === "enable-decision-capture" ||
			action === "disable-decision-capture"
		) {
			if (!binding)
				throw new Error("This repository is not bound; use context bind first");
			const active = chatBinding(binding, repo, options).binding;
			checkedBinding(active, repo, options);
			const same = (row: CaptureOptIn) =>
				row.workspace === active.workspace &&
				row.org === active.org &&
				row.mcpUrl === active.mcpUrl;
			if (action === "disable-decision-capture" && !input.organizationWide)
				refuseWideCaptureStop(store, active, repo.commonDir);
			const pinned = (store.decisionCapture ?? []).find(same)?.projectId;
			store.decisionCapture = (store.decisionCapture ?? []).filter(
				(row) => !same(row),
			);
			if (action === "enable-decision-capture")
				store.decisionCapture.push({
					workspace: active.workspace,
					org: active.org,
					mcpUrl: active.mcpUrl,
					...(pinned ? { projectId: pinned } : {}),
				});
		} else if (
			action === "connect-preferences" ||
			action === "disconnect-preferences"
		) {
			if (!binding)
				throw new Error("This repository is not bound; use context bind first");
			const active = chatBinding(binding, repo, options).binding;
			checkedBinding(active, repo, options);
			const connect = action.startsWith("connect-");
			if (
				connect &&
				(!input.osWorkspaceId ||
					!looksLikeUuid(input.osWorkspaceId) ||
					!input.contextOutputId ||
					!looksLikeUuid(input.contextOutputId))
			)
				throw new Error(
					"connect-preferences requires --os-workspace <UUID> and --output <UUID>",
				);
			const rows = (store.preferences ?? []).filter(
				(row) =>
					row.workspace !== active.workspace ||
					row.org !== active.org ||
					row.mcpUrl !== active.mcpUrl,
			);
			store.preferences = rows;
			if (connect)
				rows.push({
					workspace: active.workspace,
					org: active.org,
					mcpUrl: active.mcpUrl,
					osWorkspaceId: input.osWorkspaceId!,
					contextOutputId: input.contextOutputId!,
				});
		} else {
			if (!binding)
				throw new Error("This repository is not bound; use context bind first");
			const original = binding;
			let chat: ChatSelection | undefined;
			let chatTarget: ContextTarget | undefined;
			if (sessionId) {
				if (!repo.branch)
					throw new Error("Select chat context on a named branch");
				chat = original.chats?.find(
					(row) =>
						row.root === repo.root && row.sessionId.toLowerCase() === sessionId,
				);
				if (
					chat &&
					chat.branch !== repo.branch &&
					action !== "clear" &&
					action !== "disconnect-output"
				)
					throw new Error(
						"Chat branch changed; clear and disconnect-output before selecting a new context",
					);
				chatTarget = chat?.target;
				if (chat && chat.branch !== repo.branch) chat = undefined;
				binding = {
					...original,
					...chatTarget,
					organization: chatTarget
						? chatTarget.organization
						: original.organization,
					selections: chat?.workItemId
						? [
								{
									root: repo.root,
									branch: repo.branch,
									workItemId: chat.workItemId,
								},
							]
						: [],
					outputs: chat?.contextOutputId
						? [
								{
									root: repo.root,
									branch: repo.branch,
									osWorkspaceId: chat.osWorkspaceId!,
									contextOutputId: chat.contextOutputId,
								},
							]
						: [],
				};
			} else if (original.chats?.some((row) => row.root === repo.root)) {
				throw new Error(
					"Chat-scoped context requires --session or the current chat identity (Codex chat or Claude Code session)",
				);
			}
			checkedBinding(binding, repo, options);
			if (action === "connect-output" || action === "disconnect-output") {
				if (
					action === "connect-output" &&
					(!repo.branch ||
						!input.osWorkspaceId ||
						!looksLikeUuid(input.osWorkspaceId) ||
						!input.contextOutputId ||
						!looksLikeUuid(input.contextOutputId))
				)
					throw new Error(
						"connect-output requires a named branch, --os-workspace <UUID> and --output <UUID>",
					);
				binding.outputs = (binding.outputs ?? []).filter(
					(row) => row.root !== repo.root,
				);
				if (action === "connect-output")
					binding.outputs.push({
						root: repo.root,
						branch: repo.branch,
						osWorkspaceId: input.osWorkspaceId!,
						contextOutputId: input.contextOutputId!,
					});
			} else {
				if (
					action === "select" &&
					(!input.workItemId || !looksLikeUuid(input.workItemId))
				)
					throw new Error("select requires a full Work Item UUID");
				binding.selections = binding.selections.filter(
					(row) => row.root !== repo.root,
				);
				if (action === "select") {
					if (!repo.branch)
						throw new Error(
							"Select Work on a named branch, or supply an explicit Work ID to the session",
						);
					binding.selections.push({
						root: repo.root,
						branch: repo.branch,
						workItemId: input.workItemId!,
					});
					selectedWork(binding, repo);
				}
			}
			if (sessionId) {
				const work = binding.selections.find((row) => row.root === repo.root);
				const output = binding.outputs?.find((row) => row.root === repo.root);
				original.chats = (original.chats ?? []).filter(
					(row) =>
						row.root !== repo.root || row.sessionId.toLowerCase() !== sessionId,
				);
				original.chats.push({
					root: repo.root,
					branch: repo.branch,
					sessionId,
					...(chatTarget ? { target: chatTarget } : {}),
					...(work ? { workItemId: work.workItemId } : {}),
					...(output
						? {
								osWorkspaceId: output.osWorkspaceId,
								contextOutputId: output.contextOutputId,
							}
						: {}),
				});
			}
		}
		writeStore(store, options);
	});
	return resolveAgentContextWithRepo(options, repo);
}
