import {
	COVERAGE_HANDOFF_CAPABILITY,
	CoverageHandoffSchema,
} from "@tedix/api-contract/schemas/coverage-handoff";
import { CreateWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import * as z from "zod";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";

const SubmitSchema = z.strictObject({
	projectId: z.uuid(),
	recipientId: z.string().trim().min(1).max(300),
	subject: z.string().trim().min(1).max(120),
	packet: CoverageHandoffSchema,
});

export async function handleCoverageHandoff(
	{ context, coverageHandoff }: AppRuntimeHostDeps,
	args: unknown,
	method: string,
): Promise<AppRuntimeHostResult> {
	if (
		!coverageHandoff ||
		!context.capabilities?.includes(COVERAGE_HANDOFF_CAPABILITY) ||
		!["owner", "build", "use"].includes(context.role)
	)
		return { ok: false, error: "not_permitted" };
	if (method === "work.coverageHandoff.options")
		return { ok: true, value: await coverageHandoff.options() };
	if (!window.navigator.userActivation?.isActive)
		return {
			ok: false,
			error: "not_permitted",
			detail: "user_activation_required",
		};

	const parsed = SubmitSchema.safeParse(args);
	if (!parsed.success)
		return {
			ok: false,
			error: "bad_arguments",
			detail: parsed.error.issues[0]?.message,
		};
	const { projectId, recipientId, subject, packet } = parsed.data;
	const input = CreateWorkInteractionInputSchema.safeParse({
		projectId,
		requestedFrom: { type: "user", id: recipientId },
		subject,
		kind: "coordination",
		prompt:
			"Review the links for the coverage dates. Existing access and decision authority still apply.",
		metadata: { coverageHandoff: packet },
	});
	if (!input.success) return { ok: false, error: "bad_arguments" };
	const { id } = await coverageHandoff.send(input.data);
	return { ok: true, value: { path: `/work/interactions/${id}` } };
}
