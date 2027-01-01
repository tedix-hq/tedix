import { implement, ORPCError } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type PrepareWorkspaceChatCorrection,
	WorkspaceChatCorrectionDraftSchema,
	WorkspaceChatCorrectionSendSchema,
} from "@tedix/api-contract/schemas/workspace-chat-turn";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { searchOrganizationPeople } from "@tedix/db/queries/os-collaborators/people";
import { announceUnreadChange } from "@tedix/db/core-store/work-change";
import { getUserConfig, putUserConfig } from "@tedix/db/queries/user-configs";
import { workspaceChatCorrectionKey } from "@tedix/db/queries/workspace-chat-corrections";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";
import { createContext } from "../context";
import { requireOrgId } from "../org-scope";
import { AUTHZ, userHoldsPermission } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { deterministicUuidFromKeyedDigest } from "./kernel/runtime-shared";
import { readVisibleOutputRevision } from "./os-output-access";
import { requireSharedOutput } from "./workspace-guards";

const correction = implement(osWorkspacesContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(osAudit(OS_WORKSPACES_AUDIT)).conversations;

type Source = Pick<
	ReturnType<typeof WorkspaceChatCorrectionSendSchema.parse>,
	"workspaceId" | "turnId" | "outputId"
>;

function unavailable() {
	return createError(
		ErrorCodes.NOT_FOUND,
		"This correction or its source is unavailable.",
	);
}

function humanSubject(context: BaseContext) {
	const subject = context.user?.sub;
	if (
		!subject ||
		context.authType !== "user" ||
		context.browserAgentSeat ||
		context.externalAgentPrincipalId ||
		context.ownerHostSessionId ||
		context.userMembershipKind !== "human"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A signed-in person must choose and send this correction.",
		);
	return subject;
}

async function checkChat(context: BaseContext, workspaceId: string) {
	const { workspace } = await requireWorkspaceCollaboratorAccess(
		context,
		workspaceId,
		"app.chat",
	);
	if (workspace.organizationId !== requireOrgId(context)) throw unavailable();
}

async function checkSource(context: BaseContext, outputId: string) {
	const output = await requireSharedOutput(
		context,
		outputId,
		"comment",
		"outputs.read",
	);
	if (output.status !== "active") throw unavailable();
	await readVisibleOutputRevision(context, output);
}

async function linksFor(
	context: BaseContext,
	input: Source,
	conversationId?: string,
) {
	await checkChat(context, input.workspaceId);
	const runtime = requireWorkspaceRuntime(context.env);
	const scope = {
		organizationId: requireOrgId(context),
		workspaceId: input.workspaceId,
	};
	const turn = await runtime.readTurn(scope, input.turnId);
	if (turn?.status !== "finished" || !turn.text?.trim()) throw unavailable();
	if (conversationId && turn.conversationId !== conversationId)
		throw unavailable();
	if (!(await runtime.hasConversation(scope, turn.conversationId)))
		throw unavailable();
	await checkSource(context, input.outputId);
	const search = new URLSearchParams({
		conversation: `ws:${input.workspaceId}:${turn.conversationId}`,
		message: input.turnId,
	});
	return { answer: `/chat?${search}`, source: `/outputs/${input.outputId}` };
}

async function memberAccessContext(
	context: BaseContext,
	organizationId: string,
	subject: string,
) {
	const member = await getMemberByUserId(context.db, organizationId, subject);
	if (
		member?.status !== "active" ||
		member.kind !== "human" ||
		!member.userId ||
		!member.descopeUserId
	)
		return null;
	// The resource checks use the live member and no caller credentials.
	const access = {
		...createContext(
			new Request("https://workspace.internal/correction-access"),
			context.env,
			undefined,
			context.db,
		),
		organizationId,
		authType: "user" as const,
		user: { sub: member.descopeUserId, iss: "", exp: 0 },
		userId: member.userId,
		userRole: member.role,
		userPermissionOverrides: member.customPermissions ?? [],
		organizationMembership: { ...member, subject: member.descopeUserId },
	};
	return userHoldsPermission(access, "os:read") ? access : null;
}

async function eligibleMember(
	context: BaseContext,
	input: Source,
	subject: string,
	sender: string,
) {
	const candidate = await memberAccessContext(
		context,
		requireOrgId(context),
		subject,
	);
	if (
		!candidate ||
		candidate.user.sub === sender ||
		candidate.userId === context.userId
	)
		return null;
	try {
		await checkChat(candidate, input.workspaceId);
		await checkSource(candidate, input.outputId);
		return { id: candidate.userId, subject: candidate.user.sub };
	} catch (error) {
		if (
			error instanceof ORPCError &&
			(error.code === "FORBIDDEN" || error.code === "NOT_FOUND")
		)
			return null;
		throw error;
	}
}

function draftKey(organizationId: string, userId: string, id: string) {
	return {
		userId,
		namespace: `os.chat-correction-drafts:${organizationId}`,
		key: id,
	};
}

/** Only the workspace service supplies the sender and conversation from the active turn. */
export async function prepareWorkspaceChatCorrection(
	env: CloudflareEnv,
	input: PrepareWorkspaceChatCorrection,
) {
	const { organizationId, senderSubject, conversationId, ...draft } = input;
	const base = createContext(
		new Request("https://workspace.internal/prepare-correction"),
		env,
	);
	const context = await memberAccessContext(
		base,
		organizationId,
		senderSubject,
	);
	if (!context) throw unavailable();
	const record = WorkspaceChatCorrectionDraftSchema.parse(draft);
	const links = await linksFor(context, record, conversationId);
	const id = crypto.randomUUID();
	const key = draftKey(organizationId, context.userId, id);
	const saved = await putUserConfig(context.db, {
		...key,
		value: record,
		expectedRevision: 0,
	});
	if (!saved.ok) throw unavailable();
	return { form: `${links.answer}&correctionDraft=${id}` };
}

export const workspaceChatCorrectionProcedures = {
	readCorrectionDraft: correction.readCorrectionDraft
		.use(AUTHZ.osRead)
		.handler(async ({ context, input }) => {
			humanSubject(context);
			if (!context.userId) throw unavailable();
			const key = draftKey(requireOrgId(context), context.userId, input.id);
			const draft = WorkspaceChatCorrectionDraftSchema.safeParse(
				(await getUserConfig(context.db, key))?.value,
			);
			if (!draft.success) throw unavailable();
			await linksFor(context, draft.data);
			return draft.data;
		}),
	correctionRecipients: correction.correctionRecipients
		.use(AUTHZ.osRead)
		.handler(async ({ context, input }) => {
			const sender = humanSubject(context);
			await linksFor(context, input);
			const people = await searchOrganizationPeople(context.db, {
				organizationId: requireOrgId(context),
				query: input.query,
				excludeUserId: sender,
				limit: 20,
			});
			const matches = await Promise.all(
				people.map(async (person) => {
					if (person.principalKind !== "user") return [];
					const member = await eligibleMember(
						context,
						input,
						person.userId,
						sender,
					);
					return member
						? [
								{
									id: member.subject,
									name: person.name || person.email,
									email: person.email,
								},
							]
						: [];
				}),
			);
			return { people: matches.flat() };
		}),
	sendCorrection: correction.sendCorrection
		.use(AUTHZ.osRead)
		.handler(async ({ context, input }) => {
			const sender = humanSubject(context);
			await linksFor(context, input);
			const receiver = await eligibleMember(
				context,
				input,
				input.recipientId,
				sender,
			);
			if (!receiver) throw unavailable();
			const organizationId = requireOrgId(context);
			const id = await deterministicUuidFromKeyedDigest(
				"workspace-chat-correction",
				JSON.stringify([
					organizationId,
					context.userId,
					receiver.id,
					input.requestId,
				]),
			);
			const key = workspaceChatCorrectionKey(
				{ organizationId, userId: receiver.id },
				id,
			);
			const record = { ...input };
			// One persisted row is both the correction and its Inbox notice.
			const saved = await putUserConfig(context.db, {
				...key,
				value: record,
				expectedRevision: 0,
			});
			if (!saved.ok) {
				const { read: _read, ...previous } =
					(await getUserConfig(context.db, key))?.value ?? {};
				const prior = WorkspaceChatCorrectionSendSchema.safeParse(previous);
				if (
					!prior.success ||
					JSON.stringify(prior.data) !== JSON.stringify(record)
				)
					throw createError(
						ErrorCodes.CONFLICT,
						"This correction has already been submitted with different details.",
					);
			} else announceUnreadChange(organizationId, { userId: receiver.id });
			return { delivered: true as const };
		}),
	readCorrection: correction.readCorrection
		.use(AUTHZ.osRead)
		.handler(async ({ context, input }) => {
			humanSubject(context);
			const organizationId = requireOrgId(context);
			if (!context.userId) throw unavailable();
			const key = workspaceChatCorrectionKey(
				{ organizationId, userId: context.userId },
				input.id,
			);
			const { read: _read, ...value } =
				(await getUserConfig(context.db, key))?.value ?? {};
			const record = WorkspaceChatCorrectionSendSchema.safeParse(value);
			if (!record.success) throw unavailable();
			try {
				return {
					...(await linksFor(context, record.data)),
					note: record.data.note,
				};
			} catch (error) {
				if (
					error instanceof ORPCError &&
					(error.code === "FORBIDDEN" || error.code === "NOT_FOUND")
				)
					throw unavailable();
				throw error;
			}
		}),
};
