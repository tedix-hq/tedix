import { createInterface } from "node:readline/promises";
import * as z from "zod";
import {
	ApplyRoleTemplateSummarySchema,
	RoleTemplateSchema,
	type RoleTemplate,
} from "@tedix/api-contract/contracts/role-templates";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import { errorText } from "./format-trace-inspect";
import { parseServerResponse } from "./server-response";
import { callConfiguredNativeTool } from "./work-native";
import type { NativeToolContext } from "./work";

export function rolesUsage(): string {
	return `tedix roles list [--json]
tedix roles copy <template> [--yes] [--json]
tedix roles apply <template> <tedi-id> [--yes] [--json]

list shows your organization's role templates and the platform templates, with
each template's key, owner (org or platform), state (active or archived) and ID.
copy makes an organization copy of a platform template, named by key or ID.
apply sets an existing tedi's persona, tags and standing objectives from an
active template, named by key or ID. It does not grant the tedi any authority.
copy and apply ask for confirmation in a terminal. Pass --yes to skip the prompt
or to run with non-terminal input. copy needs an organization owner or admin;
apply needs delegation governance access. When the gateway needs a person to
approve apply, it prints the approval link instead.`;
}

export interface RolesCommandContext extends NativeToolContext {
	json: boolean;
	positionals: string[];
	yes?: boolean;
	confirm?: (message: string) => Promise<boolean>;
}

const PAGE = 100;
const ListPageSchema = z.object({
	data: z.array(RoleTemplateSchema),
	pagination: z.object({ hasMore: z.boolean() }),
});

async function promptForConfirmation(message: string): Promise<boolean> {
	const prompt = createInterface({
		input: process.stdin,
		output: process.stdout,
	});
	try {
		const answer = (await prompt.question(message)).trim().toLowerCase();
		return answer === "y" || answer === "yes";
	} finally {
		prompt.close();
	}
}

async function call<T>(
	ctx: NativeToolContext,
	tool: string,
	input: Record<string, unknown>,
	schema: z.ZodType<T>,
): Promise<T> {
	const raw = await callConfiguredNativeTool(ctx, `tedis.${tool}`, input);
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return parseServerResponse(
		schema,
		normalized.value,
		`The role.${tool} response`,
	);
}

async function listAll(ctx: NativeToolContext): Promise<RoleTemplate[]> {
	const rows: RoleTemplate[] = [];
	for (let offset = 0; ; offset += PAGE) {
		const page = await call(
			ctx,
			"list_role_templates",
			{ includeArchived: true, limit: PAGE, offset },
			ListPageSchema,
		);
		rows.push(...page.data);
		if (!page.pagination.hasMore || page.data.length === 0) return rows;
	}
}

const state = (row: RoleTemplate) => (row.archivedAt ? "archived" : "active");
const owner = (row: RoleTemplate) => (row.orgId ? "org" : "platform");

export function renderRoleTemplates(rows: RoleTemplate[]): string {
	if (rows.length === 0) return "No role templates.";
	const header = ["key", "owner", "state", "name", "id"];
	const body = rows.map((row) => [
		row.key,
		owner(row),
		state(row),
		row.name,
		row.id,
	]);
	const widths = header.map((h, i) =>
		Math.max(h.length, ...body.map((r) => r[i]?.length ?? 0)),
	);
	const line = (cols: string[]) =>
		cols
			.map((c, i) => c.padEnd(widths[i] ?? 0))
			.join("  ")
			.trimEnd();
	return [line(header), ...body.map(line)].join("\n");
}

/** One template by ID, or by key among the rows `pick` allows. */
function findTemplate(
	rows: RoleTemplate[],
	target: string,
	pick: (row: RoleTemplate) => boolean,
	kind: string,
): RoleTemplate {
	const byId = rows.find((row) => row.id === target);
	if (byId) {
		if (!pick(byId)) throw new Error(`${target} is not an ${kind}.`);
		return byId;
	}
	const matches = rows.filter((row) => row.key === target && pick(row));
	if (matches.length === 1) return matches[0]!;
	if (matches.length > 1)
		throw new Error(
			`More than one ${kind} has key "${target}"; pass its ID from tedix roles list.`,
		);
	throw new Error(
		`No ${kind} has key or ID "${target}". Run tedix roles list to see them.`,
	);
}

export async function runRolesCommand(
	ctx: RolesCommandContext,
): Promise<number> {
	const args = [...ctx.positionals];
	const verb = args.shift() ?? "list";
	const arity = { list: 0, copy: 1, apply: 2 }[verb];
	if (arity === undefined || args.length !== arity) {
		console.error(rolesUsage());
		return 2;
	}
	try {
		if (verb !== "list" && !ctx.yes && !ctx.confirm && !process.stdin.isTTY)
			throw new Error("Run in a terminal to confirm, or pass --yes.");
		const rows = await listAll(ctx);
		if (verb === "list") {
			console.log(
				ctx.json ? JSON.stringify(rows, null, 2) : renderRoleTemplates(rows),
			);
			return 0;
		}
		const [target = "", tediId = ""] = args;
		if (verb === "apply" && !z.uuid().safeParse(tediId).success)
			throw new Error(`"${tediId}" is not a tedi ID (a UUID)`);
		const template =
			verb === "copy"
				? findTemplate(
						rows,
						target,
						(row) => !row.orgId && !row.archivedAt,
						"active platform template",
					)
				: findTemplate(
						rows,
						target,
						// Apply resolves the key in the caller's org first, then platform.
						(row) =>
							!row.archivedAt &&
							(Boolean(row.orgId) ||
								!rows.some(
									(other) =>
										other.orgId && !other.archivedAt && other.key === row.key,
								)),
						"active template",
					);
		const question =
			verb === "copy"
				? `Copy platform template ${template.key} (${template.name}) into your organization?`
				: `Apply ${template.key} (${template.name}) to tedi ${tediId}? This sets its persona, tags and standing objectives.`;
		if (
			!ctx.yes &&
			!(await (ctx.confirm ?? promptForConfirmation)(`${question} [y/N] `))
		) {
			console.error("Nothing was changed.");
			return 1;
		}
		if (verb === "copy") {
			const copied = await call(
				ctx,
				"copy_platform_role_template",
				{ sourceTemplateId: template.id },
				RoleTemplateSchema,
			);
			console.log(
				ctx.json
					? JSON.stringify(copied, null, 2)
					: `Copied ${copied.key} into your organization as ${copied.id}.`,
			);
			return 0;
		}
		const summary = await call(
			ctx,
			"apply_role_template",
			{ tediId, templateKey: template.key },
			ApplyRoleTemplateSummarySchema,
		);
		if (ctx.json) console.log(JSON.stringify(summary, null, 2));
		else
			console.log(
				[
					`Applied ${summary.templateKey} to tedi ${summary.tediId} (career stage ${summary.careerStage}).`,
					`  persona set: ${summary.personaSet ? "yes" : "no"}`,
					`  tags added: ${summary.tagsAdded.join(", ") || "none"}`,
					`  objectives created ${summary.objectivesCreated.length}, updated ${summary.objectivesUpdated.length}, unchanged ${summary.objectivesSkipped.length}`,
					"  The template's capability profile was not applied; a role does not grant authority.",
				].join("\n"),
			);
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 2;
	}
}
