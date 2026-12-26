import * as z from "zod";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { lessonTriggerLines } from "@tedix/api-contract/utils/lesson-triggers";
import {
	ListRulesResultSchema,
	RuleSchema,
	type Rule,
} from "@tedix/api-contract/schemas/rules";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import { errorText } from "./format-trace-inspect";
import { parseServerResponse } from "./server-response";
import { stripControlChars } from "./terminal";
import { callConfiguredNativeTool } from "./work-native";
import type { NativeToolContext } from "./work";

const RULES_SCOPE = "mcp:memory";

export function rulesUsage(): string {
	return `tedix rules list [--limit <n>] [--offset <n>] [--json]
tedix rules get <rule-id> [--json]

Read the team rules and your own personal rules. Rules are plain text that agents get at
session start and on every turn once they are active.
list shows each rule's state (active, pending, retired or rejected), origin (written or
mined), scope, revision and the start of its text; --limit takes 1 to 100 and --offset
continues from the value a full page prints.
get prints one rule with its reason, source and the text of every earlier revision.
Personal rules are visible only to their owner. Approving or retiring a team rule is for people,
in Tedix OS. New text or triggers for a team rule in use are shown as proposed until approved there.
Both need ${RULES_SCOPE}; a login without it is refused.`;
}

export interface RulesCommandContext extends NativeToolContext {
	json: boolean;
	positionals: string[];
	limit?: number;
	offset?: string;
}

async function call<T>(
	ctx: NativeToolContext,
	tool: string,
	input: Record<string, unknown>,
	schema: z.ZodType<T>,
): Promise<T> {
	const raw = await callConfiguredNativeTool(ctx, `memory.${tool}`, input);
	// A rule has no `result` field, but accept a direct match before unwrapping.
	const direct = schema.safeParse(raw);
	if (direct.success) return direct.data;
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return parseServerResponse(
		schema,
		normalized.value,
		`The rules.${tool} response`,
	);
}

const clean = (value: string | null | undefined) =>
	stripControlChars(value ?? "");

const PREVIEW_CHARS = 80;

function oneLine(text: string, max: number): string {
	const flat = clean(text).replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function formatRuleLine(rule: Rule): string {
	return `${rule.id}  ${rule.state}  ${rule.origin}  ${rule.scope}  r${rule.revision}  ${oneLine(rule.text, PREVIEW_CHARS)}`;
}

export function formatRuleList(
	result: z.infer<typeof ListRulesResultSchema>,
): string[] {
	const lines = [
		`${result.rules.length} rules${result.nextOffset !== null ? " (more available; continue with --offset)" : ""}`,
		...result.rules.map(formatRuleLine),
	];
	if (result.nextOffset !== null)
		lines.push(`next: --offset ${result.nextOffset}`);
	return lines;
}

export function formatRule(rule: Rule): string[] {
	const lines = [
		`${rule.id}  ${rule.state}  ${rule.origin}  ${rule.scope}  r${rule.revision}`,
	];
	if (rule.reviewStatus) lines.push(`  review: ${clean(rule.reviewStatus)}`);
	if (rule.createdAt) lines.push(`  created: ${rule.createdAt}`);
	if (rule.updatedAt) lines.push(`  updated: ${rule.updatedAt}`);
	if (rule.reason) lines.push(`  reason: ${oneLine(rule.reason, 400)}`);
	if (rule.source) lines.push(`  source: ${oneLine(rule.source, 400)}`);
	lines.push(
		"  text:",
		...clean(rule.text)
			.split("\n")
			.map((l) => `    ${l}`),
	);
	if (rule.triggers)
		lines.push(
			"  triggers:",
			...lessonTriggerLines(rule.triggers).map((l) => `    ${clean(l)}`),
		);
	if (rule.proposal?.triggers)
		lines.push(
			"  proposed triggers, waiting for approval:",
			...lessonTriggerLines(rule.proposal.triggers).map(
				(l) => `    ${clean(l)}`,
			),
		);
	if (rule.proposal && rule.proposal.text !== rule.text)
		lines.push(
			"  proposed text, waiting for approval:",
			...clean(rule.proposal.text)
				.split("\n")
				.map((l) => `    ${l}`),
		);
	// Absent from a server older than this CLI.
	if (rule.replacedProposals?.length) {
		lines.push("  replaced or withdrawn proposals:");
		for (const entry of rule.replacedProposals) {
			lines.push(
				`    ${entry.replacedAt}`,
				...(entry.text === null
					? []
					: clean(entry.text)
							.split("\n")
							.map((l) => `      ${l}`)),
				...(entry.triggers
					? lessonTriggerLines(entry.triggers).map((l) => `      ${clean(l)}`)
					: []),
			);
		}
	}
	if (rule.history.length) {
		lines.push("  history:");
		for (const entry of rule.history) {
			lines.push(
				`    r${entry.revision}${entry.writtenAt ? `  ${entry.writtenAt}` : ""}`,
				...clean(entry.text)
					.split("\n")
					.map((l) => `      ${l}`),
			);
		}
	}
	return lines;
}

function isScopeDenied(error: unknown): boolean {
	if (isRecord(error) && (error.status === 401 || error.status === 403))
		return true;
	if (isRecord(error) && error.code === "FORBIDDEN") return true;
	return /is not authorized for this login|this login (is missing|does not grant)/.test(
		errorText(error),
	);
}

export async function runRulesCommand(
	ctx: RulesCommandContext,
): Promise<number> {
	const args = [...ctx.positionals];
	const verb = args.shift() ?? "list";
	try {
		if (verb === "list") {
			if (args.length) throw new Error(rulesUsage());
			if (ctx.limit !== undefined && !(ctx.limit >= 1 && ctx.limit <= 100))
				throw new Error("--limit must be 1 to 100");
			const rawOffset = ctx.offset?.trim();
			const offset = rawOffset === undefined ? undefined : Number(rawOffset);
			if (
				rawOffset !== undefined &&
				(!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset))
			)
				throw new Error("--offset must be a whole number, 0 or more");
			const result = await call(
				ctx,
				"list_rules",
				{
					...(ctx.limit !== undefined ? { limit: ctx.limit } : {}),
					...(offset !== undefined ? { offset } : {}),
				},
				ListRulesResultSchema,
			);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else for (const line of formatRuleList(result)) console.log(line);
			return 0;
		}
		if (verb === "get") {
			const id = args.shift();
			if (!id || args.length) throw new Error(rulesUsage());
			if (!z.uuid().safeParse(id).success)
				throw new Error(`"${id}" is not a rule ID (a UUID)`);
			const result = await call(ctx, "get_rule", { ruleId: id }, RuleSchema);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else for (const line of formatRule(result)) console.log(line);
			return 0;
		}
		throw new Error(rulesUsage());
	} catch (error) {
		const detail = errorText(error);
		console.error(
			isScopeDenied(error)
				? `Permission denied: tedix rules ${verb} needs ${RULES_SCOPE}, which this login does not have. Sign in with a login that grants it: tedix login --workspace ${ctx.workspace}\nDetail: ${detail}`
				: detail,
		);
		return 2;
	}
}
