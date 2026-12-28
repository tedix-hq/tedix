import { asRecord } from "./is-record";

export interface ActionReceipt {
	id?: string;
	operation: string;
	actor: string;
	verified: boolean;
	url: string | null;
	state: string;
	checkedAt: string;
}

export const ACTION_RECEIPT_META_KEY = "tedix/actionReceipt";

export const ACTION_RECEIPT_INSTRUCTION =
	"After every write or action, read the exact target back through an authorized read tool. End your reply with a short receipt: what changed, the full object URL (including a sheet range or Work comment when applicable), its actual read-back state, and the authenticated actor. Use actionReceipts and completionEvidence when supplied. A successful tool return, queued run, or approval is not verified completion. If read-back is unavailable, say verification is unavailable and do not claim success or repeat the write. This also applies to Work comments from skill workflows.";

/** workItems/* writes whose result is a Case, pool or envelope, not a Work Item. */
const NON_WORK_ITEM_WRITES = new Set([
	"workItems/createCase",
	"workItems/updateCase",
	"workItems/reopenCase",
	"workItems/moveCase",
	"workItems/addCaseComment",
	"workItems/putResourcePool",
	"workItems/putBudgetEnvelope",
]);
const NON_WORK_ITEM_TOOLS =
	/^(create_work_case|update_work_case|reopen_epic|move_epic|add_work_case_comment|put_work_resource_pool|put_work_budget_envelope)$/;

/** Only explicit resource contracts select a read; never guess a provider tool. */
export function actionReadbackPlan(
	operation: string,
	args: Record<string, unknown>,
	result: unknown,
	endpoint?: string,
) {
	const data = asRecord(result);
	const name = operation.split(/\.|__/).at(-1) ?? operation;
	const output = asRecord(data?.output);
	if (
		endpoint === "workInteractions/routeOwnershipRequest" ||
		(!endpoint && name === "route_work_ownership_request")
	) {
		const route = asRecord(asRecord(data?.metadata)?.ownershipRoute);
		if (
			typeof data?.id === "string" &&
			data.id === args.requestId &&
			typeof data.workItemId === "string" &&
			typeof data.version === "number" &&
			data.requestedFromType === "user" &&
			typeof route?.recipientId === "string" &&
			route.recipientId === data.requestedFromId &&
			typeof route.routedAt === "string"
		) {
			return {
				kind: "ownershipDelivery" as const,
				tool: "get_work_ownership_delivery",
				readEndpoint: "workInteractions/readOwnershipDelivery",
				args: { requestId: data.id },
				id: data.id,
				version: data.version,
				workItemId: data.workItemId,
				recipientId: route.recipientId,
				routedAt: route.routedAt,
			};
		}
	}
	if (
		endpoint === "skills/proposeWorkshop" ||
		endpoint === "skills/create" ||
		endpoint === "skills/improve" ||
		(!endpoint &&
			/^skills\.(?:propose_workshop|create_skill|improve_skills)$/.test(
				operation,
			))
	) {
		const entry = asRecord(data?.entry);
		if (typeof entry?.id === "string" && typeof entry.revision === "number")
			return {
				tool: "get_skills",
				readEndpoint: "skills/get",
				args: { id: entry.id },
				id: entry.id,
				kind: "skill" as const,
				entry,
			};
	}
	if (
		endpoint === "support/draft" ||
		(!endpoint && name === "draft_support_answer")
	) {
		const ticket = asRecord(data?.receipt);
		const draft = asRecord(data?.draft);
		if (
			typeof ticket?.ticketId === "string" &&
			ticket.ticketId === args.ticketId &&
			typeof ticket.workItemId === "string" &&
			typeof data?.mirrorWorkItemId === "string" &&
			typeof ticket.version === "number" &&
			draft
		)
			return {
				tool: "get_support_ticket",
				readEndpoint: "support/get",
				args: { ticketId: ticket.ticketId },
				id: ticket.ticketId,
				kind: "supportDraft" as const,
				workItemId: ticket.workItemId,
				mirrorWorkItemId: data.mirrorWorkItemId,
				version: ticket.version,
				draft,
			};
	}
	if (
		endpoint === "support/review" ||
		(!endpoint && name === "record_support_review")
	) {
		if (
			typeof data?.interactionId === "string" &&
			typeof data.workItemId === "string"
		)
			return {
				tool: "get_work_interaction",
				readEndpoint: "workInteractions/get",
				args: { requestId: data.interactionId },
				id: data.interactionId,
				kind: "supportReview" as const,
				workItemId: data.workItemId,
			};
	}
	if (
		endpoint === "osAppRuntime/proposeEdit" ||
		(!endpoint && /^(propose_edit|propose_os_app_edit|proposeEdit)$/.test(name))
	) {
		const proposal = asRecord(data?.proposal);
		const workspaceId = proposal?.workspaceId;
		const documentId = proposal?.documentId;
		const documentType = proposal?.documentType;
		if (
			typeof proposal?.id === "string" &&
			typeof workspaceId === "string" &&
			typeof documentId === "string" &&
			(documentType === "gadget" || documentType === "output") &&
			typeof proposal.status === "string" &&
			typeof proposal.sequence === "number" &&
			typeof data?.previewUrl === "string"
		)
			return {
				tool: "list_os_collaboration_proposals",
				readEndpoint: "osWorkspaces/collaboration/list",
				args: { workspaceId, documentType, documentId, limit: 200 },
				id: proposal.id,
				kind: "appProposal" as const,
				workspaceId,
				documentType,
				documentId,
				sequence: proposal.sequence,
				previewUrl: data.previewUrl,
			};
	}
	if (
		/^(create|patch|revise|rename|archive|restore|set)_os_(output|document|slides|sheet_range)$/.test(
			name,
		)
	) {
		const id = output?.id ?? args.outputId;
		if (typeof id === "string")
			return {
				tool: "get_os_output",
				readEndpoint: "osWorkspaces/outputs/get",
				args: { outputId: id },
				id,
				kind: "output" as const,
			};
	}
	if (/^(create|revise|rename|archive)_os_gadget$/.test(name)) {
		const gadget = asRecord(data?.gadget);
		const id = gadget?.id ?? args.gadgetId;
		const workspaceId = gadget?.workspaceId ?? args.workspaceId;
		if (typeof id === "string" && typeof workspaceId === "string")
			return {
				tool: "get_os_gadget",
				readEndpoint: "osWorkspaces/gadgets/get",
				args: { workspaceId, gadgetId: id },
				id,
				kind: "gadget" as const,
				workspaceId,
				// A rename is verified only when the app reads back with that name.
				expectedName:
					name === "rename_os_gadget" && typeof args.name === "string"
						? args.name
						: null,
			};
	}
	if (/^(create|rename|archive|restore|update)_os_workspace$/.test(name)) {
		const id = asRecord(data?.workspace)?.id ?? data?.id ?? args.workspaceId;
		if (typeof id === "string")
			return {
				tool: "get_os_workspace",
				readEndpoint: "osWorkspaces/workspaces/get",
				args: { workspaceId: id },
				id,
				kind: "workspace" as const,
			};
	}
	if (
		endpoint === "workItems/addComment" ||
		(!endpoint &&
			(name === "add_work_item_comment" ||
				name === "work_item_comment" ||
				operation === "work.add_comment"))
	) {
		if (
			typeof args.id !== "string" ||
			!args.id ||
			typeof args.body !== "string" ||
			!args.body ||
			typeof data?.id !== "string" ||
			!data.id ||
			data.workItemId !== args.id ||
			data.body !== args.body ||
			typeof data.authorType !== "string" ||
			!data.authorType ||
			typeof data.authorId !== "string" ||
			!data.authorId
		)
			return null;
		return {
			kind: "workComment" as const,
			tool: "list_work_item_comments",
			readEndpoint: "workItems/listComments",
			args: { id: args.id },
			id: data.id,
			workItemId: args.id,
			body: args.body,
			authorType: data.authorType,
			authorId: data.authorId,
		};
	}
	if (
		(/work_item/.test(name) || endpoint?.startsWith("workItems/")) &&
		!/^(get|list|find|search|preview)_/.test(name) &&
		!(endpoint && NON_WORK_ITEM_WRITES.has(endpoint)) &&
		!NON_WORK_ITEM_TOOLS.test(name)
	) {
		const id =
			data?.workItemId ??
			asRecord(data?.workItem)?.id ??
			args.id ??
			args.workItemId ??
			data?.id;
		if (typeof id === "string")
			return {
				tool: name.startsWith("work_item_")
					? "work_item_get"
					: "get_work_items_by_id",
				readEndpoint: "workItems/getById",
				args: { id },
				id,
				kind: "work" as const,
				commentId:
					/comment/.test(name) && typeof data?.id === "string" ? data.id : null,
			};
	}
	return null;
}

export async function verifyAction(input: {
	operation: string;
	endpoint?: string;
	useDocumentCommitReceipt?: boolean;
	args: Record<string, unknown>;
	result: unknown;
	actor: string;
	origin: string;
	read: (
		tool: string,
		args: Record<string, unknown>,
		endpoint: string,
	) => Promise<unknown>;
}): Promise<ActionReceipt> {
	const receipt: ActionReceipt = {
		id: crypto.randomUUID(),
		operation: input.operation,
		actor: input.actor,
		verified: false,
		url: null,
		state: "verification unavailable",
		checkedAt: new Date().toISOString(),
	};
	// A full read-back of a large sheet repeats the whole save's storage reads
	// (2.5–5.5 s per patch on 18 Dec 2026), so Output saves that return their
	// committed revision pointer use it instead.
	if (
		input.useDocumentCommitReceipt &&
		(input.endpoint === "osWorkspaces/outputs/patchDocument" ||
			input.endpoint === "osWorkspaces/outputs/patch" ||
			input.endpoint === "osWorkspaces/outputs/setSheetRange")
	) {
		const data = asRecord(input.result);
		const output = asRecord(data?.output);
		const revision = asRecord(data?.revision);
		const id = input.args.outputId;
		if (
			typeof id === "string" &&
			output?.id === id &&
			(input.endpoint !== "osWorkspaces/outputs/patchDocument" ||
				output.kind === "document") &&
			revision &&
			// The patch answer names the revision without its outputId.
			(revision.outputId === id ||
				(input.endpoint === "osWorkspaces/outputs/patch" &&
					revision.outputId === undefined)) &&
			typeof revision.id === "string" &&
			revision.id === output.currentRevisionId &&
			typeof revision.revision === "number"
		) {
			// The workspace returned its committed pointer. An independent
			// reader may observe a later revision or have different access.
			receipt.url = new URL(`/outputs/${id}`, input.origin).href;
			receipt.state = `saved revision ${revision.revision}; independent read-back not performed`;
			return receipt;
		}
	}
	const plan = actionReadbackPlan(
		input.operation,
		input.args,
		input.result,
		input.endpoint,
	);
	if (!plan) return receipt;
	try {
		const read = asRecord(
			await input.read(plan.tool, plan.args, plan.readEndpoint),
		);
		if (read?.ok === false || read?.isError === true) return receipt;
		if (plan.kind === "workComment") {
			const comment = Array.isArray(read?.comments)
				? read.comments.map(asRecord).find((row) => row?.id === plan.id)
				: null;
			if (
				!comment ||
				comment.workItemId !== plan.workItemId ||
				comment.body !== plan.body ||
				comment.authorType !== plan.authorType ||
				comment.authorId !== plan.authorId ||
				input.actor !== `${plan.authorType}:${plan.authorId}`
			)
				return receipt;
			receipt.url = new URL(
				`/work/items/${plan.workItemId}#comment-${plan.id}`,
				input.origin,
			).href;
			receipt.state = "comment present";
			receipt.verified = true;
			return receipt;
		}
		if (plan.kind === "ownershipDelivery") {
			if (
				read?.requestId !== plan.id ||
				read.version !== plan.version ||
				read.workItemId !== plan.workItemId ||
				read.recipientId !== plan.recipientId ||
				read.routedAt !== plan.routedAt
			)
				return receipt;
			receipt.verified = true;
			receipt.url = new URL(
				`/work/items/${plan.workItemId}`,
				input.origin,
			).href;
			receipt.state = `Delivered request ${plan.id} (version ${plan.version}) to ${read.recipientName || plan.recipientId}. ${read.nextAction}`;
			return receipt;
		}
		if (plan.kind === "skill") {
			const entry = asRecord(read?.entry);
			if (
				entry?.id !== plan.id ||
				typeof entry.revision !== "number" ||
				entry.revision !== plan.entry.revision ||
				typeof entry.lifecycleState !== "string" ||
				entry.tediId !== plan.entry.tediId ||
				entry.visibility !== plan.entry.visibility ||
				entry.content !== plan.entry.content
			)
				return receipt;
			receipt.verified = true;
			receipt.url = new URL(`/skills/${plan.id}`, input.origin).href;
			receipt.state = `${entry.lifecycleState}, revision ${entry.revision}; member edit/reload unverified`;
			return receipt;
		}
		if (plan.kind === "supportDraft") {
			const ticket = asRecord(read?.receipt);
			const draft = asRecord(read?.draft);
			if (
				ticket?.ticketId !== plan.id ||
				ticket.workItemId !== plan.workItemId ||
				read?.mirrorWorkItemId !== plan.mirrorWorkItemId ||
				typeof ticket.version !== "number" ||
				ticket.version < plan.version ||
				typeof ticket.status !== "string" ||
				!draft ||
				draft.body !== plan.draft.body ||
				draft.nextStep !== plan.draft.nextStep ||
				JSON.stringify(draft.evidence) !== JSON.stringify(plan.draft.evidence)
			)
				return receipt;
			receipt.verified = true;
			receipt.url = new URL(
				`/work/items/${plan.mirrorWorkItemId}`,
				input.origin,
			).href;
			receipt.state = `draft present, version ${ticket.version}, ${ticket.status}; publication unverified`;
			return receipt;
		}
		if (plan.kind === "supportReview") {
			const request = asRecord(read?.request);
			if (
				request?.id !== plan.id ||
				request.workItemId !== plan.workItemId ||
				request.kind !== "coordination" ||
				request.requestedFromType !== "user" ||
				typeof request.prompt !== "string" ||
				!request.prompt.trim() ||
				typeof request.state !== "string"
			)
				return receipt;
			receipt.verified = true;
			receipt.url = new URL(
				`/work/items/${plan.workItemId}`,
				input.origin,
			).href;
			receipt.state = `internal review present, ${request.state}; delivery unverified`;
			return receipt;
		}
		if (plan.kind === "appProposal") {
			const proposal = Array.isArray(read?.items)
				? read.items.map(asRecord).find((item) => item?.id === plan.id)
				: null;
			if (
				!proposal ||
				proposal.workspaceId !== plan.workspaceId ||
				proposal.documentType !== plan.documentType ||
				proposal.documentId !== plan.documentId ||
				typeof proposal.status !== "string" ||
				typeof proposal.sequence !== "number" ||
				proposal.sequence < plan.sequence
			)
				return receipt;
			try {
				receipt.url = new URL(plan.previewUrl).href;
			} catch {
				receipt.url = null;
			}
			receipt.verified = true;
			receipt.state = `${proposal.status} draft ${plan.id}`;
			return receipt;
		}
		const object =
			asRecord(read?.[plan.kind === "work" ? "workItem" : plan.kind]) ?? read;
		if (object?.id !== plan.id || read?.ok === false || read?.isError === true)
			return receipt;
		const commentId = "commentId" in plan ? plan.commentId : null;
		if (
			commentId &&
			(!Array.isArray(read?.comments) ||
				!read.comments.some((comment) => asRecord(comment)?.id === commentId))
		)
			return receipt;
		const state = object.status ?? object.disposition;
		if (typeof state !== "string") return receipt;
		const expectedName = "expectedName" in plan ? plan.expectedName : null;
		if (expectedName && object.name !== expectedName) return receipt;
		const path =
			plan.kind === "work"
				? `/work/items/${plan.id}`
				: plan.kind === "output"
					? `/outputs/${plan.id}`
					: plan.kind === "gadget"
						? `/workspace/${plan.workspaceId}?workpiece=gadget:${plan.id}`
						: `/workspace/${plan.id}`;
		let origin = input.origin;
		if (plan.kind === "workspace" || plan.kind === "gadget") {
			const workspace =
				plan.kind === "workspace"
					? read
					: asRecord(
							await input.read(
								"get_os_workspace",
								{ workspaceId: plan.workspaceId },
								"osWorkspaces/workspaces/get",
							),
						);
			if (typeof workspace?.url !== "string") return receipt;
			origin = new URL(workspace.url).origin;
		}
		receipt.url = new URL(path, origin).href;
		if (plan.kind === "output" && typeof input.args.startRow === "number")
			receipt.url += `?row=${input.args.startRow + 1}`;
		if (commentId) receipt.url += `#comment-${commentId}`;
		receipt.verified = true;
		receipt.state = expectedName ? `${state}, named “${expectedName}”` : state;
		const revision = asRecord(read?.currentRevision);
		if (typeof revision?.revision === "number")
			receipt.state += `, revision ${revision.revision}`;
	} catch {
		// The write already ran. A failed verification must never trigger a retry.
	}
	return receipt;
}

export function renderActionReceipt(
	receipt: Pick<
		ActionReceipt,
		"operation" | "actor" | "verified" | "url" | "state"
	>,
): string {
	return `${receipt.operation}: ${receipt.verified ? "checked" : "unverified"}; ${receipt.state}${receipt.url ? `; ${receipt.url}` : ""}; actor: ${receipt.actor}.`;
}
