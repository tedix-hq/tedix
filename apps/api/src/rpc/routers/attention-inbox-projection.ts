import { getOrganizationDomain } from "@tedix/db/queries/organization-domains";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import type { ViewInput } from "../../services/attention-projection";
import { requireOrgId } from "../org-scope";
import type { BaseContext } from "../orpc";

async function attentionOsOrigin(
	context: BaseContext,
): Promise<string | undefined> {
	const organizationId = requireOrgId(context);
	const [organization, domain] = await Promise.all([
		getOrganizationProfile(context.db, organizationId),
		getOrganizationDomain(context.db, organizationId),
	]);
	if (domain?.status === "active" && domain.providerHostnameId)
		return `https://${domain.hostname}`;
	if (!organization || !/^[a-z0-9][a-z0-9-]*$/.test(organization.slug))
		return undefined;
	try {
		const origin = new URL(context.env.OS_URL);
		if (origin.protocol !== "https:" || origin.username || origin.password)
			return undefined;
		origin.hostname = `${organization.slug}.${origin.hostname}`;
		return origin.origin;
	} catch {
		return undefined;
	}
}

export async function showDeck(context: BaseContext, input: ViewInput) {
	const { loadDeckProjection } =
		await import("../../services/attention-projection");
	const [{ deckDisplayCard }, { attentionMarkdown }] = await Promise.all([
		import("@tedix/api-contract/utils/attention-deck-card"),
		import("@tedix/api-contract/utils/attention-markdown"),
	]);
	const projection = await loadDeckProjection(context, input);
	const { prepareDeckCardFaces } =
		await import("../../services/deck-card-face-batch");
	const visible = await prepareDeckCardFaces(
		context,
		projection.cards.slice(0, input.limit),
		projection.model,
	);
	const osOrigin = await attentionOsOrigin(context);
	const cards = visible.map((card, index) =>
		deckDisplayCard(
			card,
			index,
			{
				gadgetId: input.gadgetId,
				timeZone: input.timeZone,
				osOrigin,
			},
			projection.config.routing,
		),
	);
	if (!projection.complete) for (const card of cards) card.actions = [];
	return {
		cards,
		needsYou: [],
		updates: [],
		complete: projection.complete,
		observedAt: projection.observedAt,
		empty: cards.length === 0,
		notice: projection.complete
			? ""
			: "Some sources could not be read. Reload before deciding.",
		markdown: attentionMarkdown(cards, projection.complete),
	};
}

export async function showFeed(context: BaseContext, input: ViewInput) {
	const { loadForYouProjection } =
		await import("../../services/attention-for-you");
	const [{ feedDisplayCard }, { attentionMarkdown }] = await Promise.all([
		import("@tedix/api-contract/utils/attention-feed-card"),
		import("@tedix/api-contract/utils/attention-markdown"),
	]);
	const projection = await loadForYouProjection(context, input);
	const osOrigin = await attentionOsOrigin(context);
	const cards = projection.items.map((item) => feedDisplayCard(item, osOrigin));
	return {
		cards,
		needsYou: cards.filter((_, index) => projection.items[index]!.needsAction),
		updates: cards.filter((_, index) => !projection.items[index]!.needsAction),
		complete: projection.complete,
		incompleteSources: projection.incompleteSources,
		observedAt: projection.observedAt,
		empty: cards.length === 0,
		notice: projection.complete
			? ""
			: `Some sources could not be read: ${(projection.incompleteSources ?? []).join(", ")}. Reload for all of Activity.`,
		markdown: attentionMarkdown(cards, projection.complete),
	};
}

export async function listDeckCards(
	context: BaseContext,
	input: ViewInput,
	useStoredFaces: boolean,
) {
	const started = performance.now();
	const { loadDeckProjection } =
		await import("../../services/attention-projection");
	const { cards, count, complete, observedAt, model, sweepReceipt, phases } =
		await loadDeckProjection(context, input);
	const projectionMs = performance.now() - started;
	const { loadDeckPipelineStatus } =
		await import("../../services/deck-pipeline-status");
	const pipelineStarted = performance.now();
	const pipeline = loadDeckPipelineStatus(
		context,
		model?.config,
		undefined,
		sweepReceipt,
	).then((status) => {
		console.info("deck_read_phase", {
			event: "deck_read_pipeline",
			durationMs: performance.now() - pipelineStarted,
		});
		return status;
	});
	const rawVisible = cards.slice(0, input.limit);
	const facesStarted = performance.now();
	let visible;
	if (useStoredFaces || context.waitUntil) {
		const { storedDeckCardFaces } =
			await import("../../services/deck-card-face-display");
		visible = await storedDeckCardFaces(rawVisible);
		if (!useStoredFaces && context.waitUntil) {
			context.waitUntil(
				// Defer face preparation past the response turn so its CPU and
				// DB work do not stall HTTP serialization or inflate core_store_scope.
				new Promise<void>((resolve) => setTimeout(resolve, 0)).then(
					async () => {
						const prepareStarted = performance.now();
						const { prepareDeckCardFaces } =
							await import("../../services/deck-card-face-batch");
						return prepareDeckCardFaces(context, rawVisible, model).finally(
							() => {
								console.info("deck_read_phase", {
									event: "deck_prepare_faces",
									durationMs: performance.now() - prepareStarted,
								});
							},
						);
					},
				),
			);
		}
	} else {
		const { prepareDeckCardFaces } =
			await import("../../services/deck-card-face-batch");
		visible = await prepareDeckCardFaces(context, rawVisible, model).finally(
			() => {
				console.info("deck_read_phase", {
					event: "deck_prepare_faces",
					durationMs: performance.now() - facesStarted,
				});
			},
		);
	}
	const facesMs = performance.now() - facesStarted;
	const status = await pipeline;
	console.info("deck_read", {
		event: "deck_read",
		projectionMs,
		facesMs,
		totalMs: performance.now() - started,
		count: visible.length,
		inventoryMs: phases.inventoryMs,
		readsMs: phases.readsMs,
		projectMs: phases.projectMs,
		qualificationMs: phases.qualificationMs,
		rankMs: phases.rankMs,
	});
	return {
		cards: visible,
		count,
		complete,
		observedAt,
		pipeline: status,
	};
}
