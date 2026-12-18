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
import { generateDecisionCard } from "./decision-card-generator";
import { decisionCardProducerContext } from "./decision-card-prompt";
import { cardReaderPreferences } from "./decision-card-reader-preferences";
import {
	decisionCardSubject,
	NEXT_STEP_BODY,
	nextStepCard,
	subjectIssues,
	subjectLine,
} from "./decision-card-subject";
import {
	checkDecisionCardCopy,
	decisionCardFaceText,
	decisionCardFallbackTitle,
	hasRelativeCardDates,
	recommendationIssues,
	renderDecisionCardDates,
} from "@tedix/api-contract/utils/decision-card-copy";
import type { DecisionCardPresentation } from "@tedix/api-contract/schemas/decision-card-presentation";
import { missingDecisionFaceFacts } from "./decision-card-face-facts";
import type { DecisionCardModelInput } from "./decision-card-copy-model";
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
const FACE_WRITER_REVISION = 4;

function displayDeckCard(
	card: DeckCard,
	presentation: DeckCard["presentation"],
	unavailable = false,
): DeckCard {
	// A card whose writing failed shows its fixed fallback face, never an empty one.
	presentation ??= unavailable ? fallbackDeckCardFace(card) : null;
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

/** The first whole sentence of a source line; decision text is never cut mid-sentence. */
function firstSentence(value: unknown) {
	if (typeof value !== "string") return null;
	const line = value.replace(/\s+/gu, " ").trim();
	const sentence = /^.+?[.!?。！？](?=\s|$)/u.exec(line)?.[0] ?? line;
	return sentence || null;
}

/**
 * When the writer cannot meet the copy checks, the face is assembled from the
 * decision's own fields: why now, what yes does, and its recommendation. A face
 * that still fails a check gives way to fallbackDeckCardFace.
 */
function deterministicDeckCardFace(
	card: DeckCard,
	source: ReturnType<typeof deckCardWritingSource>,
): DecisionCardPresentation | null {
	const decision = card.decision;
	if (!decision) return null;
	const step = nextStepCard(source);
	const approve = decision.options.find(
		(option) => option.intent === "approve",
	);
	const proposal = firstSentence(decision.proposal)?.replace(
		/[.!?。！？]+$/u,
		"",
	);
	const context = firstSentence(decision.whyNow);
	const body = step
		? NEXT_STEP_BODY[step]
		: firstSentence(approve?.consequence);
	const recommendation = firstSentence(decision.recommendation);
	const whyMe =
		firstSentence(source.metadata.reason) ?? "This decision was sent to you.";
	if (!proposal || !context || !body || !recommendation) return null;
	const sentence = (line: string) =>
		/[.!?。！？]$/u.test(line) ? line : `${line}.`;
	const face = DecisionCardPresentationSchema.options[1].safeParse({
		version: 2,
		title: `${proposal}?`,
		context,
		story: `${sentence(context)} ${sentence(body)}`,
		whyMe,
		body,
		recommendation,
		effectStatus: "known",
	});
	if (!face.success) return null;
	const copy = face.data;
	const facts = {
		...decision,
		options: decision.options.map(({ effect: _, ...option }) => option),
	};
	if (
		containsCardSecret(copy) ||
		checkDecisionCardCopy(copy).length ||
		recommendationIssues(copy).length ||
		hasRelativeCardDates(JSON.stringify(copy)) ||
		missingDecisionFaceFacts(copy, facts).length ||
		!faceKeepsSubject(copy, source)
	)
		return null;
	return copy;
}

/** Fixed, plain lines per card source for the fallback face. */
const FALLBACK_LINES = {
	factory: {
		context: "A suggested next step is ready for review.",
		body: "Records whether this suggestion helps; nothing is sent.",
		effectStatus: "known",
	},
	workApproval: {
		context: "A task is paused until this is approved.",
		body: "Records your approval only; it does not finish the task.",
		effectStatus: "known",
	},
	runtimeApproval: {
		context: "A saved action is paused until it is approved.",
		body: "Lets the saved action go ahead as Details describe.",
		effectStatus: "unknown",
	},
	request: {
		context: "Someone is waiting on your answer.",
		body: "Records your answer for whoever asked.",
		effectStatus: "known",
	},
} as const;
const FALLBACK_TITLE = "Review this request?";
const FALLBACK_WHY_ME = "This was sent to you.";
const FALLBACK_RECOMMENDATION = "Open Details first to see the full request.";

/**
 * The face shown when neither the writer nor the decision's own fields give a
 * checked face: the request's own title, or a fixed one, with plain lines for
 * its source. It points the reader to Details, so it is shown but not saved,
 * and the writer is retried on its normal schedule.
 */
export function fallbackDeckCardFace(
	card: DeckCard,
	source = deckCardWritingSource(card),
): DecisionCardPresentation | null {
	const lines = card.factory
		? FALLBACK_LINES.factory
		: card.workApproval
			? FALLBACK_LINES.workApproval
			: card.runtimeApproval
				? FALLBACK_LINES.runtimeApproval
				: FALLBACK_LINES.request;
	const step = nextStepCard(source);
	const body = step ? NEXT_STEP_BODY[step] : lines.body;
	const subject = decisionCardSubject(source);
	const named = subject && !subject.isReader ? subjectLine(subject) : null;
	const context = named ?? lines.context;
	// Two or three sentences: a two-sentence reminder body leaves room for one.
	const story = `${context} ${body}`;
	const sourceTitle = decisionCardFallbackTitle(
		source.subject,
		copySpec.fields.title.maxLength - 1,
	).replace(/[.!?。！？]+$/u, "");
	const titles = [`${sourceTitle}?`, FALLBACK_TITLE];
	const whyMes = [firstSentence(source.metadata.reason), FALLBACK_WHY_ME];
	for (const title of titles)
		for (const whyMe of whyMes) {
			if (!whyMe) continue;
			const face = DecisionCardPresentationSchema.options[1].safeParse({
				version: 2,
				title,
				context,
				story,
				whyMe,
				body,
				recommendation: FALLBACK_RECOMMENDATION,
				effectStatus: lines.effectStatus,
			});
			if (
				face.success &&
				!containsCardSecret(face.data) &&
				!checkDecisionCardCopy(face.data).length &&
				!hasRelativeCardDates(JSON.stringify(face.data)) &&
				!subjectIssues(face.data, subject).length
			)
				return face.data;
		}
	return null;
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
	const timedOut = sameSource && stored.value.timedOut === true;
	const previousAttempts =
		sameSource && typeof stored.value.attempts === "number"
			? stored.value.attempts
			: sameSource && stored.value.failed
				? 1
				: 0;
	// Explicit retries and writer updates may reset other failures. Once a
	// fingerprint times out, all callers share its remaining retry budget.
	const resetFailure =
		sameSource &&
		!timedOut &&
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
		value: { fingerprint, attempts, timedOut, retryAt: Date.now() + 60000 },
	});
	if (!claim.ok) return null;
	// A rejected draft the writer repairs on its second try is not a failure.
	const rejections: string[] = [];
	let modelInput: DecisionCardModelInput | undefined;
	const generated = await generateDecisionCard(
		context,
		{
			...source,
			orgId,
			targetId: viewerId,
		},
		(reason) => rejections.push(reason),
		{
			timeoutMs: 20000,
			requireContext: true,
			requireStory: true,
			compactPrompt: true,
			skipRepair: timedOut,
			onModelInput: (input) => {
				modelInput = input;
			},
		},
	);
	const written =
		generated &&
		generated.version === 2 &&
		generated.context &&
		!checkDecisionCardCopy(generated).length
			? generated
			: null;
	const presentation = written ?? deterministicDeckCardFace(card, source);
	const fallback = presentation ? null : fallbackDeckCardFace(card, source);
	const rejection = rejections.at(-1);
	if (!written) {
		const shown = presentation ?? fallback;
		// Model, input size and retry metadata are safe to log without card copy.
		console.warn(
			shown
				? "[decision-card-face] model copy rejected; deterministic face shown"
				: "[decision-card-face] generation failed",
			{
				event: shown
					? "decision_card_face.model_copy_rejected"
					: "decision_card_face.generation_failed",
				// The last rejection is the one the card ended on; count failures by it.
				reason:
					rejection ?? (generated ? "final_copy_check" : "no_draft_returned"),
				checks: rejections,
				cardType: source.metadata.decisionClass,
				kind: card.kind,
				fingerprint,
				generationAttempt: attempts,
				...modelInput,
			},
		);
	}
	if (!presentation) {
		onUnavailable?.();
		await putUserConfig(context.db, {
			...key,
			expectedRevision: claim.row.revision,
			value: {
				fingerprint,
				attempts,
				timedOut:
					timedOut ||
					rejection === "model_timeout" ||
					rejection === "model_timeout:budget",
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
