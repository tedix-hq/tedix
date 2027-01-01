import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import { CreateWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import * as z from "zod";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";

const SendSchema = z.strictObject({
	projectId: z.uuid(),
	recipientId: z.string().trim().min(1).max(300),
	versions: z
		.array(z.strictObject({ id: z.uuid(), version: z.int().positive() }))
		.min(1)
		.max(100),
});

const PacketSchema = z.object({
	key: z.string().regex(/^[0-9a-f]{64}$/),
	subject: z.string().trim().min(1).max(300),
	claim: OsOutputContentInputSchema,
	ledger: OsOutputContentInputSchema,
});

export async function handleRecommendationReview(
	{
		context,
		callServer,
		coverageHandoff,
		saveReviewFile,
		findReviewRequest,
	}: AppRuntimeHostDeps,
	args: unknown,
	method: string,
): Promise<AppRuntimeHostResult> {
	if (
		!coverageHandoff ||
		!callServer ||
		!saveReviewFile ||
		!findReviewRequest ||
		!context.capabilities?.includes("work.recommendationReview") ||
		!["owner", "build", "use"].includes(context.role)
	)
		return { ok: false, error: "not_permitted" };
	if (method === "work.recommendationReview.options")
		return { ok: true, value: await coverageHandoff.options() };
	if (!window.navigator.userActivation?.isActive)
		return {
			ok: false,
			error: "not_permitted",
			detail: "user_activation_required",
		};
	const request = SendSchema.safeParse(args);
	if (!request.success) return { ok: false, error: "bad_arguments" };
	const { versions, projectId, recipientId } = request.data;
	// Prepare from the pinned app revision, never from figures supplied by the frame.
	const packet = PacketSchema.safeParse(
		await callServer("prepareTrip", [{ versions }]),
	);
	if (
		!packet.success ||
		packet.data.claim.kind !== "document" ||
		packet.data.ledger.kind !== "sheet"
	)
		return { ok: false, error: "bad_arguments" };
	const { key, subject, claim, ledger } = packet.data;
	const files = await Promise.all(
		[claim, ledger].map((content) =>
			saveReviewFile({
				title: `${content.kind === "document" ? "Trip claim" : "Trip receipt ledger"} · ${key.slice(0, 12)}`,
				content,
				idempotencyKey: `trip:${context.gadget.id}:${key}:${content.kind}`,
			}),
		),
	);
	const existing = await findReviewRequest({
		projectId,
		recipientId,
		sources: files,
	});
	if (existing)
		return { ok: true, value: { path: `/work/interactions/${existing}` } };
	const { id } = await coverageHandoff.send(
		CreateWorkInteractionInputSchema.parse({
			projectId,
			kind: "question",
			subject,
			prompt:
				"Review the exact trip claim, receipt ledger and original photo versions linked in the claim. Record your decision with a reason. This does not move money.",
			reason:
				"You were asked to check the trip expenses and suggested transfers.",
			requestedFrom: { type: "user", id: recipientId },
			metadata: {
				recommendationWorkspaceId: context.workspaceId,
				decisionSources: files.map((file) => ({ kind: "output", ...file })),
			},
		}),
	);
	return { ok: true, value: { path: `/work/interactions/${id}` } };
}
