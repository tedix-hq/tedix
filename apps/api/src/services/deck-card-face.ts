import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import type { DecisionLearningModel } from "@tedix/api-contract/schemas/decision-learning";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { checkDecisionCardCopy } from "@tedix/api-contract/utils/decision-card-copy-validation";
import { currentDeckCuration } from "@tedix/api-contract/utils/deck-curator";
import { laneHoldFace } from "@tedix/api-contract/utils/lane-hold-decision";
import { getUserConfig, putUserConfig } from "@tedix/db/queries/user-configs";
import { saveDecisionCardPresentation } from "@tedix/db/queries/work-items/card-presentation";
import { getCardRevision } from "@tedix/db/queries/work-items/card-revisions";
import type { UserConfig } from "@tedix/db/schema/user-configs";
import { toJsonRecord } from "@tedix/db/utils/json";
import { requireOrgId } from "../rpc/org-scope";
import type { BaseContext } from "../rpc/orpc";
import {
	bindCardPresentationSource,
	cardPresentationSourceFingerprint,
} from "./card-presentation-source";
import {
	deterministicDeckCardFace,
	fallbackDeckCardFace,
} from "./deck-card-face-fallback";
import {
	deckCardWritingSource,
	faceKeepsSubject,
} from "./deck-card-face-source";
import type { DecisionCardModelInput } from "./decision-card-copy-model";
import { generateDecisionCard } from "./decision-card-generator";
import { cardReaderPreferences } from "./decision-card-reader-preferences";
import { readDraftPreferences } from "./decision-learning";
import { sha256Hex } from "@tedix/worker-kit/crypto";

type ReaderPreferences = Awaited<ReturnType<typeof cardReaderPreferences>>;

const RETRY_DELAYS = [60000, 300000, 1800000] as const;
const FACE_WRITER_REVISION = 9;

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
	// A request's creation day never changes; leaving it out keeps the
	// fingerprints of faces written before the writer received it.
	const { createdAt: _writtenOn, ...fingerprintSource } = source;
	const fingerprint = await sha256Hex(
		JSON.stringify({
			source: fingerprintSource,
			copySpec,
			preferences,
			readerPreferences,
			requestVersion: card.interaction?.request.version,
		}),
	);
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
			answerRequest: request ?? null,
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
	const logFields = async () => ({
		checks: rejections,
		cardType: source.metadata.decisionClass,
		kind: card.kind,
		faceKey: await sha256Hex(JSON.stringify(key)),
		fingerprint,
		generationAttempt: attempts,
		...modelInput,
	});
	if (!written) {
		const hasUsableCopy = Boolean(presentation ?? fallback);
		console.warn(
			hasUsableCopy
				? "[decision-card-face] model copy rejected; fallback available"
				: "[decision-card-face] no usable copy",
			{
				event: hasUsableCopy
					? "decision_card_face.model_copy_rejected"
					: "decision_card_face.generation_failed",
				reason:
					rejection ?? (generated ? "final_copy_check" : "no_draft_returned"),
				...(await logFields()),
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
	if (!saved.ok) return null;
	if (written && (rejections.length || (sameSource && stored.value.failed))) {
		console.info("[decision-card-face] model copy recovered", {
			event: "decision_card_face.model_copy_recovered",
			reason: rejection ?? "previous_generation_rejected",
			...(await logFields()),
		});
	}
	return presentation;
}
