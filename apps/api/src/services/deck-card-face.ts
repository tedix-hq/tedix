import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import { AttentionOfferedChoicesSchema } from "@tedix/api-contract/schemas/attention";
import {
	getUserConfig,
	listUserConfigsByKeys,
	putUserConfig,
} from "@tedix/db/queries/user-configs";
import type { UserConfig } from "@tedix/db/schema/user-configs";
import { toJsonRecord } from "@tedix/db/utils/json";
import { currentDeckCuration } from "@tedix/api-contract/utils/deck-curator";
import { laneHoldFace } from "@tedix/api-contract/utils/lane-hold-decision";
import { workApprovalDecision } from "@tedix/api-contract/utils/work-approval-decision";
import { getCardRevision } from "@tedix/db/queries/work-items/card-revisions";
import type { BaseContext } from "../rpc/orpc";
import { requireOrgId } from "../rpc/org-scope";
import {
	cardReaderPreferences,
	decisionCardProducerContext,
	generateDecisionCard,
} from "./decision-card-generator";
import {
	decisionCardSubject,
	NEXT_STEP_BODY,
	nextStepCard,
	subjectIssues,
} from "./decision-card-subject";
import {
	checkDecisionCardCopy,
	decisionCardFaceText,
	decisionCardFallbackTitle,
	renderDecisionCardDates,
} from "@tedix/api-contract/utils/decision-card-copy";
import {
	formatDraftPreferences,
	loadDraftPreferenceBase,
	readDraftPreferences,
	withDecisionLearningConfig,
	type DraftPreferenceBase,
} from "./decision-learning";
import type { DecisionLearningModel } from "@tedix/api-contract/schemas/decision-learning";
import { saveDecisionCardPresentation } from "@tedix/db/queries/work-items/card-presentation";
import {
	bindCardPresentationSource,
	cardPresentationSourceFingerprint,
} from "./card-presentation-source";

type ReaderPreferences = Awaited<ReturnType<typeof cardReaderPreferences>>;

const RETRY_DELAYS = [60000, 300000, 1800000] as const;
const FACE_WRITER_REVISION = 2;

function displayDeckCard(
	card: DeckCard,
	presentation: DeckCard["presentation"],
	unavailable = false,
): DeckCard {
	const rendered = presentation
		? renderDecisionCardDates(
				presentation,
				[card.dueAt, card.deadline].filter((date): date is string =>
					Boolean(date),
				),
			)
		: null;
	return {
		...card,
		presentation: presentation ?? null,
		label: rendered?.title ?? decisionCardFallbackTitle(card.label),
		faceText:
			!presentation && unavailable
				? copySpec.unavailableFace
				: decisionCardFaceText(rendered, card.decision?.confidence ?? null),
	};
}

/** Stored recipient copy can render without preferences, cache reads or model calls. */
export async function storedDeckCardFaces(cards: DeckCard[]) {
	return Promise.all(
		cards.map(async (card) => {
			const request = card.interaction?.request;
			const source = deckCardWritingSource(card);
			const copy = DecisionCardPresentationSchema.safeParse(
				request?.metadata.cardPresentation,
			).data;
			const valid =
				request &&
				copy?.version === 2 &&
				!containsCardSecret(source) &&
				!containsCardSecret(copy) &&
				copy.sourceFingerprint ===
					(await cardPresentationSourceFingerprint(request)) &&
				!checkDecisionCardCopy(copy).length &&
				faceKeepsSubject(copy, source);
			return displayDeckCard(card, valid ? copy : null);
		}),
	);
}

export async function prepareDeckCardFaces(
	context: BaseContext,
	cards: DeckCard[],
	model?: DecisionLearningModel,
	retry = false,
) {
	const unavailable = new Set<string>();
	const deferred = new Set<string>();
	const writingContexts = new Map<
		string | undefined,
		Promise<[string, ReaderPreferences]>
	>();
	let readerPreferences: Promise<ReaderPreferences> | undefined;
	let draftPreferenceBase: Promise<DraftPreferenceBase | null> | undefined;
	const writingContext = (card: DeckCard) => async () => {
		const classId = card.decision?.classId;
		let pending = writingContexts.get(classId);
		if (!pending) {
			const viewerId = context.descopeUserId ?? context.userId ?? null;
			const orgId = requireOrgId(context);
			readerPreferences ??= cardReaderPreferences(context.db, orgId, viewerId);
			draftPreferenceBase ??= model?.config
				? withDecisionLearningConfig(context.db, orgId, model.config, () =>
						loadDraftPreferenceBase(context.db, orgId, viewerId),
					)
				: loadDraftPreferenceBase(context.db, orgId, viewerId);
			pending = Promise.all([
				draftPreferenceBase.then((base) =>
					formatDraftPreferences(base, classId),
				),
				readerPreferences,
			]);
			writingContexts.set(classId, pending);
		}
		return pending;
	};
	let storedConfigs: Promise<Map<string, UserConfig>> | undefined;
	const readStoredConfig = (key: {
		userId: string;
		namespace: string;
		key: string;
	}): Promise<UserConfig | null> => {
		if (!storedConfigs) {
			const orgId = requireOrgId(context);
			storedConfigs = listUserConfigsByKeys(context.db, {
				userId: key.userId,
				namespace: key.namespace,
				keys: cards.map((card) => `${orgId}:${card.id}`),
			}).then((rows) => new Map(rows.map((row) => [row.key, row])));
		}
		return storedConfigs.then((rows) => rows.get(key.key) ?? null);
	};
	const faces = await Promise.all(
		cards.map((card) =>
			prepareDeckCardFace(
				context,
				card,
				false,
				model,
				() => unavailable.add(card.id),
				() => deferred.add(card.id),
				retry,
				writingContext(card),
				readStoredConfig,
			),
		),
	);
	const missing = cards
		.map((card, index) => ({ card, index }))
		.filter(({ card, index }) => !faces[index] && !deferred.has(card.id))
		.slice(0, 3);
	const generation = Promise.all(
		missing.map(async ({ card, index }) => {
			const face = await prepareDeckCardFace(
				context,
				card,
				true,
				model,
				() => unavailable.add(card.id),
				undefined,
				retry,
				writingContext(card),
			);
			if (!context.waitUntil) faces[index] = face;
		}),
	).catch(() => {});
	// RPC hosts without an execution context must finish the bounded work before returning.
	if (context.waitUntil) context.waitUntil(generation);
	else await generation;
	return cards.map((card, index) =>
		displayDeckCard(card, faces[index], unavailable.has(card.id)),
	);
}

/** What a task approval asks and what each answer does, in the words the card's buttons use. */
function workApprovalSource(row: NonNullable<DeckCard["workApproval"]>) {
	const { what, ifApproved, ifRejected } = workApprovalDecision({
		action: row.proposal.action,
		proposal: row.proposal.proposal,
		taskTitle: row.workItem.title,
	});
	return {
		action: row.proposal.action,
		rationale: row.proposal.requestRationale,
		task: row.workItem.title,
		request: what,
		ifApproved,
		ifRejected,
	};
}

/** Display-only source. Never send saved tool arguments or executable effects to the writer. */
function deckCardWritingSource(card: DeckCard) {
	const request = card.interaction?.request;
	return {
		subject: request?.subject ?? card.label,
		prompt:
			(typeof request?.metadata.cardContent === "string"
				? request.metadata.cardContent
				: request?.prompt) ??
			(card.factory
				? `${card.factory.why}\nDraft: ${card.factory.draft}\nSource: ${card.factory.sourceText}`
				: card.workApproval
					? JSON.stringify(workApprovalSource(card.workApproval))
					: card.runtimeApproval
						? JSON.stringify({
								description: card.runtimeApproval.description,
								question: card.runtimeApproval.review.operatorQuestion,
								summary: card.runtimeApproval.review.summary,
							})
						: copySpec.unknownConsequence),
		kind: card.kind,
		metadata: {
			absoluteDates: { dueAt: card.dueAt, deadline: card.deadline },
			reason: request?.metadata.reason,
			sourceOptions: AttentionOfferedChoicesSchema.safeParse(request?.metadata)
				.data?.decisionCard?.options,
			producerContext: card.factory
				? copySpec.producerContext.factory
				: card.workApproval
					? copySpec.producerContext.workApproval
					: card.runtimeApproval
						? copySpec.producerContext.runtimeApproval
						: decisionCardProducerContext(request?.metadata ?? {}),
			decisionClass: card.decision?.classId ?? card.kind,
			decisionDeck: card.decision
				? {
						...card.decision,
						options: card.decision.options.map(
							({ effect: _, ...option }) => option,
						),
					}
				: undefined,
			// Who is affected and whether a click performs the step shape the face.
			laneNudge: request?.metadata.laneNudge,
			cardSubject: request?.metadata.cardSubject,
		},
	};
}

/** A saved face that misnames who is affected, or promises a reminder's effect, is regenerated. */
function faceKeepsSubject(
	copy: {
		title: string;
		context?: string;
		body: string;
		recommendation: string;
	},
	source: ReturnType<typeof deckCardWritingSource>,
) {
	const step = nextStepCard(source);
	return (
		!subjectIssues(copy, decisionCardSubject(source)).length &&
		(!step || copy.body === NEXT_STEP_BODY[step])
	);
}

/** Per-person display projection in the existing personalization store, guarded against duplicate model work. */
export async function prepareDeckCardFace(
	context: BaseContext,
	card: DeckCard,
	generate = true,
	_model?: DecisionLearningModel,
	onUnavailable?: () => void,
	onDeferred?: () => void,
	retry = false,
	writingContext?: () => Promise<[string, ReaderPreferences]>,
	readStoredConfig?: (key: {
		userId: string;
		namespace: string;
		key: string;
	}) => Promise<UserConfig | null>,
) {
	// A runner's hold card has a fixed summary that matches its answers; no
	// model writes it and nothing is stored per person.
	const holdFace = card.interaction && laneHoldFace(card.interaction.request);
	if (holdFace) return holdFace;
	if (!context.userId) return null;
	const orgId = requireOrgId(context);
	const source = deckCardWritingSource(card);
	if (containsCardSecret(source)) {
		onUnavailable?.();
		onDeferred?.();
		return null;
	}
	const existing = DecisionCardPresentationSchema.safeParse(
		card.interaction?.request.metadata.cardPresentation,
	).data;
	const demoEnv = context.env as CloudflareEnv & {
		TEDIX_LOCAL_DEMO_ENABLED?: string;
		TEDIX_DEMO_SENDING_OFF?: string;
	};
	// Offline sample cards already carry authored copy; never invoke a model to rewrite it.
	if (
		demoEnv?.ENVIRONMENT === "development" &&
		demoEnv.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
		demoEnv.TEDIX_DEMO_SENDING_OFF === "true" &&
		card.interaction?.request.metadata.sampleData === true
	)
		return existing ?? null;
	const request = card.interaction?.request;
	const curation = currentDeckCuration(request?.metadata);
	if (
		request &&
		curation?.revision &&
		existing?.version === 2 &&
		[context.userId, context.descopeUserId].includes(request.requestedFromId) &&
		existing.sourceFingerprint ===
			(await cardPresentationSourceFingerprint(request)) &&
		!checkDecisionCardCopy(existing).length &&
		faceKeepsSubject(existing, source)
	) {
		const revision = await getCardRevision(
			context.db,
			orgId,
			request.id,
			curation.revision,
		);
		let faceAfter: unknown;
		try {
			faceAfter = revision?.summary
				? (JSON.parse(revision.summary) as { faceAfter?: unknown }).faceAfter
				: undefined;
		} catch {
			faceAfter = undefined;
		}
		const corrected = DecisionCardPresentationSchema.safeParse(faceAfter).data;
		// An explicit recipient correction takes precedence over generated writing preferences.
		if (
			revision?.actorType === "user" &&
			[context.userId, context.descopeUserId].includes(revision.actorId) &&
			corrected &&
			JSON.stringify(corrected) === JSON.stringify(existing)
		)
			return existing;
	}
	const viewerId = context.descopeUserId ?? context.userId;
	const [preferences, readerPreferences] = await (writingContext
		? writingContext()
		: Promise.all([
				readDraftPreferences(
					context.db,
					orgId,
					viewerId,
					card.decision?.classId,
				),
				cardReaderPreferences(context.db, orgId, viewerId),
			]));
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			JSON.stringify({
				source,
				copySpec,
				preferences,
				readerPreferences,
				requestVersion: card.interaction?.request.version,
			}),
		),
	);
	const fingerprint = [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	const key = {
		userId: context.userId,
		namespace: "decision-card-face.v1",
		key: `${orgId}:${card.id}`,
	};
	const stored = await (readStoredConfig
		? readStoredConfig(key)
		: getUserConfig(context.db, key));
	const sameSource = stored?.value.fingerprint === fingerprint;
	const previousAttempts =
		sameSource && typeof stored.value.attempts === "number"
			? stored.value.attempts
			: sameSource && stored.value.failed
				? 1
				: 0;
	// A user retry resets failed work, but never steals an in-flight claim.
	// Retry failures from the previous writer once under the new writer.
	const resetFailure =
		sameSource &&
		stored.value.failed === true &&
		(retry || stored.value.writerRevision !== FACE_WRITER_REVISION);
	if (sameSource) {
		if (stored.value.failed && !resetFailure) onUnavailable?.();
		const copy = DecisionCardPresentationSchema.safeParse(
			stored.value.presentation,
		).data;
		if (
			copy?.version === 2 &&
			copy.context &&
			copy.story &&
			copy.whyMe &&
			!checkDecisionCardCopy(copy).length &&
			faceKeepsSubject(copy, source)
		)
			return copy;
		if (
			!resetFailure &&
			(previousAttempts > RETRY_DELAYS.length ||
				(typeof stored.value.retryAt === "number" &&
					stored.value.retryAt > Date.now()))
		) {
			onDeferred?.();
			return null;
		}
	}
	if (!generate) return null;
	const attempts = (resetFailure ? 0 : previousAttempts) + 1;
	const claim = await putUserConfig(context.db, {
		...key,
		expectedRevision: stored?.revision ?? 0,
		value: { fingerprint, attempts, retryAt: Date.now() + 60000 },
	});
	if (!claim.ok) return null;
	const presentation = await generateDecisionCard(
		context,
		{
			...source,
			orgId,
			targetId: viewerId,
		},
		(reason) =>
			console.warn("[decision-card-face] generation failed", { reason }),
		{ timeoutMs: 20000, requireContext: true, requireStory: true },
	);
	if (
		!presentation ||
		presentation.version !== 2 ||
		!presentation.context ||
		checkDecisionCardCopy(presentation).length
	) {
		onUnavailable?.();
		await putUserConfig(context.db, {
			...key,
			expectedRevision: claim.row.revision,
			value: {
				fingerprint,
				attempts,
				retryAt: RETRY_DELAYS[attempts - 1]
					? Date.now() + RETRY_DELAYS[attempts - 1]!
					: 0,
				failed: true,
				writerRevision: FACE_WRITER_REVISION,
			},
		});
		return null;
	}
	if (
		card.interaction &&
		[context.userId, context.descopeUserId].includes(
			card.interaction.request.requestedFromId,
		)
	) {
		const request = card.interaction.request;
		const saved = await saveDecisionCardPresentation(context.db, {
			orgId,
			requestId: request.id,
			personId: request.requestedFromId,
			expectedVersion: request.version,
			presentation: await bindCardPresentationSource(presentation, request),
		});
		if (!saved) return null;
	}
	const saved = await putUserConfig(context.db, {
		...key,
		expectedRevision: claim.row.revision,
		value: toJsonRecord({ fingerprint, presentation }),
	});
	return saved.ok ? presentation : null;
}
