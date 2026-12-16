import {
	AttentionViewInputSchema,
	DeckProjectionSchema,
	DeckCardSchema,
	DecideDeckCardInputSchema,
	ForYouProjectionSchema,
} from "@tedix/api-contract/schemas/attention";
import {
	ListDecidedForYouInputSchema,
	ListDecidedForYouResultSchema,
} from "@tedix/api-contract/schemas/delegated-approvals";
import {
	SnoozeWorkInteractionInputSchema,
	WorkInteractionRequestSchema,
} from "@tedix/api-contract/schemas/work-interactions";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import { errorText } from "./format-trace-inspect";
import { parseServerResponse } from "./server-response";
import { callConfiguredNativeTool } from "./work-native";
import { expiresToIso } from "./work-queries";
import type { NativeToolContext } from "./work";

export function attentionUsage(): string {
	return `tedix deck list [--project <uuid>] [--limit <n>] [--json]
tedix deck show <card-id> [--json]
tedix deck decide <card-id> '<decision-json>' [--json]
tedix deck decided [--limit <n>] [--json]
tedix deck snooze <card-id> --until <time|duration> [--json]
tedix feed [for-you] [--project <uuid>] [--limit <n>] [--json]

List decisions made for you with decided (--limit 1–100, default 25).
Optional final JSON on list, show, or feed selects {"gadgetId":"…","timeZone":"Europe/Berlin"}.
Decisions save factory feedback or bounded, unprotected interaction responses using the typed decision JSON.
Critical decisions, governed approvals, handoffs and executable effects require the OS card or Home approval flow.
Interaction decisions require the expected version from show.
Snooze hides an open interaction addressed to you until a future ISO datetime or a duration such as 2h.
Reads use your authenticated recipient, not another person's identity. They do not record impressions.
A partial projection prints complete=false; it is not an exact total.`;
}

function parseJsonInput<T>(
	label: string,
	json: string,
	schema: {
		safeParse(
			value: unknown,
		):
			| { success: true; data: T }
			| { success: false; error: { issues: readonly ZodIssueLike[] } };
	},
	merge: (value: unknown) => unknown = (value) => value,
): T {
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		throw new Error(`${label} is not valid JSON`);
	}
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be a JSON object`);
	const parsed = schema.safeParse(merge(value));
	if (parsed.success) return parsed.data;
	const issue = parsed.error.issues[0];
	const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
	throw new Error(
		`${label} is invalid: ${where}${issue?.message ?? "Invalid input"}`,
	);
}

interface ZodIssueLike {
	path: readonly PropertyKey[];
	message: string;
}

export interface AttentionCommandContext extends NativeToolContext {
	json: boolean;
	positionals: string[];
	until?: string;
	projectId?: string;
	limit?: number;
}
export async function runAttentionCommand(
	command: "deck" | "feed",
	ctx: AttentionCommandContext,
): Promise<number> {
	try {
		const args = [...ctx.positionals];
		const verb =
			command === "feed"
				? args[0]?.startsWith("{")
					? "for-you"
					: (args.shift() ?? "for-you")
				: (args.shift() ?? "list");
		if (command === "deck" && verb === "snooze") {
			const [cardId] = args;
			if (!cardId || args.length !== 1 || !ctx.until)
				throw new Error(attentionUsage());
			const now = Date.now();
			const until = expiresToIso(ctx.until, now, "--until");
			if (Date.parse(until) <= now)
				throw new Error("--until must be in the future");
			const card = parseServerResponse(
				DeckCardSchema,
				await callConfiguredNativeTool(ctx, "os.get_deck_card", {
					cardId,
					...(ctx.projectId ? { projectId: ctx.projectId } : {}),
				}),
				"The os.get_deck_card response",
			);
			const request = card.interaction?.request;
			if (!request || request.id !== cardId)
				throw new Error("Only work interaction cards can be snoozed");
			const input = SnoozeWorkInteractionInputSchema.parse({
				requestId: request.id,
				expectedVersion: request.version,
				until,
			});
			parseServerResponse(
				WorkInteractionRequestSchema,
				await callConfiguredNativeTool(
					ctx,
					"work.snooze_work_interactions",
					input,
				),
				"The work.snooze_work_interactions response",
			);
			if (ctx.json)
				console.log(JSON.stringify({ cardId, snoozedUntil: until }, null, 2));
			else console.log(`Snoozed ${cardId} until ${until}`);
			return 0;
		}
		let callable: string;
		let input: Record<string, unknown>;
		let schema:
			| typeof DeckProjectionSchema
			| typeof DeckCardSchema
			| typeof ForYouProjectionSchema
			| undefined;
		if (command === "deck" && verb === "decided") {
			if (args.length || ctx.projectId) throw new Error(attentionUsage());
			callable = "work.list_decided_for_you";
			input = ListDecidedForYouInputSchema.parse({ limit: ctx.limit });
		} else if (command === "deck" && verb === "decide") {
			const cardId = args.shift();
			const json = args.shift();
			if (!cardId || !json || args.length) throw new Error(attentionUsage());
			const parsed = parseJsonInput(
				"The decision JSON",
				json,
				DecideDeckCardInputSchema,
			);
			const expectedId =
				parsed.kind === "interaction"
					? parsed.decision.requestId
					: parsed.kind === "work_approval"
						? `work-approval:${parsed.decision.proposalId}`
						: parsed.kind === "runtime_approval"
							? `approval:${parsed.decision.id}`
							: parsed.kind === "row_review"
								? parsed.requestId
								: parsed.cardId;
			if (expectedId !== cardId)
				throw new Error("The card ID and decision payload do not match");
			callable = "os.decide_deck_card";
			input = { decision: parsed };
		} else {
			const cardId =
				command === "deck" && verb === "show" ? args.shift() : undefined;
			if (
				(command === "deck" && !["list", "show"].includes(verb)) ||
				(command === "feed" && verb !== "for-you")
			)
				throw new Error(attentionUsage());
			if (command === "deck" && verb === "show" && !cardId)
				throw new Error(attentionUsage());
			const selection = args.shift();
			if (args.length) throw new Error(attentionUsage());
			const overrides = {
				...(ctx.projectId ? { projectId: ctx.projectId } : {}),
				...(ctx.limit !== undefined ? { limit: ctx.limit } : {}),
			};
			const view = parseJsonInput(
				"The selection JSON",
				selection || "{}",
				AttentionViewInputSchema,
				(value) => ({ ...(value as object), ...overrides }),
			);
			input = cardId ? { ...view, cardId } : view;
			callable =
				command === "feed"
					? "os.list_feed_for_you"
					: cardId
						? "os.get_deck_card"
						: "os.list_deck_cards";
			schema =
				command === "feed"
					? ForYouProjectionSchema
					: cardId
						? DeckCardSchema
						: DeckProjectionSchema;
		}
		const raw = await callConfiguredNativeTool(ctx, callable, input);
		const normalized = normalizeCodeResult(raw);
		if (normalized.truncated)
			throw new Error(truncationErrorMessage(normalized));
		if (callable === "work.list_decided_for_you") {
			const result = parseServerResponse(
				ListDecidedForYouResultSchema,
				normalized.value,
				`The ${callable} response`,
			);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else {
				if (result.data.length === 0)
					console.log("No delegated decisions yet.");
				for (const item of result.data) {
					const status = item.undoneAt
						? item.source === "runtime"
							? " (approval cancelled)"
							: " (review requested)"
						: "";
					console.log(
						`${item.subject}\n  ${item.decision}${status} · ${item.receipt.actorName} · ${item.decidedAt}`,
					);
				}
			}
			return 0;
		}
		const value = schema
			? parseServerResponse(
					schema,
					normalized.value,
					`The ${callable} response`,
				)
			: normalized.value;
		if (callable === "os.decide_deck_card") {
			const decision = asRecord(value);
			if (decision?.saved !== true) {
				const { message, error } = decision ?? {};
				if (typeof message === "string") throw new Error(message);
				if (typeof error === "string") throw new Error(error);
				throw new Error("The decision was not saved.");
			}
		}
		if (ctx.json) console.log(JSON.stringify(value, null, 2));
		else if (
			value &&
			typeof value === "object" &&
			"cards" in value &&
			Array.isArray(value.cards)
		) {
			const projection = DeckProjectionSchema.parse(value);
			console.log(
				`${projection.count} cards${projection.complete ? "" : " (partial inventory)"}`,
			);
			for (const card of value.cards)
				console.log(`${card.id}  ${card.label}\n  ${card.source}`);
		} else console.log(JSON.stringify(value, null, 2));
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 2;
	}
}
