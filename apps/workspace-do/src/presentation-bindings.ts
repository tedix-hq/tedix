import { CallNotApplied, parseInput } from "./call-failure";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import type { RevisionRef, UndoPlan } from "@tedix/agent-governance/types";
import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import {
	applyPresentationPatch,
	describePresentationLook,
	presentationLayoutWarnings,
	savedPresentationLook,
} from "@tedix/api-contract/utils/presentation-patch";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import { z } from "zod";
import type { BindingDeps } from "./bindings";
import type { OutputDetail } from "./data-port";

export function buildPresentationBinding(deps: BindingDeps) {
	const read = async (input: { outputId: string }) => {
		const output = await deps.data.getOutput(input.outputId);
		if (!output || output.content?.kind !== "presentation")
			throw new CallNotApplied("Presentation not found or unavailable");
		return { ...output, content: output.content };
	};
	const methods = {
		read: async (input: { outputId: string }) => {
			const output = await read(input);
			return {
				...output,
				layoutWarnings: output.content.deck
					? presentationLayoutWarnings(output.content.deck)
					: [],
			};
		},
		listLooks: async (input?: { offset?: number }) => {
			const offset = parseInput(
				z.number().int().nonnegative(),
				input?.offset ?? 0,
			);
			const files = await deps.data.listOutputs({
				kind: "presentation",
				status: "active",
			});
			const pageSize = 20;
			const page = await Promise.all(
				files.slice(offset, offset + pageSize).map(async (file) => {
					const current = await deps.data.getOutput(file.id);
					return current?.status === "active"
						? describePresentationLook(current, current.content)
						: [];
				}),
			);
			return {
				looks: page.flat(),
				nextOffset: offset + pageSize < files.length ? offset + pageSize : null,
			};
		},
		replace: async (input: {
			outputId: string;
			expectedRevision: number;
			content: unknown;
		}) => {
			await read(input);
			const content = canonicalizeOutputContent(
				parseInput(OsOutputContentInputSchema, input.content),
			);
			if (content.kind !== "presentation")
				throw new CallNotApplied("Expected presentation content");
			return deps.data.reviseOutput({
				...input,
				content,
				actorId: deps.actor.id,
			});
		},
		edit: async (input: {
			outputId: string;
			expectedRevision: number;
			ops: unknown;
			lookOutputId?: string;
		}) => {
			const current = await read(input);
			let look: ReturnType<typeof savedPresentationLook>;
			if (input.lookOutputId !== undefined) {
				const sourceId = parseInput(z.string().min(1), input.lookOutputId);
				const source = await deps.data.getOutput(sourceId, {
					embedLookLogo: true,
				});
				look =
					source?.status === "active"
						? savedPresentationLook(source.content)
						: undefined;
				if (
					!look ||
					sourceId === current.id ||
					outputAssetDigest(look.logo?.src)
				)
					throw new CallNotApplied("Saved presentation look is unavailable");
			}
			let next: ReturnType<typeof applyPresentationPatch>;
			try {
				next = applyPresentationPatch(current.content, input.ops, look);
			} catch (error) {
				throw new CallNotApplied(
					error instanceof Error ? error.message : "Invalid slide edits",
				);
			}
			const saved = await deps.data.reviseOutput({
				outputId: input.outputId,
				expectedRevision: input.expectedRevision,
				content: next.content,
				actorId: deps.actor.id,
			});
			return { ...saved, layoutWarnings: next.layoutWarnings };
		},
	};
	const write = {
		riskTier: "bounded_write" as const,
		blastRadius: "single_resource" as const,
		before: async (args: unknown[]) => {
			const current = await deps.data.getOutput(
				(args[0] as { outputId: string }).outputId,
			);
			return current?.revisionId
				? { revisionId: current.revisionId }
				: undefined;
		},
		after: async (_args: unknown[], result: unknown) => {
			const output = result as OutputDetail;
			return output.revisionId ? { revisionId: output.revisionId } : undefined;
		},
		undo: (
			_args: unknown[],
			_result: unknown,
			before?: RevisionRef,
		): UndoPlan | undefined =>
			before ? { kind: "rollback_revision", toRevision: before } : undefined,
	};
	return wrapBinding(methods, {
		compliance: deps.compliance,
		accountability: deps.accountability,
		actor: deps.actor,
		source: deps.source,
		onRecorded: deps.onRecorded,
		resource: "output",
		methods: {
			read: { riskTier: "read", blastRadius: "none" },
			listLooks: { riskTier: "read", blastRadius: "none" },
			replace: write,
			edit: write,
		},
	});
}
