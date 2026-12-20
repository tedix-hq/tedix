import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { markCardDetails } from "@/lib/card-first-view";
import { decisionDeadlinePassed, workIsUnowned } from "@/lib/decision-deck";
import { osQuery } from "@/lib/os-query-options";
import { workItemListQueryOptions } from "@/lib/query-options/work";
import { useOsPreferences } from "@/lib/use-os-preferences";
import { workRefreshOptions } from "@/lib/work-refresh";
import type { projectDecisionDeck } from "./decision-deck-projection";

export function useDecisionDeckCard({
	config,
	mode,
	selected,
	userId,
	railOpenedBeforeDecision,
	now,
	timeZone,
}: {
	config: DecisionDeckConfig;
	mode: string;
	selected: ReturnType<typeof projectDecisionDeck>["rows"][number] | undefined;
	userId: string | undefined;
	railOpenedBeforeDecision: boolean;
	now: Date;
	timeZone: string | undefined;
}) {
	const preparedCard = useQuery({
		...workRefreshOptions,
		...osQuery.attention.getDeckCard.queryOptions({
			input: {
				cardId: selected?.id ?? "",
				projectId: config.projectId,
				limit: 100,
			},
		}),
		enabled: mode === "decide" && !!selected,
		staleTime: 60000,
		refetchInterval: 30000,
	});
	const cardPreferences = useOsPreferences();
	const [cardSettingsOpen, setCardSettingsOpen] = useState(false);
	const selectedSourceVersion =
		selected?.row?.request.version ??
		preparedCard.data?.factory?.revision ??
		preparedCard.data?.workApproval?.proposal.version ??
		null;
	const selectedViewKey =
		selected && userId
			? `${globalThis.location.host}:${userId}:${selected.id}:${selectedSourceVersion ?? "unversioned"}`
			: null;
	useEffect(() => {
		if (mode === "decide" && selectedViewKey && railOpenedBeforeDecision)
			markCardDetails(selectedViewKey);
	}, [mode, selectedViewKey, railOpenedBeforeDecision]);

	const linkedWorkId = selected?.row?.workItem?.id;
	const selectedWork = useQuery({
		...workItemListQueryOptions({ idPrefix: linkedWorkId ?? "", limit: 1 }),
		enabled: Boolean(linkedWorkId) && mode === "decide",
		staleTime: 0,
		...workRefreshOptions,
		retry: false,
	});
	const nobodyOn = workIsUnowned(
		!selectedWork.isFetching && !selectedWork.isError
			? selectedWork.data?.data.find((work) => work.id === linkedWorkId)
			: undefined,
	);
	const expiresAt =
		selected?.row?.request.expiresAt ??
		selected?.decision?.expiresAt ??
		(selected && "runtimeApproval" in selected
			? selected.runtimeApproval?.expiresAt
			: undefined) ??
		(selected && "workApproval" in selected
			? selected.workApproval?.proposal.expiresAt
			: undefined);
	const pastDeadline =
		!!selected?.row && decisionDeadlinePassed(selected.row.request, now);
	const expired = !!expiresAt && Date.parse(expiresAt) <= now.getTime();
	const practiceMode = mode === "practice";
	const current = selected?.decision
		? {
				...selected.decision,
				expiresAt: expiresAt ?? undefined,
				nobodyOn: practiceMode ? selected.decision.nobodyOn : nobodyOn,
			}
		: null;
	const usesEnvelope = Boolean(
		current &&
		(practiceMode ||
			current.kind === "approval" ||
			current.kind === "adr" ||
			current.kind === "decision" ||
			current.options.some((option) => option.effect)),
	);
	const classId = current?.classId ?? selected?.kind;
	const preparedSourceMatches =
		preparedCard.data?.id === selected?.id &&
		(!selected?.row ||
			preparedCard.data?.interaction?.request.version ===
				selected.row.request.version);
	// The list already carries the stored summary, so the card renders from it at once.
	const listPresentation =
		DecisionCardPresentationSchema.safeParse(
			selected?.row?.request.metadata.cardPresentation,
		).data ?? null;
	const presentation =
		(preparedSourceMatches ? preparedCard.data?.presentation : null) ??
		listPresentation;
	const storedPreferences = cardPreferences.query.data?.preferences;
	const cardType = classId ?? "decision";
	const faceState =
		mode === "decide"
			? {
					presentation:
						presentation && selected?.decision?.classId === "lane-delegation"
							? { ...presentation, title: selected.decision.proposal }
							: presentation,
					confidence: selected?.decision?.confidence ?? null,
					lastRelatedDecision: selected?.row?.lastRelatedDecision,
					now,
					timeZone,
					dates: [
						selected?.row?.request.dueAt,
						selected?.decision?.expiresAt,
					].filter((date): date is string => Boolean(date)),
					// The "2 of 21" header line already carries the due date.
					dueInHeader: true,
					cardType,
					preferences: {
						density: config.cardLayout,
						...storedPreferences?.decisionCards,
					},
					onOpenSettings: () => setCardSettingsOpen(true),
				}
			: null;

	return {
		cardSettingsOpen,
		setCardSettingsOpen,
		selectedSourceVersion,
		selectedViewKey,
		expiresAt,
		pastDeadline,
		expired,
		current,
		usesEnvelope,
		classId,
		cardType,
		faceState,
	};
}
