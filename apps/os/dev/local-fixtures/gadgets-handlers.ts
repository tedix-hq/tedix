/** Local fixture handlers: Gadget and app runtime procedures. */

import {
	mergeAppFiles,
	mergeAppText,
	hasAppConflictMarkers,
} from "@tedix/api-contract/utils/app-draft-merge";
import type { OsAppDraftContent } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { appRuntimeBrowserFiles } from "@tedix/api-contract/utils/app-runtime-browser-files";
import type { AppRuntimeFiles } from "@tedix/api-contract/schemas/os-app-runtime";
import { demoWorkOutcomesId } from "../demo-pack";
import type { OsCollaborationProposal } from "@tedix/api-contract/schemas/os-collaboration";
import type {
	OsGadget,
	OsGadgetExecution,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import {
	APP_RUNTIME_ENTRY,
	nextId,
	now,
	ORG_ID,
	revisionConflict,
	RpcError,
} from "./core";
import {
	createLocalWorkspace,
	findCollaborationProposal,
	findGadget,
	findOutput,
	findWorkspace,
	installLocalOutputEditor,
	latestRevision,
} from "./lookups";
import { localAppVersionNotes, localFilesHash, state } from "./state";

export const gadgetHandlers = {
	"osWorkspaces/gadgets/installDocument": (input: {
		workspaceId: string;
		outputId: string;
	}) => installLocalOutputEditor({ ...input, kind: "document" }),
	"osWorkspaces/gadgets/installOutputEditor": installLocalOutputEditor,
	"osWorkspaces/gadgets/installWorkDefaults": () => {
		const installed = state.gadgets.flatMap((gadget) => {
			const revision = state.gadgetRevisions.find(
				(row) => row.id === gadget.currentRevisionId,
			);
			const role = revision?.manifest.navigation?.work;
			return gadget.status === "active" && role ? [{ gadget, role }] : [];
		});
		const workspaceId =
			installed[0]?.gadget.workspaceId ??
			createLocalWorkspace({ name: "Work" }).workspace.id;
		for (const role of ["feed", "deck"] as const) {
			if (installed.some((app) => app.role === role)) continue;
			const gadgetId = nextId();
			const revisionId = nextId();
			const createdAt = now();
			state.gadgets.push({
				id: gadgetId,
				organizationId: ORG_ID,
				workspaceId,
				name: role === "feed" ? "Activity" : "Decisions",
				description: null,
				status: "active",
				currentRevisionId: revisionId,
				sourceBlueprintRevisionId: null,
				createdByKind: "user",
				createdById: "dev-operator",
				createdAt,
				updatedAt: createdAt,
			});
			state.gadgetRevisions.push({
				id: revisionId,
				organizationId: ORG_ID,
				gadgetId,
				revision: 1,
				manifest: {
					entry: `tedix:app/${role === "feed" ? "activity-feed" : "decision-deck"}`,
					capabilities: [],
					navigation: { work: role, workDefault: role === "deck" },
					config:
						role === "feed"
							? { version: 1, scope: "organization", projects: [] }
							: { version: 1, limit: 50, examples: [] },
				},
				sourceArtifactRef: null,
				createdByKind: "user",
				createdById: "dev-operator",
				createdAt,
			});
		}
		if (
			!state.gadgets.some((gadget) => {
				const revision = state.gadgetRevisions.find(
					(row) => row.id === gadget.currentRevisionId,
				);
				return (
					gadget.status === "active" &&
					revision?.manifest.entry === "tedix:app/office"
				);
			})
		) {
			const gadgetId = nextId();
			const revisionId = nextId();
			const createdAt = now();
			state.gadgets.push({
				id: gadgetId,
				organizationId: ORG_ID,
				workspaceId,
				name: "Office",
				description: null,
				status: "active",
				currentRevisionId: revisionId,
				sourceBlueprintRevisionId: null,
				createdByKind: "user",
				createdById: "dev-operator",
				createdAt,
				updatedAt: createdAt,
			});
			state.gadgetRevisions.push({
				id: revisionId,
				organizationId: ORG_ID,
				gadgetId,
				revision: 1,
				manifest: {
					entry: "tedix:app/office",
					capabilities: [],
					config: { version: 1 },
				},
				sourceArtifactRef: null,
				createdByKind: "user",
				createdById: "dev-operator",
				createdAt,
			});
		}
		return { workspaceId };
	},
	"osWorkspaces/gadgets/workApps": (input: {
		limit: number;
		sidebar?: string;
		entry?: string;
	}) => {
		const items = state.gadgets.flatMap((gadget) => {
			const currentRevision = state.gadgetRevisions.find(
				(row) => row.id === gadget.currentRevisionId,
			);
			const navigation = currentRevision?.manifest.navigation;
			return gadget.status === "active" &&
				currentRevision &&
				(input.entry
					? currentRevision.manifest.entry === input.entry
					: navigation?.work) &&
				// A sidebar page looks up only the app placed on it.
				(!input.sidebar || navigation?.sidebar === input.sidebar)
				? [{ gadget, currentRevision }]
				: [];
		});
		return {
			items: items.slice(0, input.limit),
			truncated: items.length > input.limit,
		};
	},
	"osWorkspaces/gadgets/search": (input: {
		query?: string;
		limit?: number;
	}) => {
		const workspaces = new Map(
			state.workspaces
				.filter(
					(workspace) =>
						workspace.status === "active" &&
						(workspace.visibility === "org" ||
							workspace.ownerUserId === "dev-operator"),
				)
				.map((workspace) => [workspace.id, workspace.name]),
		);
		const terms = (input.query ?? "")
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean);
		const items = state.gadgets.flatMap((gadget) => {
			const workspaceName = workspaces.get(gadget.workspaceId);
			if (
				workspaceName === undefined ||
				gadget.status !== "active" ||
				!gadget.currentRevisionId
			)
				return [];
			const { id, name, description, workspaceId, updatedAt } = gadget;
			const text =
				`${name} workspace app ${workspaceName} ${description ?? ""}`.toLowerCase();
			return terms.every((term) => text.includes(term))
				? [{ id, name, description, workspaceId, updatedAt, workspaceName }]
				: [];
		});
		if (!terms.length)
			items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		return { items: items.slice(0, input.limit ?? 50) };
	},
	"osWorkspaces/gadgets/list": (input: {
		workspaceId: string;
		status?: OsGadget["status"];
		limit?: number;
		offset?: number;
	}) => {
		const offset = input.offset ?? 0;
		const end = offset + (input.limit ?? 50);
		const rows = state.gadgets
			.filter(
				(row) =>
					row.workspaceId === input.workspaceId &&
					(input.status === undefined || row.status === input.status),
			)
			.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
		const truncated = end < rows.length;
		return {
			items: rows.slice(offset, end),
			defaultAppId:
				state.gadgets
					.filter(
						(row) =>
							row.workspaceId === input.workspaceId && row.status === "active",
					)
					.sort((a, b) => a.name.localeCompare(b.name))
					.find(
						(row) =>
							state.gadgetRevisions.find(
								(revision) => revision.id === row.currentRevisionId,
							)?.manifest.navigation?.workspaceDefault,
					)?.id ?? null,
			truncated,
			nextOffset: truncated ? end : null,
		};
	},
	"osWorkspaces/gadgets/create": (input: {
		workspaceId: string;
		name: string;
		description?: string;
	}) => {
		findWorkspace(input.workspaceId);
		const gadget: OsGadget = {
			id: nextId(),
			organizationId: ORG_ID,
			workspaceId: input.workspaceId,
			name: input.name,
			description: input.description ?? null,
			status: "active",
			currentRevisionId: null,
			sourceBlueprintRevisionId: null,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt: now(),
			updatedAt: now(),
		};
		state.gadgets.push(gadget);
		return { gadget };
	},
	"osWorkspaces/gadgets/get": (input: {
		workspaceId: string;
		gadgetId: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const currentRevision = latestRevision(
			state.gadgetRevisions.filter((row) => row.gadgetId === gadget.id),
		);
		return { gadget, currentRevision };
	},
	"osWorkspaces/gadgets/revise": (input: {
		workspaceId: string;
		gadgetId: string;
		manifest: OsGadgetRevision["manifest"];
		files?: AppRuntimeFiles;
		sourceArtifactRef?: string;
		note?: string;
		expectedRevision?: number;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const current = latestRevision(
			state.gadgetRevisions.filter((row) => row.gadgetId === gadget.id),
		);
		const currentNumber = current?.revision ?? 0;
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== currentNumber
		) {
			throw revisionConflict(input.expectedRevision, current?.revision ?? null);
		}
		const runtimeApp = input.manifest.entry.trim() === APP_RUNTIME_ENTRY;
		if (runtimeApp && !input.files)
			throw new RpcError(
				"BAD_REQUEST",
				"A runtime app revision needs its files (server.js and client.js)",
			);
		if (!runtimeApp && input.files)
			throw new RpcError(
				"BAD_REQUEST",
				"Only a tedix:runtime/v1 app carries source files",
			);
		const revision: OsGadgetRevision = {
			id: nextId(),
			organizationId: ORG_ID,
			gadgetId: gadget.id,
			revision: currentNumber + 1,
			manifest: {
				...input.manifest,
				capabilities: input.manifest.capabilities ?? [],
			},
			sourceArtifactRef: input.sourceArtifactRef ?? null,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt: now(),
		};
		state.gadgetRevisions.push(revision);
		if (input.files) state.gadgetCode[revision.id] = input.files;
		localAppVersionNotes.set(
			revision.id,
			input.note ??
				(current ? "Code or settings saved directly." : "First version."),
		);
		gadget.currentRevisionId = revision.id;
		gadget.updatedAt = revision.createdAt;
		return { gadget, revision };
	},
	"osAppRuntime/client": (input: { workspaceId: string; gadgetId: string }) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const revision = state.gadgetRevisions.find(
			(row) =>
				row.id === gadget.currentRevisionId && row.gadgetId === gadget.id,
		);
		const files = revision ? state.gadgetCode[revision.id] : undefined;
		if (!revision || !files || revision.manifest.entry !== APP_RUNTIME_ENTRY)
			throw new RpcError("NOT_FOUND", "OS runtime app revision not found");
		return {
			session: `fixture-only:${gadget.id}:${revision.id}`,
			expiresAt: Math.floor(Date.now() / 1000) + 300,
			role: "build",
			revisionId: revision.id,
			client:
				files["client.js"] ?? files["client.tsx"] ?? files["client.ts"] ?? "",
			files: appRuntimeBrowserFiles(files),
			revision: revision.revision,
			settings: revision.manifest.config?.settings ?? {},
			grants: revision.manifest.resourceGrants ?? [],
		};
	},
	"osAppRuntime/readOutput": (input: {
		workspaceId: string;
		gadgetId: string;
		session: string;
		slot: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const revision = state.gadgetRevisions.find(
			(row) =>
				row.id === gadget.currentRevisionId && row.gadgetId === gadget.id,
		);
		if (
			!revision ||
			revision.manifest.entry !== APP_RUNTIME_ENTRY ||
			input.session !== `fixture-only:${gadget.id}:${revision.id}` ||
			!revision.manifest.resourceGrants?.some(
				(grant) =>
					grant.slot === input.slot &&
					grant.operations.includes("outputs.read"),
			)
		)
			throw new RpcError("FORBIDDEN", "App Output slot not granted");
		const resource = state.workspaceResources.find(
			(row) =>
				row.workspaceId === gadget.workspaceId &&
				row.slot === input.slot &&
				row.resourceType === "output" &&
				row.status === "active",
		);
		if (!resource) throw new RpcError("NOT_FOUND", "App Output slot not found");
		const output = findOutput(resource.providerResourceId);
		const current = latestRevision(
			state.outputRevisions.filter((row) => row.outputId === output.id),
		);
		if (!current) throw new RpcError("NOT_FOUND", "Output revision not found");
		return current.content;
	},
	"osAppRuntime/saveDraft": (input: {
		workspaceId: string;
		gadgetId: string;
		expectedRevisionId: string;
		content: unknown;
		proposalId?: string;
		expectedSequence?: number;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const current = state.gadgetRevisions.find(
			(row) => row.id === gadget.currentRevisionId,
		)!;
		if (current.id !== input.expectedRevisionId)
			throw new RpcError("CONFLICT", "App revision changed");
		const content = input.content as OsAppDraftContent;
		if (Object.values(content.files).some(hasAppConflictMarkers))
			throw new RpcError("BAD_REQUEST", "Resolve conflict markers");
		if (input.proposalId) {
			const proposal = findCollaborationProposal(input.proposalId);
			if (
				proposal.documentId !== gadget.id ||
				proposal.sequence !== input.expectedSequence ||
				!["open", "accepted"].includes(proposal.status)
			)
				throw new RpcError("CONFLICT", "Draft changed");
			Object.assign(proposal, {
				content,
				baseRevisionId: current.id,
				baseRevision: current.revision,
				status: "open",
				sequence: proposal.sequence + 1,
				decidedAt: null,
				decidedById: null,
				decidedByKind: null,
				decisionRationale: null,
				decisionEvidenceRefs: [],
				updatedAt: now(),
			});
			return { proposal };
		}
		const proposal: OsCollaborationProposal = {
			id: nextId(),
			organizationId: ORG_ID,
			workspaceId: input.workspaceId,
			documentType: "gadget",
			documentId: gadget.id,
			baseRevisionId: current.id,
			baseRevision: current.revision,
			status: "open",
			sourceKind: "user",
			sourceId: "local-you",
			content,
			sequence: 0,
			createdByKind: "user",
			createdById: "local-you",
			createdAt: now(),
			updatedAt: now(),
			decisionRationale: null,
			decisionEvidenceRefs: [],
			decidedByKind: null,
			decidedById: null,
			decidedAt: null,
			mergeRationale: null,
			mergeEvidenceRefs: [],
			mergedByKind: null,
			mergedById: null,
			mergedAt: null,
			resultRevisionId: null,
			resultRevision: null,
		};
		state.collaborationProposals.push(proposal);
		return { proposal };
	},
	"osAppRuntime/mergeDraft": (input: {
		workspaceId: string;
		gadgetId: string;
		proposalId: string;
		expectedSequence: number;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const proposal = findCollaborationProposal(input.proposalId);
		if (
			proposal.documentId !== gadget.id ||
			proposal.sequence !== input.expectedSequence ||
			!["open", "accepted"].includes(proposal.status)
		)
			throw new RpcError("CONFLICT", "Draft changed");
		const base = state.gadgetRevisions.find(
			(row) => row.id === proposal.baseRevisionId,
		)!;
		const main = state.gadgetRevisions.find(
			(row) => row.id === gadget.currentRevisionId,
		)!;
		const draft = proposal.content as OsAppDraftContent;
		const merged = mergeAppFiles(
			state.gadgetCode[base.id]!,
			draft.files,
			state.gadgetCode[main.id]!,
		);
		const manifest = mergeAppText(
			JSON.stringify(base.manifest, null, 2),
			JSON.stringify(draft.manifest, null, 2),
			JSON.stringify(main.manifest, null, 2),
		);
		return {
			...merged,
			manifest: manifest.text!,
			revisionId: main.id,
			conflicts: [
				...merged.conflicts,
				...(manifest.conflict ? ["manifest.json"] : []),
			],
		};
	},
	"osAppRuntime/open": (input: { workspaceId: string; gadgetId: string }) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		if (!gadget.currentRevisionId)
			throw new RpcError("NOT_FOUND", "OS app revision not found");
		// UI-only metadata, never a runtime credential or server execution.
		return {
			session: `fixture-only:${gadget.id}:${gadget.currentRevisionId}`,
			expiresAt: Math.floor(Date.now() / 1000) + 300,
			role: state.starterReads[gadget.currentRevisionId] ? "owner" : "build",
			revisionId: gadget.currentRevisionId,
		};
	},
	"osAppRuntime/call": (input: {
		workspaceId: string;
		gadgetId: string;
		session: string;
		method: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		if (
			gadget.currentRevisionId &&
			input.session === `fixture-only:${gadget.id}:${gadget.currentRevisionId}`
		) {
			const reads = state.starterReads[gadget.currentRevisionId];
			if (reads && Object.hasOwn(reads, input.method))
				return { result: reads[input.method] };
		}
		if (
			gadget.id !== demoWorkOutcomesId ||
			input.session !==
				`fixture-only:${gadget.id}:${gadget.currentRevisionId}` ||
			input.method !== "summary"
		)
			throw new RpcError("NOT_FOUND", "Sample app operation not found");
		return {
			result: {
				observedAt: now(),
				rows: [
					{
						model: "Atlas",
						tool: "codex",
						effort: "medium",
						workKind: "coding",
						attempts: 24,
						succeeded: 19,
						roundsPerSuccess: 1.4,
						averagePersonWaitSeconds: 390,
						personWaitSamples: 4,
						costUsd: 12.8,
						pricedAttempts: 22,
						decidedByClef: 18,
					},
					{
						model: "Atlas",
						tool: "codex",
						effort: "high",
						workKind: "coding",
						attempts: 12,
						succeeded: 11,
						roundsPerSuccess: 1.2,
						averagePersonWaitSeconds: 120,
						personWaitSamples: 2,
						costUsd: 9.16,
						pricedAttempts: 12,
						decidedByClef: 9,
					},
					{
						model: "Lumen",
						tool: "tedi",
						effort: null,
						workKind: "research",
						attempts: 8,
						succeeded: 5,
						roundsPerSuccess: 1.6,
						averagePersonWaitSeconds: null,
						personWaitSamples: 0,
						costUsd: 1.03,
						pricedAttempts: 8,
						decidedByClef: 5,
					},
				].map((row) => ({ ...row, successRate: row.succeeded / row.attempts })),
			},
		};
	},
	"osAppRuntime/draft": (input: {
		workspaceId: string;
		gadgetId: string;
		proposalId: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const proposal = findCollaborationProposal(input.proposalId);
		if (
			proposal.documentType !== "gadget" ||
			proposal.documentId !== gadget.id ||
			proposal.status !== "open"
		)
			throw new RpcError("NOT_FOUND", "OS app draft not found");
		// UI-only metadata, never a runtime credential or server execution.
		return {
			session: `fixture-only:${gadget.id}:${proposal.baseRevisionId}:${proposal.id}`,
			expiresAt: Math.floor(Date.now() / 1000) + 300,
			role: "build",
			revisionId: proposal.baseRevisionId,
		};
	},
	"osAppRuntime/proposeEdit": (input: {
		workspaceId: string;
		gadgetId: string;
		conversationId: string;
		expectedRevisionId: string;
		edits: Array<{ path: string; before: string; after: string }>;
		summary?: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const revision = state.gadgetRevisions.find(
			(row) =>
				row.id === gadget.currentRevisionId && row.gadgetId === gadget.id,
		);
		const current = revision ? state.gadgetCode[revision.id] : undefined;
		if (!revision || !current)
			throw new RpcError("NOT_FOUND", "OS runtime app revision not found");
		if (revision.id !== input.expectedRevisionId)
			throw new RpcError("CONFLICT", "App revision changed");
		const files = { ...current };
		for (const edit of input.edits) {
			const source = files[edit.path];
			if (source === undefined || source.split(edit.before).length !== 2)
				throw new RpcError(
					"BAD_REQUEST",
					"App edit must match exactly once in the current file",
				);
			files[edit.path] = source.replace(edit.before, () => edit.after);
		}
		const createdAt = now();
		const proposal: OsCollaborationProposal = {
			id: nextId(),
			organizationId: ORG_ID,
			workspaceId: gadget.workspaceId,
			documentType: "gadget",
			documentId: gadget.id,
			baseRevisionId: revision.id,
			baseRevision: revision.revision,
			status: "open",
			sourceKind: "chat",
			sourceId: input.conversationId,
			content: { manifest: revision.manifest, files },
			summary: input.summary ?? null,
			sequence: 0,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
			updatedAt: createdAt,
			decisionRationale: null,
			decisionEvidenceRefs: [],
			decidedByKind: null,
			decidedById: null,
			decidedAt: null,
			mergeRationale: null,
			mergeEvidenceRefs: [],
			mergedByKind: null,
			mergedById: null,
			mergedAt: null,
			resultRevisionId: null,
			resultRevision: null,
		};
		state.collaborationProposals.push(proposal);
		return {
			proposal,
			previewUrl: `/workspaces/${gadget.workspaceId}?workpiece=gadget%3A${gadget.id}&view=edit`,
		};
	},
	"osAppRuntime/revisions": (input: {
		workspaceId: string;
		gadgetId: string;
		limit?: number;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		return {
			revisions: state.gadgetRevisions
				.filter((row) => row.gadgetId === gadget.id)
				.sort((a, b) => b.revision - a.revision)
				.slice(0, input.limit ?? 20)
				.map((row) => ({
					...row,
					note:
						localAppVersionNotes.get(row.id) ??
						state.collaborationProposals.find(
							(proposal) => proposal.resultRevisionId === row.id,
						)?.mergeRationale ??
						null,
				})),
		};
	},
	// Like the API: the earlier version comes back as a new revision, so the
	// history keeps every version and the app opens on the restored one.
	"osAppRuntime/restoreRevision": (input: {
		workspaceId: string;
		gadgetId: string;
		revisionId: string;
		expectedRevisionId: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		if (gadget.currentRevisionId !== input.expectedRevisionId)
			throw new RpcError("CONFLICT", "App revision changed");
		const history = state.gadgetRevisions.filter(
			(row) => row.gadgetId === gadget.id,
		);
		const earlier = history.find((row) => row.id === input.revisionId);
		const files = earlier ? state.gadgetCode[earlier.id] : undefined;
		if (!earlier || !files || earlier.manifest.entry !== APP_RUNTIME_ENTRY)
			throw new RpcError("NOT_FOUND", "OS runtime app revision not found");
		const revision: OsGadgetRevision = {
			id: nextId(),
			organizationId: ORG_ID,
			gadgetId: gadget.id,
			revision: (latestRevision(history)?.revision ?? 0) + 1,
			manifest: earlier.manifest,
			sourceArtifactRef: earlier.sourceArtifactRef,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt: now(),
		};
		state.gadgetRevisions.push(revision);
		state.gadgetCode[revision.id] = files;
		localAppVersionNotes.set(
			revision.id,
			`Restored from version ${earlier.revision}.`,
		);
		gadget.currentRevisionId = revision.id;
		gadget.updatedAt = revision.createdAt;
		return { revision };
	},
	"osWorkspaces/gadgets/getCode": (input: {
		workspaceId: string;
		gadgetId: string;
		revisionId?: string;
		knownFilesSha256?: string[];
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const revisionId = input.revisionId ?? gadget.currentRevisionId;
		if (!revisionId) return { code: null };
		const revision = state.gadgetRevisions.find(
			(row) => row.id === revisionId && row.gadgetId === gadget.id,
		);
		if (!revision) throw new RpcError("NOT_FOUND", "OS app revision not found");
		const files = state.gadgetCode[revision.id];
		if (!files) return { code: null };
		const filesSha256 = localFilesHash(files);
		return {
			manifest: revision.manifest,
			code: {
				revisionId: revision.id,
				revision: revision.revision,
				filesSha256,
				...(input.knownFilesSha256?.includes(filesSha256) ? {} : { files }),
				codeLength: Object.values(files).reduce(
					(sum, text) => sum + text.length,
					0,
				),
				createdAt: revision.createdAt,
			},
		};
	},
	"osWorkspaces/gadgets/archive": (input: {
		workspaceId: string;
		gadgetId: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		gadget.status = "archived";
		gadget.updatedAt = now();
		return { gadget };
	},
	"osWorkspaces/gadgets/restore": (input: {
		workspaceId: string;
		gadgetId: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		if (gadget.status === "archived") {
			gadget.status = "active";
			gadget.updatedAt = now();
		}
		return { gadget };
	},
	"osWorkspaces/gadgets/rename": (input: {
		workspaceId: string;
		gadgetId: string;
		name: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		gadget.name = input.name;
		gadget.updatedAt = now();
		return { gadget };
	},
	"osWorkspaces/gadgets/run": (input: {
		workspaceId: string;
		gadgetId: string;
		input?: OsGadgetExecution["input"];
		capabilities?: string[];
		tediId: string;
		approvalMode?: "policy" | "required";
		workItemId?: string;
		idempotencyKey?: string;
	}) => {
		const gadget = findGadget(input.workspaceId, input.gadgetId);
		const revision = latestRevision(
			state.gadgetRevisions.filter((row) => row.gadgetId === gadget.id),
		);
		const requested =
			input.capabilities ?? revision?.manifest.capabilities ?? [];
		const undeclared = requested.filter(
			(capability) => !revision?.manifest.capabilities.includes(capability),
		);
		const reasons = [
			...(gadget.status === "archived" ? ["gadget is archived"] : []),
			...(!revision ? ["gadget has no revision to run"] : []),
			...undeclared.map(
				(capability) => `capability is not declared: ${capability}`,
			),
		];
		const admitted = reasons.length === 0;
		const createdAt = now();
		const governed = admitted;
		const execution: OsGadgetExecution = {
			id: nextId(),
			organizationId: ORG_ID,
			workspaceId: input.workspaceId,
			gadgetId: gadget.id,
			revisionId: revision?.id ?? null,
			revision: revision?.revision ?? null,
			status: !admitted ? "denied" : governed ? "completed" : "running",
			grantedCapabilities: admitted ? requested : [],
			policyDecision: { allowed: admitted, reasons },
			input: input.input ?? null,
			output: governed
				? {
						ok: true,
						gadgetId: gadget.id,
						revision: revision?.revision ?? null,
					}
				: null,
			error: null,
			costs: governed ? { cpuMs: 32, inferenceMicros: 0 } : null,
			evidenceRefs: governed ? [`local://gadget-runs/${gadget.id}`] : null,
			lineage: {
				runId: governed ? nextId() : null,
				workflowInstanceId: governed ? nextId() : null,
				executionEpoch: 0,
				tediId: input.tediId,
				workItemId: input.workItemId ?? null,
				traceBundleId: governed ? `local-trace:${gadget.id}` : null,
				billingReservationId: governed ? nextId() : null,
				approvalRequestId: null,
				runtimeEnvironment: governed ? "development" : null,
				agentSessionId: null,
			},
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
			completedAt: governed ? createdAt : null,
		};
		state.executions.unshift(execution);
		return { execution };
	},
} satisfies Record<string, (input: never) => unknown>;
