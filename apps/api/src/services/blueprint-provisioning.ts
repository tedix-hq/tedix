import {
	appRuntimeCodeLength,
	isAppRuntimeManifest,
} from "@tedix/api-contract/utils/app-runtime";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { BlueprintApplyReceipt } from "@tedix/api-contract/schemas/blueprint-provisioning";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { BlueprintProvisioningRows } from "@tedix/db/queries/os-workspaces/provisioning";
import type { InstantiateOsBlueprintParams } from "@tedix/db/queries/os-workspaces/instantiate";
import { canonicalDigest } from "../lib/blueprint-digest";
import { buildBlueprintOutputRows } from "./blueprint-outputs";
import {
	blueprintInstanceId,
	resolveBlueprintDefinition,
	validateBlueprintParameters,
} from "./blueprint-plan-helpers";

export { BlueprintPlanValidationError } from "./blueprint-plan-helpers";

interface BlueprintPlanInput {
	organizationId: string;
	blueprintId: string;
	revisionId: string;
	instanceKey: string;
	workspaceName: string;
	parameters: Record<string, JsonValue>;
	definition: OsBlueprintDefinition;
}

export async function planBlueprintApply(input: BlueprintPlanInput) {
	const declared = validateBlueprintParameters(
		input.definition.provisioning,
		input.parameters,
	);
	const prefix = [input.organizationId, input.blueprintId, input.instanceKey];
	const workspaceId = await blueprintInstanceId([...prefix, "workspace"]);
	const projectId = declared.project
		? await blueprintInstanceId([...prefix, "project", declared.project.key])
		: undefined;
	const definition = resolveBlueprintDefinition(
		input.definition,
		input.parameters,
		{ workspaceId, projectId },
	);
	const { provisioning } = definition;
	const planSha256 = await canonicalDigest({
		revisionId: input.revisionId,
		workspaceName: input.workspaceName,
		definition,
		parameters: input.parameters,
	});
	const resources: BlueprintApplyReceipt["resources"] = [];
	async function add(
		kind: BlueprintApplyReceipt["resources"][number]["kind"],
		key: string,
	) {
		resources.push({
			kind,
			key,
			id: await blueprintInstanceId([...prefix, kind, key]),
		});
	}
	if (provisioning.project) await add("project", provisioning.project.key);
	for (const row of provisioning.milestones) await add("milestone", row.key);
	for (const row of provisioning.workItems) {
		await add("work_item", row.key);
		for (const dependency of row.dependsOn)
			await add("dependency", `${row.key}:${dependency}`);
	}
	for (const row of provisioning.documents) await add("document", row.key);
	for (const row of provisioning.schedules) await add("schedule", row.key);
	for (const row of definition.gadgets) await add("app", row.name);
	const receipt: BlueprintApplyReceipt = {
		workspaceId,
		revisionId: input.revisionId,
		instanceKey: input.instanceKey,
		planSha256,
		replayed: false,
		resources,
	};
	return { definition, receipt };
}
export type BlueprintApplyPlan = Awaited<ReturnType<typeof planBlueprintApply>>;

/** Preview and apply share this plan; only audit timestamps and creators are added here. */
export async function buildBlueprintApplyRows(
	plan: BlueprintApplyPlan,
	base: {
		organizationId: string;
		blueprintId: string;
		revision: number;
		workspaceName: string;
		createdByKind: "user" | "tedi" | "external_agent" | "service";
		createdById: string;
		now: string;
		preflight: string;
	},
): Promise<InstantiateOsBlueprintParams> {
	const { receipt, definition } = plan;
	const p = definition.provisioning;
	const { workspaceId, revisionId } = receipt;
	const id = (
		kind: BlueprintApplyReceipt["resources"][number]["kind"],
		key: string,
	) => {
		const row = receipt.resources.find(
			(row) => row.kind === kind && row.key === key,
		);
		if (!row) throw new Error(`Missing planned ${kind}: ${key}`);
		return row.id;
	};
	const creator = {
		organizationId: base.organizationId,
		createdByKind: base.createdByKind,
		createdById: base.createdById,
		createdAt: base.now,
	};
	const provenance = (key: string) => ({
		blueprintRevisionId: revisionId,
		blueprintInstanceKey: receipt.instanceKey,
		templateKey: key,
	});
	const rows: BlueprintProvisioningRows = {
		projects: [],
		epics: [],
		items: [],
		relations: [],
		epicItems: [],
		outputs: [],
		outputRevisions: [],
		projectLinks: [],
		schedules: [],
	};
	const params: InstantiateOsBlueprintParams = {
		workspace: {
			...creator,
			id: workspaceId,
			name: base.workspaceName,
			status: "active",
			sourceBlueprintId: base.blueprintId,
			sourceBlueprintRevisionId: revisionId,
			sourceBlueprintRevisionNumber: base.revision,
			instantiationPreflight: base.preflight,
			updatedAt: base.now,
		},
		gadgets: [],
		revisions: [],
		code: [],
		resources: [],
		provisioning: rows,
	};
	const projectId = p.project ? id("project", p.project.key) : null;
	if (p.project && projectId) {
		rows.projects.push({
			id: projectId,
			orgId: base.organizationId,
			key: `${p.project.key.slice(0, 7)}-${projectId.replaceAll("-", "")}`,
			name: p.project.name,
			description: p.project.description,
			targetDate:
				typeof p.project.targetAt === "string" ? p.project.targetAt : undefined,
			metadata: provenance(p.project.key),
			createdAt: base.now,
			updatedAt: base.now,
		});
		rows.projectLinks.push({
			...creator,
			id: await blueprintInstanceId([workspaceId, "project-link"]),
			workspaceId,
			projectId,
			updatedAt: base.now,
		});
	}
	// A Blueprint milestone installs as an epic: the dated checkpoint for its tasks.
	for (const milestone of p.milestones)
		rows.epics.push({
			id: id("milestone", milestone.key),
			orgId: base.organizationId,
			projectId: projectId!,
			title: milestone.title,
			description: milestone.description,
			kind: "other",
			stage: "planning",
			accountableOwnerType: "system",
			accountableOwnerId: "tedix",
			openedAt: base.now,
			targetResolutionAt:
				typeof milestone.targetAt === "string" ? milestone.targetAt : undefined,
			metadata: provenance(milestone.key),
			createdAt: base.now,
		});
	for (const item of p.workItems) {
		const workItemId = id("work_item", item.key);
		rows.items.push({
			id: workItemId,
			orgId: base.organizationId,
			projectId,
			title: item.title,
			description: item.description,
			disposition: "proposed",
			admissionSpecRevision: crypto.randomUUID(),
			workKind: item.workKind,
			riskLevel: item.riskLevel,
			acceptanceContract: { version: 1, doneLooksLike: item.doneWhen },
			provenance: provenance(item.key),
			metadata: {
				...provenance(item.key),
				suggestedOwners: item.suggestedOwners,
			},
			createdAt: base.now,
		});
		for (const dependency of item.dependsOn)
			rows.relations.push({
				id: id("dependency", `${item.key}:${dependency}`),
				orgId: base.organizationId,
				fromWorkItemId: id("work_item", dependency),
				toWorkItemId: workItemId,
				relationType: "blocks",
				metadata: provenance(`${item.key}:${dependency}`),
				createdAt: base.now,
			});
		if (item.milestone)
			rows.epicItems.push({
				id: await blueprintInstanceId([workItemId, "epic", item.milestone]),
				orgId: base.organizationId,
				caseId: id("milestone", item.milestone),
				workItemId,
				discoveredAt: base.now,
			});
	}
	for (const doc of p.documents) {
		const outputId = id("document", doc.key),
			outputRevisionId = await blueprintInstanceId([outputId, "revision", "1"]);
		rows.outputs.push({
			...creator,
			id: outputId,
			workspaceId,
			kind: "document",
			title: doc.title,
			currentRevisionId: outputRevisionId,
			updatedAt: base.now,
		});
		rows.outputRevisions.push({
			...creator,
			id: outputRevisionId,
			outputId,
			revision: 1,
			content: JSON.stringify({
				kind: "document",
				blocks: [{ type: "paragraph", text: doc.text }],
			}),
			note: `Blueprint template: ${doc.key}`,
		});
	}
	for (const app of definition.gadgets) {
		const gadgetId = id("app", app.name),
			appRevisionId = await blueprintInstanceId([gadgetId, "revision", "1"]);
		if (isAppRuntimeManifest(app.manifest)) {
			if (!app.files)
				throw new Error(`Runtime app ${app.name} has no source files`);
			params.code!.push({
				organizationId: base.organizationId,
				gadgetId,
				revisionId: appRevisionId,
				files: JSON.stringify(app.files),
				codeLength: appRuntimeCodeLength(app.files),
				createdAt: base.now,
			});
		}
		params.gadgets.push({
			...creator,
			id: gadgetId,
			workspaceId,
			name: app.name,
			currentRevisionId: appRevisionId,
			sourceBlueprintRevisionId: revisionId,
			updatedAt: base.now,
		});
		params.revisions.push({
			...creator,
			id: appRevisionId,
			gadgetId,
			revision: 1,
			manifest: JSON.stringify(app.manifest),
		});
	}
	for (const schedule of p.schedules)
		params.resources!.push({
			...creator,
			id: id("schedule", schedule.key),
			workspaceId,
			slot: `blueprint-schedule:${schedule.key}`,
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "schedule_definition",
			providerResourceId: schedule.skillId ?? id("schedule", schedule.key),
			name: schedule.name,
			metadata: JSON.stringify({
				...schedule,
				...provenance(schedule.key),
				runtimeStatus: schedule.skillId ? "bound" : "unbound",
			}),
			updatedAt: base.now,
		});
	params.resources!.push({
		...creator,
		id: await blueprintInstanceId([workspaceId, "receipt"]),
		workspaceId,
		slot: "blueprint-apply-receipt",
		providerId: "tedix",
		connectionScope: "tenant",
		resourceType: "blueprint_apply",
		providerResourceId: workspaceId,
		name: "Blueprint apply receipt",
		metadata: JSON.stringify(receipt),
		updatedAt: base.now,
	});
	const outputs = await buildBlueprintOutputRows(
		definition,
		params.workspace,
		params.gadgets,
	);
	params.outputs = outputs.outputs;
	params.outputRevisions = outputs.outputRevisions;
	params.resources!.push(...outputs.resources);
	return params;
}
