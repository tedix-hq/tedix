import { BlueprintProvisioningSchema } from "@tedix/api-contract/schemas/blueprint-provisioning";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	OsBlueprintDefinitionSchema,
	type OsBlueprintDefinition,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { canonicalDigest } from "../lib/blueprint-digest";

export class BlueprintPlanValidationError extends Error {}

/** UUID-shaped deterministic identities, scoped to tenant, blueprint and instance. */
export async function blueprintInstanceId(parts: string[]): Promise<string> {
	const digest = await canonicalDigest(parts);
	return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function substitute(
	value: unknown,
	parameters: Record<string, JsonValue>,
): unknown {
	if (typeof value === "string")
		return value.replace(
			/\{\{([A-Za-z][A-Za-z0-9_-]*)\}\}/g,
			(_, name: string) => {
				if (!Object.hasOwn(parameters, name))
					throw new BlueprintPlanValidationError(
						`Missing blueprint parameter: ${name}`,
					);
				const replacement = parameters[name];
				return typeof replacement === "string"
					? replacement
					: JSON.stringify(replacement);
			},
		);
	if (Array.isArray(value))
		return value.map((item) => substitute(item, parameters));
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, nested]) => [
				key,
				substitute(nested, parameters),
			]),
		);
	return value;
}

export function validateBlueprintParameters(
	declared: OsBlueprintDefinition["provisioning"],
	parameters: Record<string, JsonValue>,
) {
	if (!declared)
		throw new BlueprintPlanValidationError(
			"Blueprint has no structured provisioning declaration",
		);
	for (const [name, spec] of Object.entries(declared.parameters)) {
		const value = parameters[name];
		if (value === undefined) {
			if (spec.required)
				throw new BlueprintPlanValidationError(
					`Missing blueprint parameter: ${name}`,
				);
			continue;
		}
		const type = Array.isArray(value)
			? "array"
			: value === null
				? "null"
				: typeof value;
		if (type !== spec.type)
			throw new BlueprintPlanValidationError(
				`Blueprint parameter ${name} must be ${spec.type}`,
			);
		if (typeof value === "string" && !value.trim())
			throw new BlueprintPlanValidationError(
				`Blueprint parameter ${name} must not be empty`,
			);
	}
	for (const name of Object.keys(parameters))
		if (!Object.hasOwn(declared.parameters, name))
			throw new BlueprintPlanValidationError(
				`Unknown blueprint parameter: ${name}`,
			);
	return declared;
}

export function resolveBlueprintDefinition(
	template: OsBlueprintDefinition,
	parameters: Record<string, JsonValue>,
	{ workspaceId, projectId }: { workspaceId: string; projectId?: string },
) {
	const bound = {
		...parameters,
		workspaceId,
		...(projectId ? { projectId } : {}),
	};
	const definition = OsBlueprintDefinitionSchema.parse(
		substitute(template, bound),
	);
	const provisioning = BlueprintProvisioningSchema.parse(
		definition.provisioning,
	);
	for (const row of [provisioning.project, ...provisioning.milestones]) {
		if (!row || !row.targetAt || typeof row.targetAt === "string") continue;
		const source = parameters[row.targetAt.parameter];
		if (
			typeof source !== "string" ||
			!/T.*(?:Z|[+-]\d\d:\d\d)$/.test(source) ||
			!Number.isFinite(Date.parse(source))
		)
			throw new BlueprintPlanValidationError(
				`Invalid date parameter: ${row.targetAt.parameter}`,
			);
		const target = new Date(
			Date.parse(source) + row.targetAt.offsetMinutes * 60_000,
		);
		if (!Number.isFinite(target.getTime()))
			throw new BlueprintPlanValidationError(
				`Invalid date parameter: ${row.targetAt.parameter}`,
			);
		row.targetAt = target.toISOString();
	}
	for (const date of [
		provisioning.project?.targetAt,
		...provisioning.milestones.map((row) => row.targetAt),
	]) {
		if (
			typeof date === "string" &&
			(!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(date) ||
				!Number.isFinite(Date.parse(date)))
		)
			throw new BlueprintPlanValidationError(
				`Blueprint target must be a timezone-aware date: ${date}`,
			);
	}
	for (const schedule of provisioning.schedules) {
		try {
			nextSkillScheduleFireAt(schedule.cron, Date.now());
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			throw new BlueprintPlanValidationError(error.message, { cause: error });
		}
		if (schedule.enabled && !schedule.skillId)
			throw new BlueprintPlanValidationError(
				`Enabled schedule ${schedule.key} requires a governed executable skill binding`,
			);
	}
	const names = definition.gadgets.map((app) => app.name);
	if (new Set(names).size !== names.length)
		throw new BlueprintPlanValidationError(
			"Blueprint app names must be unique",
		);
	return { ...definition, provisioning };
}
