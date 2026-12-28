import { describe, expect, it } from "vite-plus/test";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { WORKSPACE_VIEWER_HEADER } from "@tedix/auth/workspace-viewer-token";
import {
	clients,
	userContext,
	workspaceClient,
} from "../rpc/routers/__tests__/os-workspaces-clients";
import { mergeBlueprintApp } from "./os-blueprint-upgrade";

function app(client: string, server = "export default {};\n") {
	return OsAppDraftContentSchema.parse({
		manifest: { entry: "tedix:runtime/v1", config: { version: 1 } },
		files: { "client.js": client, "server.js": server },
	});
}

describe("mergeBlueprintApp", () => {
	it("keeps local changes when the release has no changes for this app", () => {
		const base = app("const label = 'original';\n");
		const current = app("const label = 'my label';\n");
		expect(mergeBlueprintApp(base, current, base)).toMatchObject({
			content: current,
			conflicts: [],
			changed: false,
		});
	});

	it("keeps both versions of an overlapping edit for review", () => {
		const result = mergeBlueprintApp(
			app("const label = 'original';\n"),
			app("const label = 'my label';\n"),
			app("const label = 'new label';\n"),
		);
		expect(result.conflicts).toEqual(["client.js"]);
		expect(result.content.files["client.js"]).toContain("my label");
		expect(result.content.files["client.js"]).toContain("new label");
		expect(result.changed).toBe(true);
	});
});

it("reviews, discards and accepts a single-app update without changing other apps", async () => {
	const { env, org1: os } = await clients();
	const { blueprint } = await os.blueprints.create({ name: "Planning" });
	const installed = app("const label = 'original';\nconst count = 1;\n");
	const personal = app("const label = 'mine';\nconst count = 1;\n");
	const release = app("const label = 'original';\nconst count = 2;\n");
	const untouched = { name: "Notes", ...installed };
	await os.blueprints.revise({
		blueprintId: blueprint.id,
		definition: { gadgets: [{ name: "Plan", ...installed }, untouched] },
	});
	await os.blueprints.publish({ blueprintId: blueprint.id });
	const { workspace, gadgets } = await os.blueprints.instantiate({
		blueprintId: blueprint.id,
		workspaceName: "Team planning",
	});
	const plan = gadgets.find(({ gadget }) => gadget.name === "Plan")!;
	const notes = gadgets.find(({ gadget }) => gadget.name === "Notes")!;
	const scope = { workspaceId: workspace.id, gadgetId: plan.gadget.id };
	const notesScope = { workspaceId: workspace.id, gadgetId: notes.gadget.id };
	const local = await os.gadgets.revise({
		...scope,
		...personal,
		expectedRevision: 1,
	});

	await os.blueprints.revise({
		blueprintId: blueprint.id,
		definition: { gadgets: [{ name: "Plan", ...release }, untouched] },
	});
	await os.blueprints.publish({ blueprintId: blueprint.id });

	expect(await os.collaboration.previewBlueprintAppUpdate(notesScope)).toEqual({
		status: "no_change",
	});
	const preview = await os.collaboration.previewBlueprintAppUpdate(scope);
	expect(preview).toMatchObject({ status: "ready", conflicts: [] });
	if (preview.status !== "ready") throw new Error("Expected an update");
	const updateInput = {
		...scope,
		releaseId: preview.releaseId,
		appRevisionId: preview.appRevisionId,
		mode: "merge" as const,
	};
	await expect(
		os.collaboration.createBlueprintAppUpdate({
			...updateInput,
			resolution: app("const label = '\uD83D';\n"),
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(
		(await os.collaboration.list({ workspaceId: workspace.id })).items,
	).toHaveLength(0);

	const result = await os.collaboration.createBlueprintAppUpdate(updateInput);
	expect(result).toMatchObject({
		status: "created",
		proposal: {
			status: "open",
			documentId: plan.gadget.id,
			baseRevisionId: local.revision.id,
			content: app("const label = 'mine';\nconst count = 2;\n"),
		},
	});
	if (result.status !== "created") throw new Error("Expected a draft");
	const discarded = await os.collaboration.reject({
		proposalId: result.proposal.id,
		expectedSequence: result.proposal.sequence,
		rationale: "Keep my current app",
	});
	expect(discarded.proposal.status).toBe("rejected");
	expect((await os.gadgets.getCode(scope)).code).toMatchObject({
		revisionId: local.revision.id,
		files: personal.files,
	});
	expect((await os.gadgets.getCode(notesScope)).code).toMatchObject({
		revisionId: notes.revision.id,
		files: installed.files,
	});
	const next = await os.collaboration.createBlueprintAppUpdate(updateInput);
	if (next.status !== "created") throw new Error("Expected a draft");
	const decision = {
		proposalId: next.proposal.id,
		expectedSequence: next.proposal.sequence,
		rationale: "Reviewed the update",
	};
	const chat = workspaceClient({
		context: userContext({
			env,
			headers: { [WORKSPACE_VIEWER_HEADER]: "chat-proof" },
		}),
	});
	await expect(chat.collaboration.accept(decision)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await os.collaboration.accept(decision);
	await expect(chat.collaboration.merge(decision)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await os.collaboration.merge(decision);
	expect((await os.gadgets.getCode(scope)).code?.files).toEqual(
		app("const label = 'mine';\nconst count = 2;\n").files,
	);
	expect((await os.gadgets.get(scope)).gadget.sourceBlueprintRevisionId).toBe(
		preview.releaseId,
	);
	expect(await os.collaboration.previewBlueprintAppUpdate(scope)).toEqual({
		status: "no_change",
	});
	expect(
		(await os.gadgets.get(notesScope)).gadget.sourceBlueprintRevisionId,
	).toBe(notes.gadget.sourceBlueprintRevisionId);
	expect(
		(await os.workspaces.get({ workspaceId: workspace.id })).workspace
			.sourceBlueprintRevisionId,
	).toBe(workspace.sourceBlueprintRevisionId);
});
