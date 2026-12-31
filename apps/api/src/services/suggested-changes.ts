import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { opaqueKey, personKey } from "@tedix/api-contract/utils/person-key";
import {
	getMemberByCanonicalUserId,
	getMemberByUserId,
	getMembersByAnyUserId,
	listActiveMemberSubjects,
} from "@tedix/db/queries/member-reads";
import {
	noteOutputSuggestionDecision,
	noteOutputSuggestions,
} from "@tedix/db/queries/output-comments";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import type { BaseContext } from "../rpc/orpc";

type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;
type Person = { by: string; name: string };

const tenantOf = (context: BaseContext) =>
	context.headers.get("X-Tedix-Tenant-Id") ?? context.user?.dct;

/** The same organization member whose name appears on the person's comments. */
export async function suggestionAuthorName(
	context: BaseContext,
	organizationId: string,
): Promise<string | undefined> {
	const subject = context.authType === "user" ? context.user?.sub : undefined;
	if (!subject) return undefined;
	const { db, userId } = context;
	const member =
		(userId &&
			(await getMemberByCanonicalUserId(db, organizationId, userId))) ||
		(await getMemberByUserId(db, organizationId, subject));
	const name = member?.name?.trim();
	return name && !name.includes("@") ? name : "Teammate";
}

/** Who a signed-in person is on the changes they suggest, as in the live room. */
export async function suggesterOf(
	context: BaseContext,
	organizationId: string,
): Promise<Person | undefined> {
	const id = context.authType === "user" ? context.user?.sub : undefined;
	const tenantId = tenantOf(context);
	if (!id || !tenantId) return undefined;
	const [by, name] = await Promise.all([
		personKey(tenantId, "human", id),
		suggestionAuthorName(context, organizationId),
	]);
	return name === undefined ? undefined : { by, name };
}

/**
 * The document with what turns its text into that of `wanted` as suggestions by
 * a tedi, in place of what it suggested for the same comment thread before.
 * Null when suggestions cannot say the whole change.
 */
export async function suggestForThread(
	context: BaseContext,
	{ organizationId, tediId }: { organizationId: string; tediId: string },
	threadId: string,
	content: DocumentContent,
	wanted: DocumentContent,
): Promise<DocumentContent | null> {
	const [by, [tedi], { withTextSuggested }] = await Promise.all([
		opaqueKey(`comment-thread:${tediId}:${threadId}`),
		listTediDisplayNamesByIds(context.db, {
			organizationId,
			ids: [tediId],
		}),
		import("@tedix/document-model/saved"),
	]);
	return withTextSuggested(content, wanted, {
		by,
		name: tedi?.displayName ?? tedi?.name ?? "Tedi",
		at: new Date().toISOString(),
	});
}

/** Everyone with an open suggestion in a document, and the names they carry. */
function suggesters(content: OsOutputContent): Map<string, Set<string>> {
	const found = new Map<string, Set<string>>();
	const note = (value: unknown) => {
		const { by, name } = (value ?? {}) as Partial<Person>;
		if (by) found.set(by, (found.get(by) ?? new Set()).add(name ?? ""));
	};
	const visit = (node: OsRichTextNode) => {
		for (const mark of node.marks ?? [])
			if (/^suggest(Insert|Delete|Format)$/.test(mark.type)) note(mark.attrs);
		for (const one of Object.values(node.attrs?.suggest ?? {})) note(one);
		node.content?.forEach(visit);
	};
	if (content?.kind === "document") content.suggested?.content.forEach(visit);
	return found;
}

/**
 * Whether `after` differs from `before` only in what `me` suggests: the text
 * and everyone else's suggestions are as they were.
 */
export async function onlySuggests(
	before: OsOutputContent,
	after: OsOutputContent,
	me: Person,
): Promise<boolean> {
	if (before.kind !== "document" || after.kind !== "document") return false;
	const rest = ({ suggested: _suggested, ...content }: DocumentContent) =>
		JSON.stringify(content);
	if (rest(before) !== rest(after)) return false;
	// Under their own name, or the one they had when they suggested it.
	const names = (content: DocumentContent) =>
		suggesters(content).get(me.by) ?? new Set();
	const earlier = names(before);
	for (const name of names(after))
		if (name !== me.name && !earlier.has(name)) return false;
	const [
		{ documentSchema },
		{ carrySuggestions },
		{ withoutSuggestions, withoutThoseOf },
	] = await Promise.all([
		import("@tedix/document-model/schema"),
		import("@tedix/document-model/suggestions"),
		import("@tedix/document-model/suggestion-marks"),
	]);
	const schema = documentSchema();
	try {
		const parse = (content: DocumentContent) => {
			const text = schema.nodeFromJSON(content.richText);
			if (!content.suggested) return text;
			const suggested = schema.nodeFromJSON(content.suggested);
			suggested.check();
			return carrySuggestions(suggested, text);
		};
		const text = schema.nodeFromJSON(after.richText);
		// Beside the text there is nothing but suggestions on it.
		const { suggested } = after;
		if (
			suggested &&
			!withoutSuggestions(schema.nodeFromJSON(suggested)).eq(text)
		)
			return false;
		return withoutThoseOf(parse(after), me.by).eq(
			withoutThoseOf(parse(before), me.by),
		);
	} catch {
		return false;
	}
}

/**
 * Tells the person who made a document that someone has started to suggest
 * changes in it: once per person until they have looked, not per edit.
 */
export async function announceSuggestions(
	context: BaseContext,
	output: OsOutputRow,
	before: OsOutputContent,
	after: OsOutputContent,
	reviewRevision?: number,
): Promise<void> {
	const { organizationId, createdById } = output;
	const tenantId = tenantOf(context);
	if (!tenantId || before.kind !== "document" || after.kind !== "document")
		return;
	const known = suggesters(before);
	const started = [...suggesters(after).keys()].filter((by) => !known.has(by));
	const readerId = context.authType === "user" ? context.userId : undefined;
	const decisions =
		reviewRevision !== undefined && readerId && before.suggested
			? (await import("@tedix/document-model/saved")).savedSuggestionDecisions(
					before,
					after,
				)
			: [];
	const maker =
		started.length && output.createdByKind === "user"
			? (
					await getMembersByAnyUserId(context.db, organizationId, [createdById])
				).get(createdById)
			: undefined;
	const makerId =
		maker?.status === "active" && maker.kind === "human" ? maker.userId : null;
	if (!makerId && !decisions.length) return;
	// In a live document one person's save also holds what others suggested.
	const members = await listActiveMemberSubjects(context.db, organizationId);
	const people = new Map(
		await Promise.all(
			members.map(
				async (member) =>
					[
						await personKey(tenantId, "human", member.subject),
						member.userId,
					] as const,
			),
		),
	);
	const scope = { organizationId, outputId: output.id };
	for (const by of started) {
		const userId = people.get(by);
		if (makerId && userId && userId !== makerId)
			await noteOutputSuggestions(
				context.db,
				scope,
				{ authorType: "user", authorId: userId },
				makerId,
			);
	}
	if (readerId && reviewRevision !== undefined) {
		const told = new Set([readerId]);
		for (const { by, decision, index } of decisions) {
			const userId = people.get(by);
			if (!userId || told.has(userId)) continue;
			told.add(userId);
			await noteOutputSuggestionDecision(
				context.db,
				scope,
				{ authorType: "user", authorId: readerId },
				userId,
				decision,
				{ revision: reviewRevision, index },
			);
		}
	}
}
