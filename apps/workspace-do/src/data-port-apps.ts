import { callFailureText, CallNotApplied, parseInput } from "./call-failure";
import type {
	AppOperations,
	ListAppOperations,
	RunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import {
	createOsGadget,
	deleteOsGadget,
	listOsGadgets,
} from "@tedix/db/queries/os-workspaces/gadgets";
import { createOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { setOsAppTriggerEnabled } from "@tedix/db/queries/os-workspaces/app-triggers";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	APP_RUNTIME_ENTRY,
	AllowAppReadInputSchema,
	AppRuntimeFilesSchema,
	AppRuntimeConfigSchema,
	AppRuntimeReadsSchema,
	appTriggerDefinition,
	type AllowAppReadInput,
	type AppRuntimeReads,
	RegisterAppScheduleInputSchema,
	type RegisterAppScheduleInput,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { appRuntimeCodeLength } from "@tedix/api-contract/utils/app-runtime";
import { z } from "zod";
import {
	ensureOsWorkspaceResource,
	findOsWorkspaceTenantResource,
} from "@tedix/db/queries/durable-sqlite/workspace-resources";
import { projectOsWorkspaceResource } from "@tedix/db/queries/os-workspaces/resources";
import type { CreateAppInput, CreatedApp } from "./data-port";
import { getAppCode } from "./data-port-app-queries";
import type { TenantDataPortDeps } from "./data-port-tenant";
import { locateOutput, canReadOutput } from "./data-port-outputs";
import { runActor } from "./data-port-actor";

export interface AppHost {
	deps: Pick<
		TenantDataPortDeps,
		| "actingUserId"
		| "actorKind"
		| "agentTurnId"
		| "appDraftStaged"
		| "appDraftTakenOver"
		| "assertWorkspaceAuthority"
		| "commitResource"
		| "conversationId"
		| "core"
		| "listAppOperations"
		| "organizationId"
		| "publishAppDraft"
		| "discardAppDraft"
		| "runAppOperation"
		| "tenant"
		| "validateAppSource"
		| "workspaceId"
	>;
	scope: Pick<TenantDataPortDeps, "organizationId" | "workspaceId">;
}

const APP_NAME_TAKEN = "An app with this name already exists in this workspace";

/** The same name and description limits the API applies to a new app. */
const CreateAppInputSchema = z
	.object({
		name: z.string().trim().min(1).max(120),
		description: z.string().max(2000).optional(),
		files: AppRuntimeFilesSchema,
		reads: AppRuntimeReadsSchema.optional(),
	})
	.strict();

function readableInputError(error: unknown): never {
	if (error instanceof z.ZodError)
		throw new CallNotApplied(
			error.issues
				.map((issue) =>
					issue.path.length
						? `${issue.path.join(".")}: ${issue.message}`
						: issue.message,
				)
				.join("; ")
				.slice(0, 2000),
		);
	throw error;
}

export async function listAppOperations(
	host: AppHost,
	input: ListAppOperations,
): Promise<AppOperations> {
	if (!host.deps.listAppOperations)
		throw new CallNotApplied(
			"App steps need a person's workspace conversation",
		);
	return host.deps.listAppOperations(input);
}

export async function runAppOperation(
	host: AppHost,
	input: RunAppOperation,
): Promise<{ result: unknown }> {
	if (!host.deps.runAppOperation)
		throw new CallNotApplied(
			"App steps need a person's workspace conversation",
		);
	return host.deps.runAppOperation(input);
}

async function checkedNewApp(host: AppHost, input: CreateAppInput) {
	let parsed: z.infer<typeof CreateAppInputSchema>;
	try {
		parsed = CreateAppInputSchema.parse(input);
	} catch (error) {
		readableInputError(error);
	}
	// A name is taken by an archived app too.
	const existing = await listOsGadgets(
		host.deps.core,
		host.deps.organizationId,
		{ workspaceId: host.deps.workspaceId, limit: 500 },
	);
	if (existing.some((app) => app.name === parsed.name))
		throw new CallNotApplied(APP_NAME_TAKEN);
	await host.deps.validateAppSource(parsed.files).catch((error: unknown) => {
		throw new CallNotApplied(callFailureText(error));
	});
	return { ...parsed, readable: await readableFiles(host, parsed.reads) };
}

/**
 * The files a `reads` map names. Each must be an active file of this
 * workspace that is not removed from its connections.
 */
async function readableFiles(host: AppHost, reads: AppRuntimeReads = {}) {
	const files = [];
	for (const [name, outputId] of Object.entries(reads)) {
		const located = await locateOutput(host, outputId);
		if (
			!located ||
			located.row.status !== "active" ||
			!canReadOutput(located.revision)
		)
			throw new CallNotApplied(
				`reads.${name}: no file with this id in this workspace; list files with env.outputs.list()`,
			);
		const resource = await findOsWorkspaceTenantResource(host.deps.tenant, {
			...host.scope,
			providerId: "tedix",
			resourceType: "output",
			providerResourceId: outputId,
		});
		if (resource && (resource.status !== "active" || !resource.slot))
			throw new CallNotApplied(
				`reads.${name}: "${located.row.title}" was removed from this workspace's connections; a person can add it back`,
			);
		files.push({ name, output: located.row, slot: resource?.slot ?? null });
	}
	return files;
}

export async function readableFileTitles(
	host: AppHost,
	reads: unknown,
): Promise<string[]> {
	const parsed = AppRuntimeReadsSchema.safeParse(reads ?? {});
	if (!parsed.success) return [];
	const files = await readableFiles(host, parsed.data);
	return [...new Set(files.map((file) => file.output.title))];
}

/**
 * Gives each file the workspace connection apps read files through, the
 * same row a file's editor uses, and returns what the manifest needs: one
 * read-only grant per file and the slot behind each name. The app's reads
 * are then checked like any app's: grant, role and the reader's own access.
 */
async function bindReads(
	host: AppHost,
	files: Awaited<ReturnType<typeof readableFiles>>,
	actorId: string,
) {
	const slots: Record<string, string> = {};
	for (const { name, output, slot: bound } of files) {
		let slot = bound;
		if (!slot) {
			const now = new Date().toISOString();
			const key = {
				...host.scope,
				providerId: "tedix",
				resourceType: "output",
				providerResourceId: output.id,
			};
			slot = await host.deps.commitResource(async () => {
				await ensureOsWorkspaceResource(host.deps.tenant, {
					...key,
					id: crypto.randomUUID(),
					slot: `file_${output.id.replaceAll("-", "")}`,
					connectionScope: "tenant",
					name: output.title.slice(0, 200),
					metadata: JSON.stringify({ kind: output.kind }),
					status: "active",
					createdByKind: host.deps.actorKind,
					createdById: actorId,
					createdAt: now,
					updatedAt: now,
				});
				const row = await findOsWorkspaceTenantResource(host.deps.tenant, key);
				if (row?.status !== "active" || !row.slot)
					throw new Error(
						`"${output.title}" could not be connected to the app`,
					);
				// List screens read the shared copy of the row.
				await projectOsWorkspaceResource(host.deps.core, row);
				return row.slot;
			});
		}
		slots[name] = slot;
	}
	return {
		slots,
		grants: [...new Set(Object.values(slots))].map((slot) => ({
			slot,
			operations: ["outputs.read"],
		})),
	};
}

export async function checkNewApp(
	host: AppHost,
	input: CreateAppInput,
): Promise<void> {
	await checkedNewApp(host, input);
}

export async function createApp(
	host: AppHost,
	input: CreateAppInput & { actorId: string },
): Promise<CreatedApp> {
	const { actorId, ...request } = input;
	if (typeof actorId !== "string" || !actorId)
		throw new CallNotApplied("A new app needs the actor who creates it");
	const parsed = await checkedNewApp(host, request);
	const reads = await bindReads(host, parsed.readable, actorId);
	const id = crypto.randomUUID();
	const revisionId = crypto.randomUUID();
	const now = new Date().toISOString();
	const scope = { organizationId: host.deps.organizationId, gadgetId: id };
	try {
		await createOsGadget(host.deps.core, {
			id,
			organizationId: host.deps.organizationId,
			workspaceId: host.deps.workspaceId,
			name: parsed.name,
			description: parsed.description ?? null,
			status: "active",
			currentRevisionId: null,
			createdByKind: host.deps.actorKind,
			createdById: actorId,
			createdAt: now,
			updatedAt: now,
		});
	} catch (error) {
		for (let cause = error; cause instanceof Error; cause = cause.cause)
			if (/unique constraint/i.test(cause.message))
				throw new CallNotApplied(APP_NAME_TAKEN);
		throw error;
	}
	// The app and its first revision belong together: an app whose code
	// could not be saved is removed again.
	const saved = await createOsGadgetRevision(host.deps.core, {
		id: revisionId,
		organizationId: host.deps.organizationId,
		gadgetId: id,
		// A new app reads and writes its own storage, and reads only the
		// workspace files the person approved with it.
		manifest: JSON.stringify({
			entry: APP_RUNTIME_ENTRY,
			capabilities: [],
			config: reads.grants.length
				? { version: 1, settings: { reads: reads.slots } }
				: { version: 1 },
			...(reads.grants.length ? { resourceGrants: reads.grants } : {}),
		}),
		createdByKind: host.deps.actorKind,
		createdById: actorId,
		expectedRevision: 0,
		code: {
			files: JSON.stringify(parsed.files),
			codeLength: appRuntimeCodeLength(parsed.files),
		},
	}).catch(async (error: unknown) => {
		await deleteOsGadget(host.deps.core, scope).catch(() => false);
		throw error;
	});
	if (!saved.ok) {
		await deleteOsGadget(host.deps.core, scope).catch(() => false);
		throw new Error("The new app's first revision could not be saved");
	}
	return {
		id,
		name: parsed.name,
		revision: saved.revision.revision,
		revisionId,
	};
}

export async function allowAppRead(
	host: AppHost,
	input: AllowAppReadInput & { actorId: string },
) {
	const { actorId, ...request } = input;
	let parsed: AllowAppReadInput;
	try {
		parsed = AllowAppReadInputSchema.parse(request);
	} catch (error) {
		readableInputError(error);
	}
	const current = await getAppCode(host, { appId: parsed.appId });
	if (current.proposalId || current.revisionId !== parsed.expectedRevisionId)
		throw new CallNotApplied(
			"The app changed. Finish its pending edits and read the current source first.",
		);
	const reads = await bindReads(
		host,
		await readableFiles(host, parsed.reads),
		actorId,
	);
	const config = AppRuntimeConfigSchema.parse(
		current.manifest.config ?? { version: 1 },
	);
	const named = config.settings?.reads;
	const kept = current.manifest.resourceGrants ?? [];
	const manifest = OsGadgetManifestSchema.parse({
		...current.manifest,
		config: {
			...config,
			settings: {
				...config.settings,
				reads: {
					...(named && typeof named === "object" && !Array.isArray(named)
						? named
						: {}),
					...reads.slots,
				},
			},
		},
		// A slot the app already holds keeps what it was granted.
		resourceGrants: [
			...kept,
			...reads.grants.filter(
				(grant) => !kept.some((held) => held.slot === grant.slot),
			),
		],
	});
	const revisionId = crypto.randomUUID();
	const saved = await createOsGadgetRevision(host.deps.core, {
		id: revisionId,
		organizationId: host.deps.organizationId,
		gadgetId: current.id,
		manifest: JSON.stringify(manifest),
		expectedRevision: current.revision,
		createdByKind: host.deps.actorKind,
		createdById: actorId,
		code: {
			files: JSON.stringify(current.files),
			codeLength: appRuntimeCodeLength(current.files),
		},
	});
	if (!saved.ok)
		throw new CallNotApplied(
			"The app changed. Read the current source and try again.",
		);
	return {
		id: current.id,
		name: current.name,
		revision: saved.revision.revision,
		revisionId,
	};
}

export async function registerAppSchedule(
	host: AppHost,
	input: RegisterAppScheduleInput & { actorId: string },
) {
	await runActor(host);
	const parsed = parseInput(RegisterAppScheduleInputSchema, {
		appId: input.appId,
		expectedRevisionId: input.expectedRevisionId,
		schedule: input.schedule,
	});
	const current = await getAppCode(host, { appId: parsed.appId });
	if (current.proposalId || current.revisionId !== parsed.expectedRevisionId)
		throw new CallNotApplied(
			"The app changed. Finish its pending edits and read the current source first.",
		);
	const config = AppRuntimeConfigSchema.parse(current.manifest.config);
	if (config.triggers?.some((trigger) => trigger.id === parsed.schedule.id))
		throw new CallNotApplied(
			"This automatic run already exists. Choose a new name.",
		);
	const manifest = OsGadgetManifestSchema.parse({
		...current.manifest,
		config: {
			...config,
			triggers: [...(config.triggers ?? []), parsed.schedule],
		},
	});
	const switched = await setOsAppTriggerEnabled(host.deps.core, {
		...host.scope,
		gadgetId: current.id,
		revisionId: current.revisionId,
		triggerId: parsed.schedule.id,
		enabled: false,
		definition: appTriggerDefinition(parsed.schedule),
	});
	if (!switched)
		throw new CallNotApplied(
			"The app changed. Read the current source and try again.",
		);
	const saved = await createOsGadgetRevision(host.deps.core, {
		id: crypto.randomUUID(),
		organizationId: host.deps.organizationId,
		gadgetId: current.id,
		manifest: JSON.stringify(manifest),
		expectedRevision: current.revision,
		createdByKind: host.deps.actorKind,
		createdById: input.actorId,
		code: {
			files: JSON.stringify(current.files),
			codeLength: appRuntimeCodeLength(current.files),
		},
	});
	if (!saved.ok)
		throw new CallNotApplied(
			"The app changed. Read the current source and try again.",
		);
	return {
		gadgetId: current.id,
		triggerId: parsed.schedule.id,
		name: current.name,
	};
}
