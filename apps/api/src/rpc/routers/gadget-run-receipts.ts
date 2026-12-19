import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	createOsGadgetExecution,
	getOsGadgetExecution,
} from "@tedix/db/queries/os-workspaces/executions";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import type {
	NewOsGadgetExecutionRow,
	OsGadgetExecutionRow,
} from "@tedix/db/schema/os-gadget-executions";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import { canonicalDigest, canonicalJson } from "../../lib/blueprint-digest";
import type { BaseContext } from "../orpc";
import { readWorkspaceExecutionOutput } from "./workspace-execution-output";
import { queryDb } from "./workspace-request-context";

/**
 * Mirror skill-runtime's SHA-256 to UUIDv8 derivation. The execution ID is
 * also the dispatched run ID, so a retry deduplicates in both places.
 */
async function deriveGadgetExecutionId(input: {
	orgId: string;
	gadgetId: string;
	runtimeEnvironment: string;
	approvalMode: "policy" | "required";
	idempotencyKey: string;
}): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			[
				"os-gadget-execution",
				input.orgId,
				input.gadgetId,
				`runtime-environment:${input.runtimeEnvironment}`,
				`approval-mode:${input.approvalMode}`,
				input.idempotencyKey,
			].join("\0"),
		),
	);
	const bytes = new Uint8Array(digest).slice(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function createGadgetRunReceipts(
	context: BaseContext,
	gadget: { id: string; organizationId: string },
	input: {
		idempotencyKey?: string;
		approvalMode: "policy" | "required";
		tediId: string;
		workItemId?: string;
		input?: unknown;
		capabilities?: string[];
		resourceDelegationIds: string[];
	},
) {
	const db = queryDb(context);
	const orgId = gadget.organizationId;
	// Keep the receipt identity stable so a changed request conflicts.
	const executionId = input.idempotencyKey
		? await deriveGadgetExecutionId({
				orgId,
				gadgetId: gadget.id,
				runtimeEnvironment: context.env.ENVIRONMENT,
				approvalMode: input.approvalMode,
				idempotencyKey: input.idempotencyKey,
			})
		: crypto.randomUUID();
	const requestFingerprint = input.idempotencyKey
		? await canonicalDigest({
				tediId: input.tediId,
				workItemId: input.workItemId,
				input: input.input,
				capabilities: input.capabilities,
				resourceDelegationIds: input.resourceDelegationIds,
			})
		: undefined;

	async function readExisting() {
		if (requestFingerprint === undefined) return;
		const existing = await getOsGadgetExecution(db, {
			organizationId: orgId,
			executionId,
		});
		if (!existing || existing.gadgetId !== gadget.id) return;

		const conflict = () =>
			baseErrorConstructors.CONFLICT({
				message:
					"This idempotency key was already used for a different app run request",
			});
		const storedFingerprint = JSON.parse(
			existing.policyDecision,
		).requestFingerprint;
		if (
			existing.tediId !== input.tediId ||
			existing.workItemId !== (input.workItemId ?? null) ||
			(storedFingerprint !== undefined &&
				storedFingerprint !== requestFingerprint)
		) {
			throw conflict();
		}

		const row = await readWorkspaceExecutionOutput(context, existing);
		if (storedFingerprint === undefined) {
			// Older receipts only record what was granted. A denied receipt
			// cannot establish that an explicit capability request matches.
			const granted = JSON.parse(row.grantedCapabilities);
			const grantsUnknown = row.status === "denied" && granted.length === 0;
			const pinnedRevision =
				input.capabilities === undefined && !grantsUnknown && row.revisionId
					? await getOsGadgetRevision(db, {
							organizationId: orgId,
							revisionId: row.revisionId,
						})
					: undefined;
			const capabilities =
				input.capabilities ??
				(pinnedRevision
					? OsGadgetManifestSchema.parse(JSON.parse(pinnedRevision.manifest))
							.capabilities
					: undefined);
			const envelope = row.resourceAccessEnvelope
				? OsDerivedAccessEnvelopeSchema.parse(
						JSON.parse(row.resourceAccessEnvelope),
					)
				: null;
			const delegationIds =
				envelope?.sources.flatMap((source) =>
					source.delegationId ? [source.delegationId] : [],
				) ?? [];
			if (
				(row.input === null
					? input.input !== undefined
					: canonicalJson(JSON.parse(row.input)) !==
						canonicalJson(input.input)) ||
				(capabilities !== undefined &&
					(grantsUnknown ||
						canonicalJson(granted) !== canonicalJson(capabilities))) ||
				canonicalJson([...new Set(delegationIds)].sort()) !==
					canonicalJson([...new Set(input.resourceDelegationIds)].sort())
			) {
				throw conflict();
			}
		}
		return row;
	}

	// A concurrent insert with the same idempotent ID replays the winner.
	async function persist(
		receipt: NewOsGadgetExecutionRow,
	): Promise<OsGadgetExecutionRow> {
		try {
			return await createOsGadgetExecution(db, receipt);
		} catch (error) {
			if (requestFingerprint !== undefined && isUniqueConstraintError(error)) {
				const existing = await readExisting();
				if (existing) return existing;
			}
			throw error;
		}
	}

	return { executionId, requestFingerprint, readExisting, persist };
}
