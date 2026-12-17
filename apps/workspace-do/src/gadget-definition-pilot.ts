import type { DbQueryClient } from "@tedix/db/query-client";
import {
	createOsGadget,
	getOsGadget,
} from "@tedix/db/queries/os-workspaces/gadgets";
import {
	createOsGadgetRevision,
	getOsGadgetCode,
	listOsGadgetRevisions,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import type {
	OsGadgetCodeRow,
	OsGadgetRevisionRow,
	OsGadgetRow,
} from "@tedix/db/schema/os-workspaces";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { WorkspaceScope } from "./env";

export const gadgetPilotKey = "gadget-definition-pilot/v1";

type CodePointer = Omit<OsGadgetCodeRow, "files" | "filesSha256"> & {
	filesSha256: string;
};

interface PilotApp {
	definition: OsGadgetRow;
	revisions: { revision: OsGadgetRevisionRow; code: CodePointer }[];
}

function bodyKey(scope: WorkspaceScope, code: CodePointer): string {
	const path = [
		scope.organizationId,
		scope.workspaceId,
		code.gadgetId,
		code.revisionId,
	]
		.map(encodeURIComponent)
		.join("/");
	return `workspace-gadget-pilot/v1/${path}/${code.filesSha256}.json`;
}

export function gadgetPilotBodyKeys(scope: WorkspaceScope, app: PilotApp) {
	return app.revisions.map(({ code }) => bodyKey(scope, code));
}

async function readSource(
	db: DbQueryClient,
	scope: WorkspaceScope,
	gadgetId: string,
) {
	const target = { organizationId: scope.organizationId, gadgetId };
	const definition = await getOsGadget(db, target);
	if (!definition || definition.workspaceId !== scope.workspaceId)
		throw new Error("Gadget pilot source is outside the reserved workspace");
	const revisions = await listOsGadgetRevisions(db, target, { limit: 3 });
	if (
		revisions.length !== 2 ||
		revisions[0]?.id !== definition.currentRevisionId ||
		revisions[0].revision !== 2 ||
		revisions[1]?.revision !== 1
	) {
		throw new Error(
			"Gadget pilot source is outside the expected revision fence",
		);
	}
	return {
		definition,
		revisions: await Promise.all(
			revisions.map(async (revision) => {
				const code = await getOsGadgetCode(db, {
					organizationId: scope.organizationId,
					revisionId: revision.id,
				});
				if (!code || code.gadgetId !== gadgetId)
					throw new Error("Gadget pilot source code is missing");
				const { files, ...metadata } = code;
				const digest = await sha256Hex(files);
				if (digest !== metadata.filesSha256)
					throw new Error("Gadget pilot source code digest differs");
				return { revision, code: { ...metadata, filesSha256: digest }, files };
			}),
		),
	};
}

async function copyBodies(
	bucket: R2Bucket,
	scope: WorkspaceScope,
	source: Awaited<ReturnType<typeof readSource>>,
) {
	for (const { code, files } of source.revisions) {
		await bucket.put(bodyKey(scope, code), files, {
			onlyIf: { etagDoesNotMatch: "*" },
			sha256: code.filesSha256,
		});
	}
}

export async function readGadgetPilot(
	storage: DurableObjectStorage,
	bucket: R2Bucket,
	scope: WorkspaceScope,
	gadgetId: string,
	revisionId?: string,
) {
	const app = await storage.get<PilotApp>(gadgetPilotKey);
	if (
		!app ||
		app.definition.organizationId !== scope.organizationId ||
		app.definition.workspaceId !== scope.workspaceId ||
		app.definition.id !== gadgetId
	)
		return undefined;
	const selected = app.revisions.find(
		({ revision }) =>
			revision.id === (revisionId ?? app.definition.currentRevisionId),
	);
	if (!selected) return undefined;

	const { revision, code } = selected;
	const stored = await bucket.get(bodyKey(scope, code));
	if (!stored) throw new Error("Gadget pilot code body is missing");
	const files = await stored.text();
	if ((await sha256Hex(files)) !== code.filesSha256)
		throw new Error("Gadget pilot code body failed digest verification");
	return { definition: app.definition, revision, code: { ...code, files } };
}

async function verifyReads(
	storage: DurableObjectStorage,
	bucket: R2Bucket,
	scope: WorkspaceScope,
	source: Awaited<ReturnType<typeof readSource>>,
) {
	const { definition } = source;
	for (const { revision, code, files } of source.revisions) {
		const actual = await readGadgetPilot(
			storage,
			bucket,
			scope,
			definition.id,
			revision.id === definition.currentRevisionId ? undefined : revision.id,
		);
		const expected = { definition, revision, code: { ...code, files } };
		if (JSON.stringify(actual) !== JSON.stringify(expected))
			throw new Error("Gadget pilot definition, revision or code differs");
	}
	const other = { ...scope, workspaceId: crypto.randomUUID() };
	const old = source.revisions[1]!.revision.id;
	if (await readGadgetPilot(storage, bucket, other, definition.id, old))
		throw new Error("Gadget pilot returned a revision for another workspace");
	if (
		await readGadgetPilot(
			storage,
			bucket,
			scope,
			definition.id,
			crypto.randomUUID(),
		)
	)
		throw new Error("Gadget pilot returned an unknown revision");
}

// Called only after the recovery drill reserves and creates its private fixture.
export async function prepareGadgetPilot(
	db: DbQueryClient,
	storage: DurableObjectStorage,
	bucket: R2Bucket,
	scope: WorkspaceScope,
	agentId: string,
): Promise<PilotApp> {
	const gadgetId = crypto.randomUUID();
	const createdBy = {
		createdByKind: "external_agent",
		createdById: agentId,
	} as const;
	await createOsGadget(db, {
		...scope,
		id: gadgetId,
		name: "Recovery pilot",
		...createdBy,
	});
	for (const expectedRevision of [0, 1]) {
		const client = `export default ${JSON.stringify(`Recovery – ${gadgetId} v${expectedRevision + 1}`)};\n`;
		const result = await createOsGadgetRevision(db, {
			id: crypto.randomUUID(),
			organizationId: scope.organizationId,
			gadgetId,
			expectedRevision,
			manifest: '{"entry":"tedix:runtime/v1","capabilities":[]}',
			code: {
				files: JSON.stringify({ "client.js": client }),
				codeLength: client.length,
			},
			...createdBy,
		});
		if (!result.ok)
			throw new Error(`Gadget pilot revision was refused: ${result.reason}`);
	}
	const source = await readSource(db, scope, gadgetId);
	await copyBodies(bucket, scope, source);
	const app = {
		definition: source.definition,
		revisions: source.revisions.map(({ revision, code }) => ({
			revision,
			code,
		})),
	};
	await storage.put(gadgetPilotKey, app);
	await verifyReads(storage, bucket, scope, source);
	return app;
}

export async function restoreGadgetPilot(
	db: DbQueryClient,
	storage: DurableObjectStorage,
	bucket: R2Bucket,
	scope: WorkspaceScope,
	gadgetId: string,
) {
	const source = await readSource(db, scope, gadgetId);
	const restored = await storage.get<PilotApp>(gadgetPilotKey);
	const expected = {
		definition: source.definition,
		revisions: source.revisions.map(({ revision, code }) => ({
			revision,
			code,
		})),
	};
	if (JSON.stringify(restored) !== JSON.stringify(expected))
		throw new Error("Gadget pilot metadata did not restore");
	await copyBodies(bucket, scope, source);
	await verifyReads(storage, bucket, scope, source);
}
