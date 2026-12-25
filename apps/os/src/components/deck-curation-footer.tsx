import { LIVE_QUERY_META } from "@/lib/live-meta";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "./confirm-dialog";
import { LoadError } from "./kumo/alert";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { formatPercent, useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import { OS_COPY } from "@/shared/os-copy";
import { Button } from "./kumo/button";
import { Text } from "./kumo/text";

/** "Last cleaned HH:MM", the staleness alarm, week-1 numbers and removable learned rules. */
export function DeckCurationFooter() {
	useOsFormattingPreferences();
	const copy = OS_COPY.decisionDeck.pipeline;
	const client = useQueryClient();
	const status = useQuery({
		...osQuery.attention.getDeckPipelineStatus.queryOptions({ input: {} }),
		meta: LIVE_QUERY_META,
	});
	const [pendingRule, setPendingRule] = useState<{
		id: string;
		sentence: string;
	} | null>(null);
	const remove = useMutation({
		mutationFn: (ruleId: string) => osApi.attention.removeDeckRule({ ruleId }),
		onSuccess: async () => {
			setPendingRule(null);
			await client.invalidateQueries({ queryKey: osQuery.attention.key() });
		},
	});
	const data = status.data;
	if (!data) {
		if (!status.error) return null;
		return (
			<footer data-deck-curation>
				<LoadError
					title={copy.loadFailed}
					error={status.error}
					onRetry={() => status.refetch()}
					retrying={status.isRefetching}
				/>
			</footer>
		);
	}
	const metrics = data.metrics;
	const share =
		metrics && metrics.settled > 0
			? formatPercent(metrics.notUseful / metrics.settled)
			: null;
	return (
		<footer className="grid gap-2" data-deck-curation>
			<Text role="label" tone="secondary" className="tabular-nums">
				{data.lastCleanedAt
					? copy.lastCleaned(absoluteTime(data.lastCleanedAt))
					: copy.neverCleaned}
				{metrics?.morning && share
					? ` · ${copy.metrics(metrics.morning.liveCards, share)}`
					: ""}
			</Text>
			{data.stale && (
				<div role="alert">
					<Text tone="error">{copy.stale(data.staleAfterHours)}</Text>
				</div>
			)}
			{data.rules.length > 0 && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						{`${copy.rules} (${data.rules.length})`}
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<ul className="grid gap-1">
							{data.rules.map((rule) => (
								<li key={rule.id} className="flex items-center gap-2">
									<Text>{rule.sentence}</Text>
									<Button
										size="xs"
										variant="ghost"
										aria-label={copy.removeRule(rule.sentence)}
										disabled={remove.isPending}
										onClick={() => {
											remove.reset();
											setPendingRule({ id: rule.id, sentence: rule.sentence });
										}}
									>
										{copy.remove}
									</Button>
								</li>
							))}
						</ul>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			<ConfirmDialog
				open={pendingRule !== null}
				onOpenChange={(open) => {
					if (!open) setPendingRule(null);
				}}
				title={copy.confirmTitle}
				description={
					pendingRule ? copy.confirmDescription(pendingRule.sentence) : ""
				}
				confirmLabel={copy.remove}
				pendingLabel={copy.removing}
				cancelLabel={copy.cancel}
				destructive
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => pendingRule && remove.mutate(pendingRule.id)}
			/>
		</footer>
	);
}
