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
import * as z from "zod";
import {
	edgeIdWithoutOwn,
	type GraphRecordCopy,
} from "../integrations/graph-record-reads";
import { createError, ErrorCodes } from "../rpc/orpc";
import { readGraphRecordCopy, saveGraphRecords } from "./graph-record-copy";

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

type Scope = { env: CloudflareEnv; organizationId: string; factIds: string[] };

/** Copy the named facts out of the graph. Changes no database. */
export const saveGraphFacts = ({ env, organizationId, factIds }: Scope) =>
	saveGraphRecords({
		env,
		organizationId,
		kind: "fact",
		ids: factIds,
		properties: Object.keys(FactPropertiesSchema.shape),
	});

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

function readSavedFact(copy: GraphRecordCopy): RecoveredFact | Refusal {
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
function readSavedLinks(copies: readonly GraphRecordCopy[]): RecoveredLink[] {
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
	copies: GraphRecordCopy[],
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
	const copies = await readGraphRecordCopy(env.R2_BUCKET, {
		...input,
		kind: "fact",
	});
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
