import type { OsBlueprintRequirements } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintResourceBinding } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { DbClient } from "@tedix/db/client";
import { resolveConnectionAvailability } from "./connection-availability";
import type { Decision } from "./os-blueprint-preflight";

/**
 * Layout and output declarations are checked against the SAME revision that
 * declares them: a placement or a producing gadget that the revision does not
 * declare is an internally inconsistent pin, not a tenant-state problem.
 */
export function resolveLayoutDecisions(input: {
	definition: OsBlueprintDefinition;
	requirements: OsBlueprintRequirements;
}): Decision[] {
	const layout = input.requirements.layout;
	if (!layout) return [];
	const declared = new Set(input.definition.gadgets.map(({ name }) => name));
	const occupied = new Map<string, string>();
	const problems: string[] = [];
	for (const placement of layout.placements) {
		if (!declared.has(placement.gadget)) {
			problems.push(
				`placement references gadget "${placement.gadget}", which this revision does not declare`,
			);
			continue;
		}
		if (placement.column + placement.width - 1 > layout.columns) {
			problems.push(
				`gadget "${placement.gadget}" overflows the ${layout.columns}-column grid`,
			);
			continue;
		}
		for (
			let row = placement.row;
			row < placement.row + placement.height;
			row++
		) {
			for (
				let column = placement.column;
				column < placement.column + placement.width;
				column++
			) {
				const cell = `${column}:${row}`;
				const holder = occupied.get(cell);
				if (holder) {
					problems.push(
						`gadgets "${holder}" and "${placement.gadget}" overlap at column ${column}, row ${row}`,
					);
				} else {
					occupied.set(cell, placement.gadget);
				}
			}
		}
	}
	if (problems.length > 0) {
		return [
			{
				kind: "layout",
				subject: "layout",
				verdict: "incompatible",
				reason: `the declared layout does not fit the declared apps: ${problems.join("; ")}`,
				resolvedPin: null,
			},
		];
	}
	return [
		{
			kind: "layout",
			subject: "layout",
			verdict: "allowed",
			reason: `${layout.placements.length} placement(s) fit the ${layout.columns}-column grid and name only apps this revision declares`,
			resolvedPin: null,
		},
	];
}

export function resolveOutputDecisions(input: {
	definition: OsBlueprintDefinition;
	requirements: OsBlueprintRequirements;
}): Decision[] {
	const declared = new Set(input.definition.gadgets.map(({ name }) => name));
	return input.requirements.outputs.map((output) =>
		declared.has(output.gadget)
			? {
					kind: "output" as const,
					subject: output.title,
					verdict: "allowed" as const,
					reason: `declared ${output.kind} produced by gadget "${output.gadget}", which this revision declares`,
					resolvedPin: null,
				}
			: {
					kind: "output" as const,
					subject: output.title,
					verdict: "incompatible" as const,
					reason: `output "${output.title}" names producing gadget "${output.gadget}", which this revision does not declare`,
					resolvedPin: null,
				},
	);
}

export async function resolveConnectionDecisions(input: {
	db: DbClient;
	env: CloudflareEnv;
	organizationId: string;
	ownerUserId: string | null;
	requirements: OsBlueprintRequirements;
}): Promise<Decision[]> {
	const decisions: Decision[] = [];
	const requirements = [
		...input.requirements.connections,
		...(input.requirements.resources ?? [])
			.filter(
				(resource) =>
					resource.providerId !== "tedix" ||
					resource.tokenScope !== "tenant" ||
					resource.scopes.length !== 0,
			)
			.map((resource) => ({
				providerId: resource.providerId,
				tokenScope: resource.tokenScope,
				scopes: resource.scopes,
			})),
	].filter(
		(requirement, index, all) =>
			all.findIndex(
				(candidate) =>
					candidate.providerId === requirement.providerId &&
					candidate.tokenScope === requirement.tokenScope &&
					JSON.stringify(candidate.scopes) ===
						JSON.stringify(requirement.scopes),
			) === index,
	);
	for (const requirement of requirements) {
		const availability = await resolveConnectionAvailability({
			db: input.db,
			env: input.env,
			organizationId: input.organizationId,
			ownerUserId: input.ownerUserId,
			providerId: requirement.providerId,
			tokenScope: requirement.tokenScope,
			scopes: requirement.scopes,
		});
		decisions.push({
			kind: "connection",
			subject: requirement.providerId,
			verdict: availability.connected
				? "allowed"
				: availability.cause === "no_token"
					? "consent_required"
					: "missing",
			reason:
				availability.cause === "no_token"
					? `${availability.reason}; a user-present Descope Adaptive Connect consent is required to create one`
					: availability.reason,
			resolvedPin: null,
		});
	}
	return decisions;
}

export function resolveResourceDecisions(input: {
	requirements: OsBlueprintRequirements;
	bindings: OsBlueprintResourceBinding[];
}): Decision[] {
	const bindings = new Map(
		input.bindings.map((binding) => [binding.slot, binding]),
	);
	return (input.requirements.resources ?? []).map((requirement) => {
		const binding = bindings.get(requirement.slot);
		const subject = `${requirement.slot}:${requirement.providerId}:${requirement.resourceType}`;
		if (!binding) {
			return {
				kind: "workspace_resource" as const,
				subject,
				verdict: "missing" as const,
				reason: `select a ${requirement.label} for resource slot ${requirement.slot}`,
				resolvedPin: null,
			};
		}
		const selected = binding.selection;
		const scopeAllowed =
			requirement.tokenScope === "either" ||
			selected.connectionScope === requirement.tokenScope;
		const scopesAllowed = requirement.scopes.every((scope) =>
			selected.requiredScopes.includes(scope),
		);
		if (
			selected.providerId !== requirement.providerId ||
			selected.resourceType !== requirement.resourceType ||
			!scopeAllowed ||
			!scopesAllowed
		) {
			return {
				kind: "workspace_resource" as const,
				subject,
				verdict: "denied" as const,
				reason: `the selection for ${requirement.slot} does not satisfy its provider, resource type, scope, and grant requirements`,
				resolvedPin: null,
			};
		}
		return {
			kind: "workspace_resource" as const,
			subject,
			verdict: "allowed" as const,
			reason: `${selected.name} is selected for resource slot ${requirement.slot}`,
			resolvedPin: null,
		};
	});
}
