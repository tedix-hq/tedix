/**
 * Counts saved rows that name a billing read, in the stores agents and apps
 * keep in this Worker (Work bb615848). Only counts leave a store.
 */
import { sessionKeyFromTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import {
	type BillingReadPage,
	type BillingReadPosition,
	type BillingReadSlice,
	countBillingReads,
	countInParts,
	countInStores,
	type StorePart,
} from "@tedix/api-contract/utils/billing-read-counts";
import {
	durableObjectIdFromName,
	durableObjectIdFromString,
	durableObjectNamespace,
	durableObjectStubByName,
} from "@tedix/worker-kit/durable-objects";
import * as z from "zod";
import { REGISTERED_COMPUTER_PREFIX } from "./computer-codemode-routing";
import { ConversationFacet } from "./conversation-facet";
import type { AgentTediDO } from "./do";
import { durableCodemodeRuntimeName } from "./durable-codemode-runtime-name";
import { releaseOnExit } from "./rpc-lifetime";
import { countRepositoryBillingReads } from "./repository-billing-reads";
import { refuseFleetOperatorRequest } from "./fleet-operator-request";
import { withholdQuotingChatRows } from "./withheld-billing-figures";

/** Fleet-scoped: a paused or retired agent has no host that resolves. */
export const BILLING_READ_COUNTS_PATH = "/__internal/billing-read-counts";

const From = z.strictObject({
	table: z.string(),
	after: z.string(),
	part: z.string().optional(),
});
const Input = z.discriminatedUnion("store", [
	z.strictObject({
		store: z.enum(["computers", "apps", "calls"]),
		objects: z.array(z.string().min(1)).max(100),
		from: From.optional(),
	}),
	z.strictObject({
		store: z.literal("repositories"),
		cursor: z.string().optional(),
	}),
	z.strictObject({
		store: z.literal("agents"),
		objects: z.array(z.string().min(1)).max(100),
		/** An agent's object has to be opened by its name, when it has one. */
		names: z.array(z.string().min(1)).max(50_000),
		from: From.optional(),
	}),
	z.strictObject({
		store: z.literal("chats"),
		objects: z
			.array(
				z.strictObject({
					agentName: z.string().min(1),
					conversationId: z.string().min(1),
				}),
			)
			.max(100),
		/** Also take the quoted answers out; the originals stay in the chat. */
		withhold: z.boolean().default(false),
		from: From.optional(),
	}),
]);

interface CodeRuns {
	billingReadCounts(from?: BillingReadPosition): Promise<BillingReadSlice>;
}

/**
 * What a run was given and how it ended. A redelivery compares these exactly,
 * or only asks whether they are there; no read returns their text.
 */
const RUN_PROOF =
	/^(?:runtime-admission-|tedix:pi:|workflow-image-cleanup:|computer-|wfctx:|facet-dispatch-)/;

/**
 * An agent's own store, and the record of code it ran on each computer. Quoted
 * answers in the agent's store are taken out on the way.
 */
export async function countAgentBillingReads(
	ctx: DurableObjectState,
	from?: BillingReadPosition,
): Promise<BillingReadSlice> {
	const parts: StorePart[] = [
		{
			id: "",
			name: "agent",
			read: (at) =>
				countBillingReads(
					ctx.storage,
					at,
					(table, keys) => withholdQuotingChatRows(ctx.storage, table, keys),
					(key) => RUN_PROOF.test(key),
				),
		},
	];
	const { exports, facets } = ctx as DurableObjectState & {
		exports: { CodemodeRuntime: unknown };
		facets: { get(name: string, start: () => { class: unknown }): CodeRuns };
	};
	for (const [key] of ctx.storage.kv.list({
		prefix: REGISTERED_COMPUTER_PREFIX,
	})) {
		const name = await durableCodemodeRuntimeName(
			`computer-${key.slice(REGISTERED_COMPUTER_PREFIX.length)}`,
		);
		parts.push({
			id: name,
			name: "code runs",
			read: (at) =>
				facets
					.get(`codemode:${name}`, () => ({ class: exports.CodemodeRuntime }))
					.billingReadCounts(at),
		});
	}
	return countInParts(parts, from);
}

/** One saved conversation of an agent, or nothing when it is gone. */
export async function countChatBillingReads(
	host: Pick<AgentTediDO, "state" | "subAgent" | "hasSubAgent">,
	conversationId: string,
	from?: BillingReadPosition,
	withhold = false,
): Promise<BillingReadSlice> {
	const name = sessionKeyFromTediConversationId({
		conversationId,
		tediRef: host.state.slug,
	}).replace(/[^a-zA-Z0-9_-]/g, "_");
	if (!host.hasSubAgent("ConversationFacet", name)) return { counts: [] };
	const facet = await host.subAgent(ConversationFacet, name);
	using _facet = releaseOnExit(facet);
	return facet.billingReadCounts(from, withhold);
}

function countPage(
	input: Exclude<z.infer<typeof Input>, { store: "repositories" }>,
	env: Cloudflare.Env,
): Promise<BillingReadPage> {
	if (input.store === "chats")
		return countInStores(input.objects, input.from, (chat, from) =>
			durableObjectStubByName(
				env.TEDI_AGENT,
				env,
				chat.agentName,
			).chatBillingReadCounts(chat.conversationId, from, input.withhold),
		);
	if (input.store === "agents") {
		const names = new Map(
			input.names.map((name) => [
				durableObjectIdFromName(env.TEDI_AGENT, env, name).toString(),
				name,
			]),
		);
		return countInStores(input.objects, input.from, (id, from) => {
			const name = names.get(id);
			return (
				name
					? durableObjectStubByName(env.TEDI_AGENT, env, name)
					: durableObjectNamespace(env.TEDI_AGENT, env).get(
							durableObjectIdFromString(env.TEDI_AGENT, env, id),
						)
			).billingReadCounts(from);
		});
	}
	const binding = {
		apps: env.WORKSPACE_APP_HOST,
		computers: env.TEDI_COMPUTER_WORKSPACE,
		calls: env.VOICE_CALL,
	}[input.store];
	return countInStores(input.objects, input.from, (id, from) =>
		(
			durableObjectNamespace(binding as typeof env.WORKSPACE_APP_HOST, env).get(
				durableObjectIdFromString(
					binding as typeof env.WORKSPACE_APP_HOST,
					env,
					id,
				),
			) as unknown as CodeRuns
		).billingReadCounts(from),
	);
}

/** Operator call from the API's count of every store. */
export async function handleBillingReadCounts(
	request: Request,
	env: Cloudflare.Env,
): Promise<Response> {
	const refused = await refuseFleetOperatorRequest(request, env);
	if (refused) return refused;
	const input = Input.safeParse(await request.json().catch(() => null));
	if (!input.success)
		return Response.json(
			{ ok: false, error: "invalid_input" },
			{ status: 400 },
		);
	return Response.json({
		ok: true,
		...(await (input.data.store === "repositories"
			? countRepositoryBillingReads(env, input.data.cursor)
			: countPage(input.data, env))),
	});
}
