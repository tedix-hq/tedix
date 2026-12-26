import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { PersonalAgentDiscoveryConfigSchema } from "@tedix/api-contract/schemas/organization-discovery";
import type {
	PersonalAgentOperationRequestSchema,
	PersonalAgentOperationResultSchema,
	PersonalAgentOperationSettlementSchema,
	PoppyOperationPrincipal,
	PoppyOperationResponse,
} from "@tedix/api-contract/schemas/personal-agent-operation";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { base64UrlEncode } from "@tedix/auth/utils";
import type { DbClient } from "@tedix/db/client";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import {
	claimPersonalAgentOperation,
	findPersonalAgentOperation,
	reclaimPersonalAgentOperation,
	settlePersonalAgentOperation,
} from "@tedix/db/queries/approvals/personal-agent-operations";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { isOrganizationOffboarding } from "@tedix/db/queries/organizations/policy";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	deriveHkdfHmacKey,
	hmacSha256,
	sha256Hex,
	timingSafeEqual,
} from "@tedix/worker-kit/crypto";
import type * as z from "zod";

type Request = z.infer<typeof PersonalAgentOperationRequestSchema>;
type Result = z.infer<typeof PersonalAgentOperationResultSchema>;

/** Long enough to read the terms and decide. */
const DEFAULT_EXPIRES_IN_SECONDS = 15 * 60;
const MAX_STORED_CHARS = 64_000;

/** `s` operations belong to a signed-out user, `a` operations to an account. */
const OPERATION_ID =
	/^([sa])_([A-Za-z0-9_-]{16})_([A-Za-z0-9_-]{22})(?:_([A-Za-z0-9_-]{22}))?$/;

/**
 * Operations nobody approved are never stored: the id and the revision carry
 * keyed digests that tie them to the agent, user, tool and exact terms.
 */
function operationSigner(secret: string, input: Request) {
	let key: Promise<CryptoKey> | undefined;
	const digest = async (value: unknown, length: number) => {
		key ??= deriveHkdfHmacKey(secret, "tedix:poppy:operation:v1");
		return base64UrlEncode(
			(await hmacSha256(await key, stableStringify(value))).slice(0, length),
		);
	};
	const { clientId, userId, accountSubject } = input.principal;
	const owner = (mode: string, nonce: string) =>
		digest(
			[
				"owner",
				mode,
				nonce,
				input.organizationId,
				input.appId,
				input.toolId,
				clientId,
				userId,
			],
			16,
		);
	const account = (nonce: string, subject: string) =>
		digest(["account", nonce, subject], 16);
	return {
		async create() {
			const mode = accountSubject ? "a" : "s";
			const nonce = base64UrlEncode(crypto.getRandomValues(new Uint8Array(12)));
			const id = `${mode}_${nonce}_${await owner(mode, nonce)}`;
			return accountSubject
				? `${id}_${await account(nonce, accountSubject)}`
				: id;
		},
		/** Whether this Session can approve the operation an approval names. */
		async access(operationId: string) {
			const match = OPERATION_ID.exec(operationId);
			if (!match) return "none" as const;
			const [, mode, nonce, ownerDigest, accountDigest] = match;
			if (!timingSafeEqual(ownerDigest!, await owner(mode!, nonce!)))
				return "none" as const;
			if (mode === "s")
				return accountDigest || accountSubject
					? ("none" as const)
					: ("approvable" as const);
			if (!accountDigest) return "none" as const;
			if (!accountSubject) return "account_required" as const;
			return timingSafeEqual(
				accountDigest,
				await account(nonce!, accountSubject),
			)
				? ("approvable" as const)
				: ("none" as const);
		},
		async revision(operationId: string, expires: number, request: string) {
			return `${expires}-${await digest(["revision", operationId, expires, request], 32)}`;
		},
	};
}

function toolEntry(
	config: z.infer<typeof PersonalAgentDiscoveryConfigSchema>,
	toolId: string,
) {
	const tools = config.operations?.tools;
	return tools && Object.hasOwn(tools, toolId) ? tools[toolId] : undefined;
}

async function approvalRow(organizationId: string, operationId: string) {
	return `poppy-operation:${await sha256Hex(stableStringify([organizationId, operationId]))}`;
}

/** Decide one call of a listed tool: ask, perform once, or repeat the answer. */
export async function personalAgentOperation(
	db: DbClient,
	env: Pick<CloudflareEnv, "SECRETS_MASTER_KEY">,
	input: Request,
): Promise<Result> {
	const organization = await getOrganizationById(db, input.organizationId);
	const app = await getAppByIdForOrganization(
		db,
		input.appId,
		input.organizationId,
	);
	const parsed = PersonalAgentDiscoveryConfigSchema.safeParse(
		organization?.metadata?.personalAgentProtocol,
	);
	const tool = parsed.success
		? toolEntry(parsed.data, input.toolId)
		: undefined;
	if (
		!parsed.success ||
		!tool ||
		!organization?.features?.os ||
		isOrganizationOffboarding(organization.metadata) ||
		!app ||
		app.visibility === "disabled" ||
		app.metadata?.mcpConfig?.authMode !== "public" ||
		!env.SECRETS_MASTER_KEY
	)
		return { status: "not_offered" };
	const terms: Record<string, JsonValue> = {
		action: tool.action,
		tool: input.toolId,
		arguments: input.arguments,
	};
	const request = stableStringify([terms, input.toolConfigHash]);
	if (request.length > MAX_STORED_CHARS) return { status: "not_offered" };
	const signer = operationSigner(env.SECRETS_MASTER_KEY, input);
	const now = Date.now();
	const ask = async (operationId: string): Promise<Result> => {
		const expires =
			Math.floor(now / 1000) +
			(tool.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS);
		return {
			status: "approval_required",
			action: tool.action,
			operation: {
				operation_id: operationId,
				revision: await signer.revision(operationId, expires, request),
				terms,
				expires_at: new Date(expires * 1000).toISOString(),
			},
		};
	};
	const approval = input.approval;
	const access = approval ? await signer.access(approval.operation_id) : "none";
	if (access === "account_required") return { status: "account_required" };
	// An approval this Session cannot give counts as no approval.
	if (!approval || access === "none") return ask(await signer.create());

	const operationId = approval.operation_id;
	const id = await approvalRow(input.organizationId, operationId);
	const requestHash = await sha256Hex(request);
	const idempotencyKey = id.replace(":", "-");
	const approvedAt = new Date(
		approval.approved_at === undefined
			? now
			: Math.min(approval.approved_at * 1000, now),
	).toISOString();
	const perform = (attempt: number): Result => ({
		status: "perform",
		approvalRequestId: id,
		attempt,
		idempotencyKey,
		approvedAt,
		approver: approval.approver,
	});
	const known = await findPersonalAgentOperation(db, {
		id,
		organizationId: input.organizationId,
	});
	if (known?.answered) return { status: "answered", response: known.answered };
	if (known) {
		const attempt = await reclaimPersonalAgentOperation(db, {
			id,
			organizationId: input.organizationId,
			requestHash,
			repeatSafe: tool.repeatSafe === true,
			now: new Date(now).toISOString(),
		});
		return attempt === null ? { status: "outcome_unknown" } : perform(attempt);
	}

	const expires = Number(/^(\d{1,12})-/.exec(approval.revision)?.[1]);
	if (
		!Number.isSafeInteger(expires) ||
		expires * 1000 < now ||
		!timingSafeEqual(
			approval.revision,
			await signer.revision(operationId, expires, request),
		)
	)
		return ask(operationId);
	// The approval history belongs to a tedi of this organization.
	const { tediId } = parsed.data.operations!;
	if (!(await getTediByIdForOrganization(db, tediId, input.organizationId)))
		return { status: "not_offered" };
	const { principal } = input;
	const claimed = await claimPersonalAgentOperation(db, {
		id,
		organizationId: input.organizationId,
		tediId,
		description: tool.action,
		requestHash,
		details: {
			operationId,
			revision: approval.revision,
			terms,
			approver: approval.approver,
			approvedAt,
			...(approval.approver === "user" && approval.input_type
				? { inputType: approval.input_type }
				: {}),
			...(approval.reference ? { reference: approval.reference } : {}),
			clientId: principal.clientId,
			...(principal.agentId ? { agentId: principal.agentId } : {}),
			personalAgentSessionId: principal.sessionId,
			signedIn: principal.accountSubject !== undefined,
			appId: input.appId,
			toolId: input.toolId,
		},
		expiresAt: new Date(expires * 1000).toISOString(),
		resolvedBy: `personal_agent:${principal.clientId}`,
		resolution:
			approval.approver === "user"
				? "The personal agent says its user approved these terms."
				: "The personal agent approved these terms on its user's instruction.",
		now: new Date(now).toISOString(),
	});
	return claimed ? perform(1) : { status: "outcome_unknown" };
}

/** Keep the first answer so a repeated approval gets it instead of a second action. */
export async function settlePersonalAgentOperationAttempt(
	db: DbClient,
	input: z.infer<typeof PersonalAgentOperationSettlementSchema>,
) {
	const response = repeatableResponse(input.response, input.outcome);
	return {
		settled: await settlePersonalAgentOperation(db, {
			id: input.approvalRequestId,
			organizationId: input.organizationId,
			attempt: input.attempt,
			outcome: input.outcome,
			response,
			responseHash: await sha256Hex(stableStringify(response)),
			now: new Date().toISOString(),
		}),
	};
}

function repeatableResponse(
	response: PoppyOperationResponse | undefined,
	outcome: string,
): PoppyOperationResponse {
	if (response && JSON.stringify(response).length <= MAX_STORED_CHARS)
		return response;
	const refused = outcome === "refused";
	return {
		content: [
			{
				type: "text",
				text: refused
					? "The action was refused and not performed. The first response is no longer available."
					: "The action was performed. The first response is no longer available.",
			},
		],
		...(refused ? { isError: true } : {}),
	};
}
