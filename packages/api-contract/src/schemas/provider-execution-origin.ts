import * as z from "zod";

// Private asserted provenance. Parsing does not attest a Durable Object or authorize spending.
const identifier = z.string().min(1).max(300);
const originHash = z.string().regex(/^[a-f0-9]{64}$/);
const physicalId = originHash;
const nativeOwner = z.strictObject({
	orgId: identifier,
	tediId: identifier,
	objectId: physicalId,
});
const nativePath = z.array(
	z.strictObject({ className: identifier, name: z.string().min(1).max(512) }),
);
const acceptedNativeTurn = z.strictObject({
	owner: nativeOwner,
	runId: identifier,
	sessionKey: z.string().min(1).max(512),
	principalId: identifier,
	inputHash: originHash,
	requestHash: originHash,
	generation: z.number().int().positive().safe(),
});
const nativeRoot = z.strictObject({
	owner: nativeOwner,
	objectName: z.string().min(1).max(512),
	className: z.literal("AgentTediDO"),
	path: nativePath.length(0),
	generation: z.number().int().nonnegative().safe(),
});
const nativeSelected = z.strictObject({
	owner: nativeOwner,
	className: z.enum([
		"AgentTediDO",
		"ConversationFacet",
		"JudgeSessionFacet",
		"SynthesisSessionFacet",
	]),
	identityName: z.string().min(1).max(1024),
	facetName: z.string().min(1).max(512).nullable(),
	path: nativePath,
	generation: z.number().int().nonnegative().safe(),
});
const facetOperation = z.strictObject({
	parentRunId: identifier,
	operationId: identifier,
	sessionKey: z.string().min(1).max(512),
	parentGeneration: z.number().int().positive().safe(),
});
export const ProviderExecutionOriginSchema = z
	.discriminatedUnion("kind", [
		z.strictObject({
			kind: z.literal("accepted_native"),
			root: nativeRoot.extend({ accepted: acceptedNativeTurn }),
			selected: nativeSelected.extend({ accepted: acceptedNativeTurn }),
			operation: facetOperation.nullable(),
			configurationHash: originHash.nullable(),
		}),
		z.strictObject({
			kind: z.literal("unselected_native"),
			root: nativeRoot.extend({ generation: z.literal(0) }),
			selected: nativeSelected.extend({ generation: z.literal(0) }),
			configurationHash: originHash,
		}),
	])
	.superRefine((o, ctx) => {
		const sameOwner = (
			a: z.infer<typeof nativeOwner>,
			b: z.infer<typeof nativeOwner>,
		) =>
			a.orgId === b.orgId && a.tediId === b.tediId && a.objectId === b.objectId;
		const rootOnly = o.selected.className === "AgentTediDO";
		let valid =
			o.root.owner.orgId === o.selected.owner.orgId &&
			o.root.owner.tediId === o.selected.owner.tediId;
		if (rootOnly)
			valid &&=
				sameOwner(o.root.owner, o.selected.owner) &&
				o.selected.path.length === 0 &&
				o.selected.facetName === null &&
				o.selected.identityName === o.root.objectName &&
				o.selected.generation === o.root.generation;
		else
			valid &&=
				o.selected.owner.objectId !== o.root.owner.objectId &&
				o.selected.path.length > 0 &&
				o.selected.path.at(-1)?.className === o.selected.className &&
				o.selected.path.at(-1)?.name === o.selected.facetName;
		if (o.kind === "accepted_native") {
			valid &&=
				sameOwner(o.root.owner, o.root.accepted.owner) &&
				sameOwner(o.selected.owner, o.selected.accepted.owner) &&
				o.root.generation === o.root.accepted.generation &&
				o.selected.generation === o.selected.accepted.generation;
			if (rootOnly)
				valid &&=
					o.operation === null &&
					JSON.stringify(o.root.accepted) ===
						JSON.stringify(o.selected.accepted);
			else
				valid &&=
					o.operation !== null &&
					o.operation.parentRunId === o.root.accepted.runId &&
					o.operation.parentGeneration === o.root.generation &&
					o.operation.operationId === o.selected.accepted.runId &&
					o.operation.sessionKey === o.selected.accepted.sessionKey &&
					o.selected.accepted.sessionKey === o.root.accepted.sessionKey &&
					o.selected.accepted.principalId === o.root.accepted.principalId;
		}
		if (!valid)
			ctx.addIssue({
				code: "custom",
				message: "Inconsistent asserted native custody",
			});
	});
export type ProviderExecutionOrigin = z.infer<
	typeof ProviderExecutionOriginSchema
>;
