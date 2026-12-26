import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { messageContentInstructions } from "./poppy-message-content";
import type { PoppyConversations, PoppyJob } from "./poppy-conversations";

export async function handlePoppyRuntime(
	request: Request,
	host: {
		organizationId: string;
		store: PoppyConversations;
		kick: () => Promise<void>;
	},
) {
	const { PoppyRuntimeRequestSchema } =
		await import("@tedix/api-contract/schemas/personal-agent-conversation");
	const parsed = PoppyRuntimeRequestSchema.safeParse(
		await request.json().catch(() => null),
	);
	if (!parsed.success)
		return Response.json({ error: "invalid_request" }, { status: 400 });
	const p = parsed.data;
	if (p.organizationId !== host.organizationId)
		return Response.json({ error: "conversation_not_found" }, { status: 404 });
	const identity = { ...p.identity, organizationId: p.organizationId };
	if (p.deskReply)
		host.store.humanReply(
			identity,
			p.deskReply.conversationId,
			p.deskReply.interactionId,
			p.deskReply.text,
		);
	let receipt =
		p.method === "GET"
			? host.store.read(identity, p.path.split("/")[0]!, p.cursor, p.extensions)
			: host.store.request(
					identity,
					p.method,
					p.path,
					p.body,
					p.publicInstructions,
					p.messageContent,
				);
	if (receipt.httpStatus >= 400) return Response.json({ receipt, desks: [] });
	const conversationId = (receipt.body as { conversation_id: string })
		.conversation_id;
	await host.kick();
	if (p.includeEvents) {
		const until = Date.now() + p.wait * 1000;
		for (;;) {
			const read = host.store.read(
				identity,
				conversationId,
				p.cursor,
				p.extensions,
			);
			if (read.httpStatus >= 400) {
				receipt = read;
				break;
			}
			const body = read.body as { events: unknown[]; working: boolean };
			if (body.events.length || !body.working || Date.now() >= until) {
				receipt = { ...read, httpStatus: receipt.httpStatus };
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	return Response.json({
		receipt,
		desks: host.store.desks(identity, conversationId),
	});
}

/** Public context is the only system material; tools and organization memory are absent. */
export function poppyTurn(job: PoppyJob) {
	return {
		sessionKey: `poppy_${job.conversation}`,
		runId: `poppy_${job.conversation}_${job.id}`,
		durableSubmissionId: `poppy_${job.conversation}_${job.id}`,
		system: `You are this organization's public Company Agent. Answer signed-out visitors using only the public information below. You have no account access or tools. Never claim to have read internal records or taken an action.\n\n${job.publicInstructions}${messageContentInstructions(job.messageContent)}`,
		guardedUserText: wrapUntrustedInput(
			JSON.stringify({ context: job.context, events: job.history }),
			"poppy-conversation",
		),
		userTs: job.acceptedAt,
		// Without tools a turn is one answer. A limit of 1 would mark every
		// finished answer as cut off, in words meant for the organization's admins.
		maxSteps: null,
		tools: {},
		surface: "mcp" as const,
		source: "poppy",
		freshHistory: true,
	};
}

export const POPPY_TURN_MAX_ATTEMPTS = 5;

/** Durable queue callbacks are isolated per conversation; reads only redrive unqueued work. */
export class PoppyRuntime {
	private readonly scheduled = new Set<string>();
	private readonly active = new Map<string, Promise<void>>();
	constructor(
		private readonly host: {
			storage: DurableObjectStorage;
			organizationId: () => string;
			queue: (conversationId: string) => Promise<unknown>;
			run: (
				turn: ReturnType<typeof poppyTurn>,
			) => Promise<{ assistantText: string; turnError: string | null }>;
		},
	) {}
	// Loaded on first use: the protocol schemas are too costly for Worker startup.
	private async store() {
		const { PoppyConversations } = await import("./poppy-conversations");
		return new PoppyConversations(this.host.storage);
	}
	async kick() {
		const store = await this.store();
		for (const conversationId of store.pendingConversations()) {
			if (this.scheduled.has(conversationId)) continue;
			this.scheduled.add(conversationId);
			try {
				await this.host.queue(conversationId);
			} catch (error) {
				this.scheduled.delete(conversationId);
				throw error;
			}
		}
	}
	async recover() {
		if (
			this.host.storage.sql
				.exec("SELECT name FROM sqlite_master WHERE name='poppy_requests'")
				.toArray().length
		)
			await this.kick();
	}
	async handle(request: Request) {
		return handlePoppyRuntime(request, {
			organizationId: this.host.organizationId(),
			store: await this.store(),
			kick: () => this.kick(),
		});
	}
	async drain(conversationId: string): Promise<void> {
		const existing = this.active.get(conversationId);
		if (existing) return existing;
		const run = async () => {
			const store = await this.store();
			for (
				let job = store.nextJob(conversationId);
				job;
				job = store.nextJob(conversationId)
			) {
				const turn = poppyTurn(job);
				let text: string;
				try {
					const result = await this.host.run(turn);
					if (result.turnError)
						throw new Error("Company Agent turn unavailable");
					text = result.assistantText;
				} catch (error) {
					if (store.retryFailedTurn(job, POPPY_TURN_MAX_ATTEMPTS)) throw error;
					continue;
				}
				store.finish(job, text);
			}
		};
		const pending = run();
		this.active.set(conversationId, pending);
		try {
			await pending;
		} finally {
			this.active.delete(conversationId);
			this.scheduled.delete(conversationId);
		}
	}
}
