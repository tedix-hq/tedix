import { GoalMetricChangeSchema } from "@tedix/api-contract/schemas/goal-metric";
import * as z from "zod";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import {
	errorMessage,
	isAuthorizationError,
	isConflictError,
	orpcErrorCode,
} from "./orpc-error";

const ListInput = z.strictObject({ offset: z.number().int().nonnegative() });
const SaveInput = z.strictObject({
	id: z.uuid(),
	change: GoalMetricChangeSchema,
});

export async function handleGoalCheckIn(
	{ context, goalCheckIn }: AppRuntimeHostDeps,
	args: unknown,
	method: string,
): Promise<AppRuntimeHostResult> {
	if (
		!goalCheckIn ||
		!context.capabilities?.includes("work.goalCheckIn") ||
		!["owner", "build", "use"].includes(context.role)
	)
		return { ok: false, error: "not_permitted" };

	if (method === "work.goalCheckIn.list") {
		const parsed = ListInput.safeParse(args);
		if (!parsed.success) return { ok: false, error: "bad_arguments" };
		return { ok: true, value: await goalCheckIn.list(parsed.data.offset) };
	}

	if (
		!goalCheckIn.save ||
		!["owner", "build"].includes(context.role) ||
		!window.navigator.userActivation?.isActive
	)
		return { ok: false, error: "not_permitted" };
	const parsed = SaveInput.safeParse(args);
	if (!parsed.success)
		return {
			ok: false,
			error: "bad_arguments",
			detail: parsed.error.issues[0]?.message,
		};
	try {
		return {
			ok: true,
			value: await goalCheckIn.save(parsed.data.id, parsed.data.change),
		};
	} catch (error) {
		if (isConflictError(error))
			return { ok: false, error: "revision_conflict" };
		if (isAuthorizationError(error))
			return { ok: false, error: "not_permitted" };
		if (orpcErrorCode(error) === "BAD_REQUEST")
			return { ok: false, error: "bad_arguments", detail: errorMessage(error) };
		throw error;
	}
}
