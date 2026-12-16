import {
	CapabilityCoverageResultSchema as coverageSchema,
	CapabilityTreeResultSchema as treeSchema,
	UnmappedCapabilityEntitiesResultSchema as unmappedSchema,
} from "@tedix/api-contract/contracts/capabilities";
import type * as z from "zod";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import { errorText } from "./format-trace-inspect";
import { parseServerResponse } from "./server-response";
import { stripControlChars } from "./terminal";
import type { NativeToolContext } from "./work";
import { callConfiguredNativeTool } from "./work-native";

export function capabilitiesUsage(): string {
	return `tedix capabilities coverage [--json]
tedix capabilities unmapped [--json]
tedix capabilities tree [--json]

coverage counts linked skills, tedis, objectives and apps for each capability.
unmapped lists unlinked organization skills and active objectives.
tree prints the organization's capability hierarchy.`;
}

interface CapabilitiesCommandContext extends NativeToolContext {
	json: boolean;
	positionals: string[];
}

async function call<T>(
	ctx: NativeToolContext,
	tool: string,
	schema: z.ZodType<T>,
): Promise<T> {
	const callable = `mcp.${tool}`;
	const raw = await callConfiguredNativeTool(ctx, callable, {});
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return parseServerResponse(
		schema,
		normalized.value,
		`The ${callable} response`,
	);
}

function oneLine(text: string): string {
	return stripControlChars(text).replace(/\s+/g, " ").trim();
}

function formatCoverage({
	capabilities,
	totals,
}: z.infer<typeof coverageSchema>): string[] {
	const nameWidth = capabilities.reduce(
		(width, row) => Math.max(width, oneLine(row.name).length),
		"Capability".length,
	);
	return [
		`${"Capability".padEnd(nameWidth)}  Skills  Tedis  Objectives  Apps`,
		...capabilities.map((row) =>
			[
				oneLine(row.name).padEnd(nameWidth),
				String(row.linkedSkillCount).padStart(6),
				String(row.linkedTediCount).padStart(5),
				String(row.linkedObjectiveCount).padStart(10),
				String(row.linkedAppCount).padStart(4),
			].join("  "),
		),
		`Totals: ${totals.capabilityCount} capabilities, ${totals.mappedSkillCount} mapped skills, ${totals.mappedTediCount} mapped tedis, ${totals.mappedObjectiveCount} mapped objectives, ${totals.mappedAppCount} mapped apps`,
	];
}

function formatUnmapped({
	skills,
	objectives,
	totals,
}: z.infer<typeof unmappedSchema>): string[] {
	return [
		`Unmapped skills: ${totals.unmappedSkillCount} listed / ${totals.skillTotal} total skills`,
		...skills.map((skill) => `  ${oneLine(skill.title)}  ${oneLine(skill.id)}`),
		`Unmapped objectives: ${totals.unmappedObjectiveCount} listed / ${totals.objectiveTotal} total objectives`,
		...objectives.map(
			(objective) => `  ${oneLine(objective.title)}  ${oneLine(objective.id)}`,
		),
	];
}

function formatTree(
	nodes: ReadonlyArray<{ name: string; children?: typeof nodes }>,
	depth = 0,
): string[] {
	return nodes.flatMap((node) => [
		`${"  ".repeat(depth)}${oneLine(node.name)}`,
		...formatTree(node.children ?? [], depth + 1),
	]);
}

export async function runCapabilitiesCommand(
	ctx: CapabilitiesCommandContext,
): Promise<number> {
	const [verb, ...args] = ctx.positionals;
	try {
		if (args.length) throw new Error(capabilitiesUsage());
		if (verb === "coverage") {
			const result = await call(ctx, "get_capability_coverage", coverageSchema);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else console.log(formatCoverage(result).join("\n"));
		} else if (verb === "unmapped") {
			const result = await call(
				ctx,
				"list_unmapped_capability_entities",
				unmappedSchema,
			);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else console.log(formatUnmapped(result).join("\n"));
		} else if (verb === "tree") {
			const result = await call(ctx, "get_capability_tree", treeSchema);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else
				console.log(formatTree(result.roots).join("\n") || "No capabilities.");
		} else {
			throw new Error(capabilitiesUsage());
		}
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 2;
	}
}
