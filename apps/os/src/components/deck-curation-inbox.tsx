import { useQuery } from "@tanstack/react-query";
import type { DeckCuratorGrantSchema } from "@tedix/api-contract/schemas/deck-curation";
import { currentDeckCuration } from "@tedix/api-contract/utils/deck-curator";
import type * as z from "zod";
import { osQuery } from "@/lib/os-query-options";
import { OS_COPY } from "@/shared/os-copy";
import { Text } from "./kumo/text";

type Grant = z.infer<typeof DeckCuratorGrantSchema>;

/** Open cards the recipient's curator ranks, least-penalized first; equal penalties keep inbox order. */
export function rankCurationRows<
	T extends { request: { metadata: Record<string, unknown> } },
>(rows: readonly T[]) {
	return rows
		.map((row, index) => ({
			row,
			index,
			penalty: currentDeckCuration(row.request.metadata)?.penalty ?? 0,
		}))
		.sort((a, b) => b.penalty - a.penalty || a.index - b.index);
}

function CurationInboxList({
	recipientId,
	gadgetId,
}: {
	recipientId: string;
	gadgetId: string;
}) {
	const copy = OS_COPY.decisionDeck.curationInbox;
	const inbox = useQuery(
		osQuery.attention.curationInbox.queryOptions({
			input: { recipientId, gadgetId },
		}),
	);
	if (!inbox.data) return null;
	const ranked = rankCurationRows(inbox.data.items);
	return (
		<section className="grid gap-2" data-deck-curation-inbox>
			<Text weight="semibold">{copy.title}</Text>
			{ranked.length === 0 ? (
				<Text tone="secondary">{copy.empty}</Text>
			) : (
				<ol className="grid gap-1">
					{ranked.map(({ row, penalty }) => (
						<li key={row.request.id} className="flex items-center gap-2">
							<Text>{row.request.subject}</Text>
							{penalty < 0 && (
								<Text role="label" tone="secondary">
									{copy.rankedLower}
								</Text>
							)}
						</li>
					))}
				</ol>
			)}
			{!inbox.data.complete && (
				<Text role="label" tone="secondary">
					{copy.incomplete}
				</Text>
			)}
		</section>
	);
}

/** The recipient's delegated curation inbox; nothing renders without an active grant for them. */
export function DeckCurationInbox({
	recipientId,
	curators,
}: {
	recipientId: string | undefined;
	curators: readonly Grant[] | undefined;
}) {
	const grant = curators?.find(
		(g) => g.enabled && g.recipientId === recipientId,
	);
	if (!recipientId || !grant) return null;
	return (
		<CurationInboxList recipientId={recipientId} gadgetId={grant.gadgetId} />
	);
}
