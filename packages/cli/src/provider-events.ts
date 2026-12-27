import { createInterface } from "node:readline/promises";
import * as z from "zod";
import { ProviderEventStatusSchema } from "@tedix/api-contract/schemas/provider-events";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import { eventWebhookUsage } from "./events";
import { errorText } from "./format-trace-inspect";
import { parseServerResponse } from "./server-response";
import { callConfiguredNativeTool } from "./work-native";
import type { NativeToolContext } from "./work";

export function providerEventsUsage(): string {
	return `tedix events list [--json]
tedix events show <subscription-id> [--json]
tedix events disable <subscription-id> [--yes] [--json]
tedix events reconcile <subscription-id> [--yes] [--json]

Shows provider event subscriptions (calendar, GitHub, Gmail, Slack, MCP events) and their health:
status, last notification, last dispatch, next reconcile and last error.
disable stops delivery and unsubscribes. reconcile queues a calendar re-sync.
Both ask for confirmation; --yes skips the question. Reads need settings write access;
disable and reconcile need settings admin access.

${eventWebhookUsage()}`;
}

export interface ProviderEventsCommandContext extends NativeToolContext {
	json: boolean;
	positionals: string[];
	yes?: boolean;
	confirm?: (message: string) => Promise<boolean>;
}

const StatusListSchema = z.object({ data: z.array(ProviderEventStatusSchema) });
const ReconcileSchema = z.object({ queued: z.boolean() });
type Status = z.infer<typeof ProviderEventStatusSchema>;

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
	const callable = `connections.${tool}`;
	const raw = await callConfiguredNativeTool(ctx, callable, input);
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return parseServerResponse(
		schema,
		normalized.value,
		`The ${callable} response`,
	);
}

function healthLines(sub: Status): string[] {
	return [
		`${sub.id}  ${sub.status}  ${sub.adapter}  ${sub.resourceKey}`,
		`  last notification: ${sub.lastNotificationAt ?? "never"}; last dispatch: ${sub.lastDispatchAt ?? "never"}; next reconcile: ${sub.nextReconcileAt}`,
		...(sub.lastError ? [`  last error: ${sub.lastError}`] : []),
	];
}

export async function runProviderEventsCommand(
	ctx: ProviderEventsCommandContext,
): Promise<number> {
	try {
		const args = [...ctx.positionals];
		const verb = args.shift() ?? "list";
		const id = verb === "list" ? undefined : args.shift();
		if (
			!["list", "show", "disable", "reconcile"].includes(verb) ||
			args.length ||
			(verb !== "list" && !id)
		)
			throw new Error(providerEventsUsage());
		if (id && !z.uuid().safeParse(id).success)
			throw new Error(`"${id}" is not a subscription ID (a UUID)`);
		if (verb === "list") {
			const { data: subs } = await call(
				ctx,
				"list_provider_event_subscriptions",
				{},
				StatusListSchema,
			);
			if (ctx.json) console.log(JSON.stringify(subs, null, 2));
			else {
				console.log(`${subs.length} provider event subscriptions`);
				for (const sub of subs)
					for (const line of healthLines(sub)) console.log(line);
			}
			return 0;
		}
		if (verb === "show") {
			const sub = await call(
				ctx,
				"get_provider_event_subscription",
				{ id },
				ProviderEventStatusSchema,
			);
			if (ctx.json) console.log(JSON.stringify(sub, null, 2));
			else for (const line of healthLines(sub)) console.log(line);
			return 0;
		}
		if (!ctx.yes) {
			const action =
				verb === "disable"
					? "Disable this subscription and unsubscribe from the provider?"
					: "Queue a reconciliation for this subscription?";
			if (
				!(await (ctx.confirm ?? promptForConfirmation)(
					`${action} ${id} [y/N] `,
				))
			) {
				console.error("Nothing was changed.");
				return 1;
			}
		}
		if (verb === "disable") {
			const sub = await call(
				ctx,
				"disable_provider_event_subscription",
				{ id },
				ProviderEventStatusSchema,
			);
			if (ctx.json) console.log(JSON.stringify(sub, null, 2));
			else {
				console.log("Disabled");
				for (const line of healthLines(sub)) console.log(line);
			}
			return 0;
		}
		const result = await call(
			ctx,
			"reconcile_provider_event_subscription",
			{ id },
			ReconcileSchema,
		);
		if (ctx.json) console.log(JSON.stringify(result, null, 2));
		else
			console.log(
				result.queued ? "Reconciliation queued" : "Nothing was queued",
			);
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 2;
	}
}
