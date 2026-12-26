/// <reference path="../../worker-configuration.d.ts" />

import { RelationTypeSchema } from "@tedix/api-contract/schemas/memory-graph";
import type { DbClient } from "@tedix/db/client";
import {
	FIELDS_NOT_IN_GRAPH,
	insertRecoveredFacts,
	readFactRecoveryState,
	type RecoveredFact,
	type RecoveredLink,
} from "@tedix/db/queries/graph-projection/fact-recovery";
import {
	FACT_PRIORITIES,
	FACT_VISIBILITIES,
} from "@tedix/db/schema/memory-fact-policy";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import * as z from "zod";
import {
	edgeIdWithoutOwn,
	type GraphFactCopy,
	readGraphFactCopies,
} from "../integrations/graph-record-reads";
import { createError, ErrorCodes } from "../rpc/orpc";
import { graphFactCopyPrefix } from "./graph-fact-copy-prefix";

const optionalText = z
	.string()
	.nullish()
	.transform((value) => value ?? null);
const count = z.number().int().nonnegative().default(0);

/** Every property the graph update writes on a fact, as the main database takes it. */
const FactPropertiesSchema = z.object({
	id: z.string().min(1),
	tediId: optionalText,
	domainId: optionalText,
	content: z.string().min(1),
	summary: optionalText,
	factType: z.string().min(1),
	confidence: z.number(),
	validTo: optionalText,
	archivedAt: optionalText,
	priority: z
		.enum(FACT_PRIORITIES)
		.nullish()
		.transform((value) => value ?? null),
	// A fact saved without a visibility is shown to nobody but its owner.
	visibility: z
		.enum(FACT_VISIBILITIES)
		.nullish()
		.transform((value) => value ?? "private"),
	accessCount: count,
	usageCount: count,
	createdAt: optionalText,
	updatedAt: optionalText,
}) satisfies z.ZodType<RecoveredFact>;

const LinkPropertiesSchema = z.object({
	id: z.string().min(1).nullish(),
	strength: z.number().default(0.5),
	context: optionalText,
	// The graph keeps the link's creation date under this name.
	updatedAt: optionalText,
});

const SavedCopySchema = z.object({
	version: z.literal(1),
	organizationId: z.string(),
	facts: z.array(
		z.object({
			id: z.string(),
			properties: z.record(z.string(), z.unknown()),
			relationships: z.array(
				z.object({
					graphId: z.string(),
					type: z.string(),
					direction: z.enum(["outgoing", "incoming"]),
					properties: z.record(z.string(), z.unknown()),
					other: z.object({
						labels: z.array(z.string()),
						id: z.string().nullable(),
					}),
				}),
			),
		}),
	),
}) satisfies z.ZodType<{ facts: GraphFactCopy[] }>;

type Scope = { env: CloudflareEnv; organizationId: string; factIds: string[] };

/** Copy the named facts out of the graph. Changes no database. */
export async function saveGraphFacts({ env, organizationId, factIds }: Scope) {
	const ids = [...new Set(factIds)];
	const facts = await readGraphFactCopies(env, { organizationId, ids });
	const found = new Set(facts.map((fact) => fact.id));

	const relationshipTypes = new Map<string, string>();
	const emptyProperties: Record<string, number> = {};
	for (const fact of facts) {
		for (const link of fact.relationships)
			relationshipTypes.set(link.graphId, link.type);
		for (const name of Object.keys(FactPropertiesSchema.shape))
			if ((fact.properties[name] ?? "") === "")
				emptyProperties[name] = (emptyProperties[name] ?? 0) + 1;
	}
	const relationshipCounts: Record<string, number> = {};
	for (const type of relationshipTypes.values())
		relationshipCounts[type] = (relationshipCounts[type] ?? 0) + 1;

	return {
		object:
			facts.length > 0
				? await writeCopy(env.R2_BUCKET, organizationId, facts)
				: null,
		found: [...found],
		notFound: ids.filter((id) => !found.has(id)),
		relationshipCounts,
		emptyProperties,
	};
}

/** The key holds the hash, so a second save of the same facts finds its copy. */
async function writeCopy(
	bucket: R2Bucket,
	organizationId: string,
	facts: GraphFactCopy[],
) {
	const body = new TextEncoder().encode(
		JSON.stringify({
			version: 1,
			organizationId,
			facts,
		} satisfies z.input<typeof SavedCopySchema>),
	);
	const sha256 = await sha256Hex(body);
	const key = `${graphFactCopyPrefix(organizationId)}${sha256}.json`;
	const written = await bucket.put(key, body, {
		httpMetadata: { contentType: "application/json" },
		onlyIf: { etagDoesNotMatch: "*" },
		sha256,
	});
	await readCopy(bucket, { organizationId, objectKey: key, sha256 });
	return { key, sha256, bytes: body.byteLength, created: written !== null };
}

async function readCopy(
	bucket: R2Bucket,
	input: { organizationId: string; objectKey: string; sha256: string },
) {
	if (!input.objectKey.startsWith(graphFactCopyPrefix(input.organizationId)))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The object key is not a saved copy of this organization",
		);
	const object = await bucket.get(input.objectKey);
	if (!object)
		throw createError(ErrorCodes.NOT_FOUND, "The saved copy does not exist");
	const body = await object.arrayBuffer();
	if ((await sha256Hex(body)) !== input.sha256)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The saved copy does not match this SHA-256",
		);
	const copy = SavedCopySchema.safeParse(
		JSON.parse(new TextDecoder().decode(body)),
	);
	if (!copy.success || copy.data.organizationId !== input.organizationId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The file is not a saved copy of this organization's facts",
		);
	return copy.data.facts;
}

type Refusal = {
	id: string;
	reason:
		| "not_in_saved_copy"
		| "id_in_use"
		| "value_not_accepted"
		| "tedi_missing"
		| "domain_missing"
		| "link_mismatch";
	detail: string | null;
};

/**
 * The next graph update rebuilds these two links from the fact's properties.
 * A fact whose links say something else would lose them.
 */
const REBUILT_LINKS = { OWNED_BY: "tediId", IN_DOMAIN: "domainId" } as const;

function readSavedFact(copy: GraphFactCopy): RecoveredFact | Refusal {
	const parsed = FactPropertiesSchema.safeParse(copy.properties);
	if (!parsed.success || parsed.data.id !== copy.id)
		return {
			id: copy.id,
			reason: "value_not_accepted",
			detail: String(parsed.error?.issues[0]?.path[0] ?? "id"),
		};
	for (const link of copy.relationships) {
		const property = REBUILT_LINKS[link.type as keyof typeof REBUILT_LINKS];
		if (
			property &&
			link.direction === "outgoing" &&
			link.other.id !== parsed.data[property]
		)
			return { id: copy.id, reason: "link_mismatch", detail: link.type };
	}
	return parsed.data;
}

const linkKey = (link: {
	sourceFactId: string;
	targetFactId: string;
	relationType: string;
}) => JSON.stringify([link.sourceFactId, link.targetFactId, link.relationType]);

/** The saved links between two facts, once each. */
function readSavedLinks(copies: readonly GraphFactCopy[]): RecoveredLink[] {
	const links = new Map<string, RecoveredLink>();
	for (const copy of copies)
		for (const saved of copy.relationships) {
			const type = RelationTypeSchema.safeParse(saved.type.toLowerCase());
			const other = saved.other.id;
			if (!type.success || !saved.other.labels.includes("Fact") || !other)
				continue;
			const [sourceFactId, targetFactId] =
				saved.direction === "outgoing" ? [copy.id, other] : [other, copy.id];
			const { id, updatedAt, ...values } = LinkPropertiesSchema.parse(
				saved.properties,
			);
			const link = {
				...values,
				id: id ?? edgeIdWithoutOwn(sourceFactId, saved.type, targetFactId),
				sourceFactId,
				targetFactId,
				relationType: type.data,
				createdAt: updatedAt,
			};
			if (!links.has(linkKey(link))) links.set(linkKey(link), link);
		}
	return [...links.values()];
}

/** Decide what a restore inserts and what it refuses, against the database now. */
async function planRestore(
	db: DbClient,
	organizationId: string,
	ids: string[],
	copies: GraphFactCopy[],
) {
	const copyById = new Map(copies.map((copy) => [copy.id, copy]));
	const named = ids.flatMap((id) => copyById.get(id) ?? []);
	const saved = new Map(named.map((copy) => [copy.id, readSavedFact(copy)]));
	const readable = [...saved.values()].flatMap((fact) =>
		"reason" in fact ? [] : fact,
	);
	const links = readSavedLinks(named);
	const state = await readFactRecoveryState(db, {
		organizationId,
		factIds: [
			...new Set([
				...ids,
				...links.flatMap((link) => [link.sourceFactId, link.targetFactId]),
			]),
		],
		tediIds: [...new Set(readable.flatMap((fact) => fact.tediId ?? []))],
		domainIds: [...new Set(readable.flatMap((fact) => fact.domainId ?? []))],
		links,
	});

	const facts: RecoveredFact[] = [];
	const alreadyPresent: string[] = [];
	const refused: Refusal[] = [];
	for (const id of ids) {
		const fact = saved.get(id);
		const refuse = (reason: Refusal["reason"], detail: string | null = null) =>
			refused.push({ id, reason, detail });
		if (!fact) refuse("not_in_saved_copy");
		else if (state.facts.get(id) === true) alreadyPresent.push(id);
		else if (state.facts.get(id) === false) refuse("id_in_use");
		else if ("reason" in fact) refused.push(fact);
		else if (fact.tediId && !state.tediIds.has(fact.tediId))
			refuse("tedi_missing", fact.tediId);
		else if (fact.domainId && !state.domainIds.has(fact.domainId))
			refuse("domain_missing", fact.domainId);
		else facts.push(fact);
	}

	const inserting = new Set(facts.map((fact) => fact.id));
	const willExist = (id: string) => inserting.has(id) || state.facts.get(id);
	const presentLinks = new Set(state.edges.map(linkKey));
	const usedLinkIds = new Set(state.edges.map((edge) => edge.id));
	const newLinks: RecoveredLink[] = [];
	const alreadyPresentLinks: RecoveredLink[] = [];
	const refusedLinks: (RecoveredLink & {
		reason: "fact_missing" | "id_in_use";
	})[] = [];
	for (const link of links) {
		if (presentLinks.has(linkKey(link))) alreadyPresentLinks.push(link);
		else if (!willExist(link.sourceFactId) || !willExist(link.targetFactId))
			refusedLinks.push({ ...link, reason: "fact_missing" });
		else if (usedLinkIds.has(link.id))
			refusedLinks.push({ ...link, reason: "id_in_use" });
		else {
			usedLinkIds.add(link.id);
			newLinks.push(link);
		}
	}
	return {
		facts,
		alreadyPresent,
		refused,
		newLinks,
		alreadyPresentLinks,
		refusedLinks,
		totals: state.totals,
	};
}

/** A link without its context, which can quote a fact. */
const linkName = (link: RecoveredLink) => ({
	id: link.id,
	sourceFactId: link.sourceFactId,
	targetFactId: link.targetFactId,
	relationType: link.relationType,
});

/** Put saved facts back, or with `write: false` say what that would do. */
export async function restoreGraphFacts(
	input: Scope & {
		db: DbClient;
		objectKey: string;
		sha256: string;
		write: boolean;
	},
) {
	const { db, env, organizationId, write } = input;
	const copies = await readCopy(env.R2_BUCKET, input);
	const plan = await planRestore(
		db,
		organizationId,
		[...new Set(input.factIds)],
		copies,
	);
	const inserted = plan.facts.map((fact) => fact.id);
	const result = {
		written: write,
		facts: {
			before: plan.totals.facts,
			after: plan.totals.facts + inserted.length,
		},
		links: {
			before: plan.totals.links,
			after: plan.totals.links + plan.newLinks.length,
		},
		inserted,
		alreadyPresent: plan.alreadyPresent,
		refused: plan.refused,
		insertedLinks: plan.newLinks.map(linkName),
		alreadyPresentLinks: plan.alreadyPresentLinks.map(linkName),
		refusedLinks: plan.refusedLinks.map((link) => ({
			...linkName(link),
			reason: link.reason,
		})),
		notSaved: FIELDS_NOT_IN_GRAPH,
	};
	if (!write) return result;

	let done: Awaited<ReturnType<typeof insertRecoveredFacts>>;
	try {
		done = await insertRecoveredFacts(db, {
			organizationId,
			facts: plan.facts,
			links: plan.newLinks,
		});
	} catch {
		// The database error can quote the fact, so it goes no further.
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The restore did not finish. It writes everything or nothing; run a preview to see which, then try again.",
		);
	}
	// An id inserted by someone else since the check was left alone.
	const late = inserted.filter((id) => !done.factIds.has(id));
	const lateLinks = result.insertedLinks.filter(
		(link) => !done.linkIds.has(link.id),
	);
	return {
		...result,
		facts: { before: done.before.facts, after: done.after.facts },
		links: { before: done.before.links, after: done.after.links },
		inserted: inserted.filter((id) => done.factIds.has(id)),
		alreadyPresent: [...result.alreadyPresent, ...late],
		insertedLinks: result.insertedLinks.filter((link) =>
			done.linkIds.has(link.id),
		),
		alreadyPresentLinks: [...result.alreadyPresentLinks, ...lateLinks],
	};
}
