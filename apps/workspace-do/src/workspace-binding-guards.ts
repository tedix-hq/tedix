import { WorkspaceWorkAnswerSchema } from "@tedix/api-contract/schemas/workspace-work-inbox";
import { BINDING_NAMES, type BindingName } from "./binding-names";
import { boundedEventInput } from "./event-ledger";

export function isBindingName(binding: string): binding is BindingName {
	return (BINDING_NAMES as readonly string[]).includes(binding);
}

export function isBackgroundBindingCall(binding: BindingName, method: string) {
	return (
		(binding === "chat" && method === "scheduleTask") ||
		(binding === "work" && method === "startRun")
	);
}

export function prepareBindingArguments(
	binding: BindingName,
	method: string,
	args: unknown[],
): { ok: true; args: unknown[] } | { ok: false; error: string } {
	if (binding !== "work" || method !== "respondInteraction")
		return { ok: true, args };
	const answer = WorkspaceWorkAnswerSchema.safeParse(args[0]);
	if (!answer.success || boundedEventInput(answer.data) !== answer.data)
		return {
			ok: false,
			error:
				"Give the request ID, its current version and an answer short enough to show on the review card.",
		};
	return { ok: true, args: [answer.data] };
}

// Running an app step that only reads counts as a read, not a change.
export function appOperationEffect(
	target: Record<string, unknown>,
	input: unknown,
) {
	const { appId, name } = (input ?? {}) as {
		appId?: string;
		name?: string;
	};
	const operations = target.operations;
	if (typeof operations !== "function") return undefined;
	return (
		operations as (input: unknown) => Promise<{
			operations: Array<{ name: string; effect: "read" | "write" }>;
		}>
	)({ appId })
		.then((app) => app.operations.find((op) => op.name === name)?.effect)
		.catch(() => undefined);
}
