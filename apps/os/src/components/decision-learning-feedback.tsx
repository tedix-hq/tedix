import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { OS_COPY } from "@/shared/os-copy";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";

/** Learning corrections undo evidence only; canonical decisions keep their own controls. */
export function DecisionLearningFeedback({
	eventId,
}: {
	eventId?: string | null;
}) {
	const query = useQuery({
		...osQuery.learningFeedback.model.queryOptions({ input: {} }),
		meta: LIVE_QUERY_META,
	});
	const client = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const [undoneEventIds, setUndoneEventIds] = useState(() => new Set<string>());
	const model = query.data;
	const [expiredId, setExpiredId] = useState<string | null>(null);
	useEffect(() => {
		if (!eventId) return;
		const timer = setTimeout(() => setExpiredId(eventId), 12_000);
		return () => clearTimeout(timer);
	}, [eventId]);
	const last =
		model?.config.enabled && eventId !== expiredId
			? model.receipts.find(
					(receipt) =>
						receipt.eventId === eventId || receipt.clientEventId === eventId,
				)
			: undefined;
	useEffect(() => setMessage(""), [last?.eventId]);
	if (!last) return null;
	const copy = OS_COPY.learning;
	const undone = undoneEventIds.has(last.eventId);
	const subject = last.classId.replaceAll(/[-_:.]/g, " ");
	const preference = model?.preferences.find((p) => p.classId === last.classId);
	const learned = last.shortened
		? copy.shorter(subject)
		: preference && last.eventKind === "edited"
			? copy.preference(preference.sentence.replaceAll(last.classId, subject))
			: last.choice === "later" || last.choice === "skip"
				? copy.later(subject)
				: ["rejected", "ignored"].includes(last.eventKind)
					? copy.less(subject)
					: copy.noted(subject);
	return (
		<div
			className="fd-learning-feedback flex flex-wrap items-center gap-x-3 gap-y-1 text-kumo-subtle"
			role="status"
			aria-live="polite"
		>
			<Text>{undone ? copy.undone : message || learned}</Text>
			<Button
				variant="ghost"
				size="sm"
				disabled={busy || undone}
				onClick={async () => {
					setBusy(true);
					try {
						await osApi.learningFeedback.correct({
							eventId: last.eventId,
							clientEventId: crypto.randomUUID(),
						});
						setUndoneEventIds((ids) => new Set(ids).add(last.eventId));
						toast.success(copy.undone);
						await client.invalidateQueries({
							queryKey: osQuery.learningFeedback.key(),
						});
					} catch {
						setMessage(copy.failed);
					} finally {
						setBusy(false);
					}
				}}
			>
				{copy.undo}
			</Button>
		</div>
	);
}
