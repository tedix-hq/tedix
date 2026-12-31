import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { pacingAnchor } from "@/components/subscription-pacing-search";
import type { SetRoutingModeInput } from "@tedix/api-contract/schemas/routing-mode";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { ListState } from "@/components/list-state";
import { RoutingHistory } from "@/components/routing-history";
import { ModeSection, PinsSection } from "@/components/routing-mode-controls";
import {
	KindOutcomesSection,
	OutcomesSection,
} from "@/components/routing-outcomes-panels";
import { RoutingProfilePanel } from "@/components/routing-profile-panel";
import { RoutingTaskLabelReport } from "@/components/routing-task-label-report";
import { RunnerPolicyPanel } from "@/components/runner-policy-panel";
import { RunnersNowBlock } from "@/components/runners-now-block";
import { osApi } from "@/lib/api";
import { useOsFormattingPreferences } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { germanCopy } from "@/shared/os-copy-de";

/**
 * Routing mode for the organization: how the nightly retune trades
 * quality against cost (Clef's live pick ignores it), project and Work Item pins, routing history, and cost per success with its trend. Owners edit; other
 * members read.
 */
export function RoutingModeApp() {
	useOsFormattingPreferences();
	const cache = useQueryClient();
	const state = useQuery(osQuery.routingMode.get.queryOptions({ input: {} }));
	const change = useMutation({
		mutationFn: (input: SetRoutingModeInput) => osApi.routingMode.set(input),
		onSuccess: (data) =>
			cache.setQueryData(osQuery.routingMode.get.queryKey({ input: {} }), data),
	});
	const data = state.data;
	const pacingVisit = useLocation({
		select: (location) =>
			location.hash === pacingAnchor
				? (location.state.__TSR_key ?? pacingAnchor)
				: undefined,
	});
	const navigate = useNavigate();
	const [tab, setTab] = useState("rules");
	const pacing = useRef<HTMLElement>(null);
	const ready = Boolean(data);
	useEffect(() => {
		if (!pacingVisit || !ready) return;
		const frame = requestAnimationFrame(() => {
			pacing.current?.focus({ preventScroll: true });
			pacing.current?.scrollIntoView({ block: "start" });
		});
		return () => cancelAnimationFrame(frame);
	}, [pacingVisit, ready]);
	return (
		<Tabs
			value={pacingVisit ? "preferences" : tab}
			onValueChange={(value) => {
				setTab(String(value));
				if (pacingVisit) void navigate({ hash: "", replace: true });
			}}
			className="gap-tedix-section"
		>
			<RunnersNowBlock />
			<TabsList
				aria-label={germanCopy(
					"Routing sections",
					"Bereiche der Aufgabenverteilung",
				)}
				variant="line"
			>
				<TabsTrigger value="rules">{germanCopy("Rules", "Regeln")}</TabsTrigger>
				<TabsTrigger value="preferences">
					{germanCopy("Preferences", "Einstellungen")}
				</TabsTrigger>
				<TabsTrigger value="results">
					{germanCopy("Results", "Ergebnisse")}
				</TabsTrigger>
				<TabsTrigger value="decisions">
					{germanCopy("Decisions", "Entscheidungen")}
				</TabsTrigger>
				<TabsTrigger value="history">
					{germanCopy("Change history", "Verlauf")}
				</TabsTrigger>
			</TabsList>
			<TabsContent value="rules">
				<RunnerPolicyPanel canEdit={data?.canEdit ?? false} section="rules" />
			</TabsContent>
			<TabsContent value="preferences" className="space-y-8">
				<ListState
					query={state}
					label="routing mode"
					isEmpty={false}
					empty={null}
				>
					{data && (
						<>
							{change.error && (
								<Alert variant="destructive">
									<AlertTitle>
										{germanCopy(
											"Routing mode was not changed",
											"Die Aufgabenverteilung wurde nicht geändert",
										)}
									</AlertTitle>
									<AlertDescription>
										{errorMessage(
											change.error,
											germanCopy(
												"The change could not be saved. Try again.",
												"Die Änderung konnte nicht gespeichert werden. Versuche es erneut.",
											),
										)}
									</AlertDescription>
								</Alert>
							)}
							<section
								id={pacingAnchor}
								ref={pacing}
								tabIndex={-1}
								aria-label={germanCopy(
									"Subscription pacing preferences",
									"Einstellungen zur Abo-Auslastung",
								)}
								className="scroll-mt-4"
							>
								<RunnerPolicyPanel canEdit={data.canEdit} section="pacing" />
							</section>
							<ModeSection
								data={data}
								busy={change.isPending}
								onChange={(input) => change.mutate(input)}
							/>
							<RoutingProfilePanel />
							<PinsSection
								data={data}
								busy={change.isPending}
								onChange={change.mutate}
							/>
						</>
					)}
				</ListState>
			</TabsContent>
			<TabsContent value="results" className="space-y-8">
				<ListState
					query={state}
					label="routing mode"
					isEmpty={false}
					empty={null}
				>
					{data && (
						<>
							<OutcomesSection outcomes={data.outcomes} />
							<KindOutcomesSection rows={data.outcomes.byKind} />
							<RoutingTaskLabelReport />
						</>
					)}
				</ListState>
			</TabsContent>
			<TabsContent value="decisions">
				<RoutingHistory />
			</TabsContent>
			<TabsContent value="history">
				<RunnerPolicyPanel canEdit={data?.canEdit ?? false} section="history" />
			</TabsContent>
		</Tabs>
	);
}
