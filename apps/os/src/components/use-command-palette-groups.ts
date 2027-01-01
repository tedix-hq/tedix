import {
	AppWindow,
	ArrowBendDownRight,
	ChatCircle,
	FolderOpen,
	GearSix,
	Keyboard,
	Lightning,
	Pulse,
	SignOut,
	SquaresFour,
	User,
} from "@phosphor-icons/react";
import { canAccessAdminSection } from "@/components/admin-layout";
import { sharedItemType } from "@/components/shared-with-me";
import { useNavigate } from "@tanstack/react-router";
import { isAgentMemberKind } from "@tedix/api-contract/schemas/browser-agent-seat";
import { searchWords } from "@tedix/api-contract/utils/search-words";
import { outputFolderName } from "@tedix/api-contract/utils/os-output-folder";
import {
	fileLocationLabel,
	fileType,
	fileTypeOfKind,
} from "@/components/outputs-labels";
import {
	CONVERSATION_TITLE_FALLBACK,
	conversationActivityAt,
	conversationTitle,
} from "@/components/chat-conversations";
import { recentWorkspaceChatRows } from "@/lib/chat-tedi-conversations";
import { memorySearchSchema, memoryText } from "@/lib/memory-browser";
import { relativeTime } from "@/lib/time";
import {
	taskMatchFacts,
	taskStateLabel,
} from "@/components/palette-task-dates";
import { useMemo } from "react";
import {
	createCommands,
	pageCommands,
	workViewCommands,
	workspaceActionCommands,
} from "@/components/os-command-palette-commands";
import type {
	PaletteCommand,
	PaletteCreateKind,
	PaletteGroup,
	WorkspacePaletteActions,
} from "@/components/os-command-palette-search";
import type { useCommandPaletteSources } from "@/components/use-command-palette-sources";
import { SHOW_LIST_SHORTCUTS_EVENT } from "@/components/use-list-shortcuts";
import { signOut } from "@/lib/sign-out-cleanup";
import { canvasDocKey, validateWorkspaceSearch } from "@/lib/canvas-search";
import { primaryOutputNavigationTarget } from "@/lib/output-navigation";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { useOsLocale } from "@/lib/use-os-locale";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { isLocalSession } from "@/lib/local-inference";
import {
	workspaceOutputEditors,
	workspaceUploadedFiles,
} from "@/lib/workspace-output-editors";
import { OS_COPY } from "@/shared/os-copy";

export function useCommandPaletteGroups({
	sources,
	currentWorkspaceId,
	pathname,
	onMac,
	workspaceActions,
	workspaceName,
	startCreating,
	showChatShortcuts,
}: {
	sources: ReturnType<typeof useCommandPaletteSources>;
	currentWorkspaceId: string | undefined;
	pathname: string;
	onMac: boolean;
	workspaceActions?: WorkspacePaletteActions;
	workspaceName?: string;
	startCreating: (kind: PaletteCreateKind) => void;
	showChatShortcuts: () => void;
}) {
	const locale = useOsLocale();
	const navigate = useNavigate();
	const authority = useOsOperationalContext().data?.authority;
	const {
		apps,
		canSearchBrain,
		canSearchChats,
		canSearchNames,
		canSearchTerms,
		canSearchWork,
		chats,
		commandsOnly,
		filtering,
		searchingFiles: filesSearched,
		datedHomeHits,
		decisions,
		facts,
		folders,
		foundApps,
		sharesReceived,
		foundSkills,
		installedApps,
		lookupReady,
		lookupText,
		outputs,
		people,
		recentChats,
		workspaceChatHits,
		runs,
		searchQuery,
		skills,
		tedis,
		taskItems,
		taskMatches,
		taskWorkspaceLabel,
		workspaceApps,
		workspaceOutputs,
		workspaceResources,
		workspaces,
	} = sources;
	return useMemo<PaletteGroup[]>(() => {
		const pages = pageCommands(
			(path) => void navigate({ href: path }),
			pathname,
			onMac,
			// The same pages the Settings menu leaves out: they only refuse.
			(path) =>
				isLocalSession() ||
				!authority ||
				!/^\/admin(\/|$)/.test(path) ||
				(canAccessAdminSection(authority) &&
					(path !== "/admin/billing" ||
						authority.permissions.includes("billing:manage"))),
			searchQuery,
		);
		const openWorkspaceItem = (
			workspaceId: string,
			type: "output" | "gadget",
			id: string,
		) =>
			void navigate({
				to: "/workspace/$workspaceId",
				params: { workspaceId },
				search: (previous) => ({
					...previous,
					workpiece: canvasDocKey({ type, id }),
					view: undefined,
					pane: "workpiece",
				}),
			});

		const workspaceItems =
			workspaces.data?.pages.flatMap((page) => page.items) ?? [];
		const currentWorkspaceName = currentWorkspaceId
			? (workspaceName ??
				workspaceItems.find((workspace) => workspace.id === currentWorkspaceId)
					?.name ??
				"Workspace")
			: undefined;
		const workspaceCommands: PaletteCommand[] = workspaceItems.map(
			(workspace) => ({
				id: `workspace-${workspace.id}`,
				workspace,
				title: workspace.name,
				description: "Workspace · open its apps and documents",
				icon: SquaresFour,
				run: () => {
					void navigate({
						to: "/workspace/$workspaceId",
						params: { workspaceId: workspace.id },
					});
				},
			}),
		);
		const uploads = workspaceUploadedFiles(
			workspaceResources.data?.items ?? [],
			outputs.data?.items,
		);
		const workspaceOutputCommands: PaletteCommand[] =
			currentWorkspaceId && !filtering
				? (
						workspaceOutputs.data?.pages.flatMap((page) => page.items) ?? []
					).map((output) => {
						const type = fileTypeOfKind(uploads.get(output.id) ?? output.kind);
						return {
							id: `output-${output.id}`,
							title: output.title,
							description: type.label,
							target: fileLocationLabel(
								currentWorkspaceName ?? "Workspace",
								output.folderPath,
							),
							icon: type.icon,
							fuzzyTitle: true,
							run: () =>
								openWorkspaceItem(currentWorkspaceId, "output", output.id),
						};
					})
				: [];
		// The server also matches the words inside a file.
		const libraryCommands: PaletteCommand[] = (
			(filtering || currentWorkspaceId) && !filesSearched
				? []
				: (outputs.data?.items ?? [])
		).map((item) => {
			const output = item.output;
			const type = fileType(item);
			const activeWorkspaceIds = new Set(
				item.workspace?.status === "active" ? [item.workspace.id] : [],
			);
			const target = primaryOutputNavigationTarget(output, activeWorkspaceIds);
			const match = filesSearched ? item.match : undefined;
			const pdfMatch = filesSearched ? item.pdfMatch : undefined;
			const passage = match
				? `${output.id}:${item.currentRevision.revision}:${match.index}`
				: undefined;
			return {
				id: `output-${output.id}`,
				title: output.title,
				formerTitle: filesSearched ? item.formerTitle : undefined,
				description: pdfMatch
					? `Page ${pdfMatch.page} · ${pdfMatch.snippet}`
					: match
						? `${output.kind === "presentation" ? `Slide ${match.index + 1}` : type.label} · ${match.snippet}`
						: item.cellLocation
							? `${type.label} · Row ${Number(item.cellLocation.split(":")[1]) + 1}`
							: type.label,
				target: item.workspace
					? fileLocationLabel(item.workspace.name, output.folderPath)
					: undefined,
				icon: type.icon,
				serverMatch: filesSearched,
				serverMatchExact: filesSearched ? item.searchExact : undefined,
				run: () => {
					if (item.cellLocation) {
						void navigate({
							to: "/outputs/$outputId",
							params: { outputId: output.id },
							search: {
								view: "read",
								cell: `${item.currentRevision.revision}:${item.cellLocation}`,
							},
						});
						return;
					}
					if (target.kind === "workspace") {
						void navigate({
							to: "/workspace/$workspaceId",
							params: { workspaceId: target.workspaceId },
							search: { ...target.search, passage, page: pdfMatch?.page },
						});
						return;
					}
					void navigate({
						to: "/outputs/$outputId",
						params: { outputId: target.outputId },
						search: { passage, page: pdfMatch?.page },
					});
				},
			};
		});
		const matchedFiles = new Map(
			libraryCommands.map((command) => [command.id, command]),
		);
		// A file of the open workspace is listed once, also when only its text matches.
		const outputCommands = [
			...workspaceOutputCommands.map((command) => {
				const match = matchedFiles.get(command.id);
				matchedFiles.delete(command.id);
				return match ?? command;
			}),
			...matchedFiles.values(),
		];
		// Shared by name through a link: not in any workspace this person opens.
		for (const share of !filtering && lookupReady && canSearchNames
			? (sharesReceived.data?.items ?? [])
			: []) {
			if (share.resourceType === "folder") continue;
			const id = `output-${share.resourceId}`;
			if (outputCommands.some((command) => command.id === id)) continue;
			const type = sharedItemType(share);
			outputCommands.push({
				id,
				title: share.title,
				description: [
					type.label,
					share.sharedByName
						? `shared with you by ${share.sharedByName}`
						: "shared with you",
				].join(" · "),
				icon: type.icon,
				run: () => void navigate({ href: share.path }),
			});
		}
		const folderCommands: PaletteCommand[] = folders.map(
			({ workspace, path }) => ({
				id: `workspace-folder:${workspace.id}:${path}`,
				title: outputFolderName(path),
				target: fileLocationLabel(workspace.name, path),
				description: "Folder",
				searchContext: path,
				icon: FolderOpen,
				run: () =>
					void navigate({
						to: "/workspace/$workspaceId",
						params: { workspaceId: workspace.id },
						search: (previous) => ({
							...(workspace.id === currentWorkspaceId
								? validateWorkspaceSearch(previous)
								: {}),
							focus: undefined,
							pane: "files",
							folder: path,
						}),
					}),
			}),
		);
		const workspaceAppItems =
			workspaceApps.data?.pages.flatMap((page) => page.items) ?? [];
		const fileEditorIds = new Set(
			workspaceOutputEditors(
				workspaceResources.data?.items ?? [],
				workspaceAppItems,
			).values(),
		);
		const appCommands: PaletteCommand[] = currentWorkspaceId
			? (workspaceResources.data ? workspaceAppItems : [])
					.filter((app) => !fileEditorIds.has(app.id))
					.map((app) => ({
						id: `app-${app.id}`,
						title: app.name,
						target: currentWorkspaceName,
						description: ["Workspace app", app.description]
							.filter(Boolean)
							.join(" · "),
						icon: AppWindow,
						fuzzyTitle: true,
						run: () => openWorkspaceItem(currentWorkspaceId, "gadget", app.id),
					}))
			: (
					(!lookupText
						? apps.data?.data
						: lookupReady && canSearchNames
							? foundApps.data?.data
							: undefined) ?? []
				).map((app) => ({
					id: `app-${app.id}`,
					title: app.name,
					description: `${app.slug} · app`,
					serverMatch: !!lookupText,
					icon: AppWindow,
					run: () =>
						void navigate({ to: "/apps/$appId", params: { appId: app.id } }),
				}));
		const installedAppCommands: PaletteCommand[] = (
			lookupReady && canSearchTerms ? (installedApps.data?.items ?? []) : []
		)
			.filter((app) => app.workspaceId !== currentWorkspaceId)
			.map((app) => ({
				id: `workspace-app-${app.id}`,
				title: app.name,
				target: app.workspaceName,
				searchContext: app.workspaceName,
				description: ["Workspace app", app.description]
					.filter(Boolean)
					.join(" · "),
				icon: AppWindow,
				run: () => openWorkspaceItem(app.workspaceId, "gadget", app.id),
			}));
		const chatCommand = (
			chat: {
				id: string;
				title?: string | null;
				match?: string;
				matchMessageId?: string;
				matchCreatedAt?: string;
				newerMessageId?: string;
			},
			at: string,
			place: string,
		): PaletteCommand => ({
			id: `chat-${chat.id}`,
			title: chat.title || CONVERSATION_TITLE_FALLBACK,
			description: [
				filtering ? "Chat answer" : "Chat",
				chat.matchCreatedAt
					? `Sent ${relativeTime(chat.matchCreatedAt)}`
					: `Active ${relativeTime(at)}`,
				chat.match,
			]
				.filter(Boolean)
				.join(" · "),
			target: place,
			icon: ChatCircle,
			serverMatch: Boolean(chat.match),
			newerMessages: chat.newerMessageId
				? {
						id: `chat-newer-${chat.id}`,
						title: "Newer messages",
						description: `Continue in ${chat.title || CONVERSATION_TITLE_FALLBACK}`,
						icon: ArrowBendDownRight,
						run: () =>
							void navigate({
								to: "/chat",
								search: {
									conversation: chat.id,
									// Workspace links highlight a whole turn. Open at the
									// tail when the newer reply shares the matched turn.
									message:
										chat.newerMessageId === chat.matchMessageId
											? undefined
											: chat.newerMessageId,
								},
							}),
					}
				: undefined,
			run: () =>
				void navigate({
					to: "/chat",
					search: { conversation: chat.id, message: chat.matchMessageId },
				}),
		});
		const foundChats = filtering
			? datedHomeHits
			: lookupReady && canSearchChats
				? (chats.data?.conversations ?? [])
				: [];
		const foundChatIds = new Set(
			[...foundChats, ...workspaceChatHits].map((chat) => chat.id),
		);
		const chatCommands: PaletteCommand[] =
			!filtering && !searchWords(searchQuery).length
				? []
				: [
						...(filtering
							? []
							: recentWorkspaceChatRows(
									recentChats.data?.chats ?? [],
									"",
									undefined,
								)
						)
							.filter((chat) => !foundChatIds.has(chat.id))
							.map((chat) =>
								chatCommand(
									chat,
									conversationActivityAt(chat),
									chat.workspaceName ?? "Chat",
								),
							),
						...foundChats.map((chat) =>
							chatCommand(
								{ ...chat, title: conversationTitle(chat) },
								conversationActivityAt(chat),
								"Chat",
							),
						),
						...workspaceChatHits.map((chat) =>
							chatCommand(chat, chat.updatedAt, chat.workspaceName),
						),
					];
		const workItemCommands: PaletteCommand[] = [...taskItems.values()].map(
			(item) => ({
				id: `work-item-${item.id}`,
				title: item.title,
				target: taskWorkspaceLabel(item.id),
				searchName: item.id,
				description: `Task · ${item.id.slice(0, 8)} · ${taskStateLabel(item)}`,
				icon: SURFACE_ICONS.work,
				run: () =>
					void navigate({
						to: "/work/items/$workItemId",
						params: { workItemId: item.id },
					}),
			}),
		);
		for (const match of taskMatches) {
			if (!match.commentId && taskItems.has(match.workItemId)) continue;
			workItemCommands.push({
				id: match.commentId
					? `work-comment-${match.commentId}`
					: `work-item-${match.workItemId}`,
				title: match.title,
				searchName: match.workItemId,
				target: taskWorkspaceLabel(match.workItemId),
				description: [taskMatchFacts(match), match.snippet]
					.filter(Boolean)
					.join(" · "),
				icon: SURFACE_ICONS.work,
				serverMatch: true,
				run: () =>
					void navigate({
						to: "/work/items/$workItemId",
						params: { workItemId: match.workItemId },
						search: match.commentId
							? { tab: "activity", comment: match.commentId }
							: {},
					}),
			});
		}
		const tediCommands: PaletteCommand[] = (
			lookupReady && canSearchTerms ? (tedis.data?.data ?? []) : []
		).map((tedi) => ({
			id: `tedi-${tedi.id}`,
			title: tedi.displayName ?? tedi.name,
			searchName: tedi.name,
			description: "Tedi",
			serverMatch: true, // The roster can match active role assignments.
			icon: SURFACE_ICONS.team,
			run: () =>
				void navigate({ to: "/team/$tediId", params: { tediId: tedi.id } }),
		}));
		// Tedis and agents that sign in as members are not people.
		const peopleCommands: PaletteCommand[] = (
			lookupReady && canSearchWork ? (people.data?.data ?? []) : []
		)
			.filter((member) => !isAgentMemberKind(member.kind) && !member.tediId)
			.map((member) => ({
				id: `person-${member.id}`,
				title: member.name || member.email,
				description: ["Person", member.name ? member.email : null]
					.filter(Boolean)
					.join(" · "),
				icon: User,
				run: () =>
					void navigate({
						to: "/team",
						search: { tab: "members", q: member.email },
					}),
			}));
		// Typed words are matched by the server, so the opening list is left out.
		const skillEntries =
			(!lookupText
				? skills.data?.entries
				: lookupReady && canSearchNames
					? foundSkills.data?.entries
					: undefined) ?? [];
		const skillTitles = new Map(
			[...(skills.data?.entries ?? []), ...skillEntries].map((skill) => [
				skill.id,
				skill.title,
			]),
		);
		const skillCommands: PaletteCommand[] = skillEntries.map((skill) => ({
			id: `skill-${skill.id}`,
			title: skill.title,
			description: skill.slug ? `${skill.slug} · skill` : "Skill",
			serverMatch: !!lookupText,
			icon: Lightning,
			run: () =>
				void navigate({
					to: "/skills/$skillId",
					params: { skillId: skill.id },
				}),
		}));
		const runCommands: PaletteCommand[] = (runs.data?.runs ?? []).map(
			(run) => ({
				id: `run-${run.id}`,
				title:
					skillTitles.get(run.skillId) ||
					run.skillSlug ||
					"Skill name unavailable",
				description: `${run.status} · automation run`,
				icon: Pulse,
				run: () =>
					void navigate({
						to: "/work/runs/$runId",
						params: { runId: run.id },
					}),
			}),
		);

		const typed = searchQuery.trim();
		const openBrain = (tab: "observations" | "decisions", detail = "") =>
			void navigate({
				to: "/brain",
				search: memorySearchSchema.parse({ tab, q: typed, detail }),
			});
		const brainFound = lookupReady && canSearchBrain;
		const factItems = brainFound ? (facts.data?.facts ?? []) : [];
		const decisionItems = brainFound ? (decisions.data?.data ?? []) : [];
		const memoryCommands: PaletteCommand[] = [
			...decisionItems.map((decision) => ({
				id: `decision-${decision.id}`,
				title: decision.action,
				description: `Decision · ${relativeTime(decision.createdAt)}`,
				icon: SURFACE_ICONS.brain,
				serverMatch: true,
				passage: true, // The reason can match too.
				run: () => openBrain("decisions", decision.id),
			})),
			...factItems.map((fact) => ({
				id: `fact-${fact.id}`,
				title: memoryText(fact.summary, fact.content).line,
				description: "Fact",
				icon: SURFACE_ICONS.brain,
				serverMatch: true,
				passage: true,
				run: () => openBrain("observations", fact.id),
			})),
		];
		const brainCommands: PaletteCommand[] = typed
			? [
					{
						id: "search-brain",
						title: `Search Brain for “${typed}”`,
						description: "Facts, rules and decisions",
						icon: SURFACE_ICONS.brain,
						run: () => openBrain("observations"),
					},
				]
			: [];

		const workViewItems = workViewCommands(
			(view) => void navigate({ to: "/work", search: view.search }),
		);

		const create = createCommands(startCreating, currentWorkspaceName);
		const accountCommands: PaletteCommand[] = [
			{
				id: "theme",
				title: "Theme",
				description: "Appearance · choose light mode, dark mode, or system",
				target: "Account",
				icon: GearSix,
				run: () => void navigate({ to: "/account/settings" }),
			},
			{
				id: "sign-out",
				title: OS_COPY.navigation.signOut,
				description: "Sign out of Tedix",
				target: "Account",
				icon: SignOut,
				run: () => void signOut(),
			},
		];
		const listShortcuts: PaletteCommand = {
			id: "list-shortcuts",
			title: "Keyboard shortcuts for lists",
			description: "Show the keys for moving through the open Work list",
			icon: Keyboard,
			shortcut: "?",
			run: () => window.dispatchEvent(new Event(SHOW_LIST_SHORTCUTS_EVENT)),
		};
		const chatShortcuts: PaletteCommand = {
			id: "chat-shortcuts",
			title: "Chat shortcuts",
			description:
				"Show the keys for switching chats, sending follow-ups, and stopping a reply",
			icon: Keyboard,
			run: showChatShortcuts,
		};
		const commands = workspaceActionCommands({
			workspaceActions,
			commandsOnly,
			inWorkspace: !!currentWorkspaceId,
			openSettings: () => void navigate({ to: "/account/settings" }),
		});
		return [
			{
				id: "commands",
				label: currentWorkspaceId ? "Commands" : "Create",
				items: [
					...commands.map((command) => ({
						...command,
						target: currentWorkspaceName,
					})),
					...create,
					...accountCommands,
					chatShortcuts,
					listShortcuts,
				],
			},
			{ id: "pages", label: "OS", items: pages },
			{ id: "work-views", label: "Work views", items: workViewItems },
			{
				id: "workspaces",
				label: "Workspaces and Apps",
				items: workspaceCommands,
			},
			{
				id: "outputs",
				label: OS_COPY.navigation.outputs,
				items: outputCommands,
			},
			{ id: "folders", label: "Folders", items: folderCommands },
			{ id: "apps", label: "Apps", items: appCommands },
			{
				id: "workspace-apps",
				label: "Workspace apps",
				items: installedAppCommands,
			},
			{ id: "work-items", label: "Tasks", items: workItemCommands },
			{ id: "chats", label: "Chats", items: chatCommands },
			{ id: "people", label: "People", items: peopleCommands },
			{ id: "tedis", label: "Tedis", items: tediCommands },
			{ id: "skills", label: "Skills", items: skillCommands },
			{ id: "runs", label: "Recent runs", items: runCommands },
			{ id: "memories", label: "Facts and decisions", items: memoryCommands },
			{ id: "brain", label: "Brain", items: brainCommands },
		];
	}, [
		apps.data,
		canSearchBrain,
		canSearchChats,
		canSearchNames,
		canSearchTerms,
		canSearchWork,
		chats.data,
		commandsOnly,
		filtering,
		filesSearched,
		datedHomeHits,
		currentWorkspaceId,
		decisions.data,
		facts.data,
		folders,
		foundApps.data,
		sharesReceived.data,
		foundSkills.data,
		installedApps.data,
		lookupReady,
		lookupText,
		navigate,
		authority,
		onMac,
		pathname,
		locale,
		startCreating,
		showChatShortcuts,
		outputs.data,
		people.data,
		recentChats.data,
		runs.data,
		searchQuery,
		skills.data,
		tedis.data,
		taskItems,
		taskMatches,
		taskWorkspaceLabel,
		workspaceActions,
		workspaceName,
		workspaceApps.data,
		workspaceChatHits,
		workspaceOutputs.data,
		workspaceResources.data,
		workspaces.data,
	]);
}
