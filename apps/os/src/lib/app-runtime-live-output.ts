import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import { outputPayloadTooLarge } from "./app-runtime-output-size";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { boundOutputId } from "./app-runtime-slots";

const LIVE_ACTIONS = [
	"join",
	"steps",
	"saved",
	"stamp",
	"leave",
	"place",
] as const;

export async function liveOutput(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		!LIVE_ACTIONS.includes(args.action as (typeof LIVE_ACTIONS)[number])
	)
		return { ok: false, error: "bad_arguments" };
	if (outputPayloadTooLarge(args)) return { ok: false, error: "too_large" };
	const action = args.action as (typeof LIVE_ACTIONS)[number];
	const slot = args.slot;
	// Following a file needs read access; changing it, write access.
	const operations =
		action === "join" || action === "leave" || action === "place"
			? (["outputs.read"] as const)
			: (["outputs.patch", "outputs.write"] as const);
	const permission = operations
		.map((operation) =>
			appRuntimePermission({
				role: context.role,
				operation,
				grants: context.grants,
				slot,
			}),
		)
		.sort((a, b) => Number(b.allowed) - Number(a.allowed))[0]!;
	if (!permission.allowed) return { ok: false, error: "not_permitted" };
	if (deps.serverResolvesSlots || !deps.liveOutput)
		return { ok: false, error: "host_unavailable" };
	try {
		const outputId = await boundOutputId(deps, slot);
		if (outputId === null) return { ok: false, error: "slot_unbound" };
		return {
			ok: true,
			value: await deps.liveOutput({ outputId, action, args }),
		};
	} catch (error) {
		// The room currently sends failures as text. Recognize only its fixed
		// messages and never forward exception text to the sandbox.
		switch (error instanceof Error ? error.message : undefined) {
			case "This document is too large to share live; changes still save normally.":
				return { ok: false, error: "too_large" };
			case "You can no longer edit this file.":
				return { ok: false, error: "not_permitted" };
			default:
				return { ok: false, error: "host_unavailable" };
		}
	}
}
