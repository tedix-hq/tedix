import type { HomeChildRunEvidence } from "@tedix/api-contract/schemas/kernel-child-runs";
import type { HomeRunDetail } from "@tedix/api-contract/schemas/kernel-runs";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { ArtifactReleaseReview } from "@/components/artifact-release-review";
import { compactPreview } from "@/components/chat-tool-call-card";
import { DelegatedResultView } from "@/components/home-execution-delegated-result";
import { EvidenceRow } from "@/components/home-execution-evidence";
import { safeText } from "@/components/home-execution-detail-data";
import { Badge } from "@/components/kumo/badge";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	DELEGATION_IDLE_NOTICE_AFTER_MS,
	delegationLiveState,
	shortAge,
} from "@/lib/delegation-activity";
import { isActiveRunStatus, runEventLabel } from "@/lib/execution-detail-copy";
import { sentenceCase, useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, formatDurationMs } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function DelegationEvidence({
	run,
	now,
	evidence,
	tediName,
}: {
	run: HomeRunDetail;
	now: number;
	evidence: HomeChildRunEvidence;
	tediName: string;
}) {
	useOsFormattingPreferences();
	// The read returns newest first; people read activity oldest first.
	const events = [...evidence.events].sort(
		(a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0),
	);
	const toolEvents = events.filter((event) => event.kind.startsWith("tool."));
	const live = delegationLiveState({
		run,
		events,
		latestEventAt: evidence.latestEventAt,
		now,
	});
	const active = isActiveRunStatus(run.status);
	return (
		<>
			{active ? (
				<PageSection aria-label={`${tediName}'s progress`}>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Progress</SectionTitle>
							<SectionDescription>
								What {tediName} is doing right now.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<div className="grid min-w-0 gap-2" data-slot="delegation-progress">
						<Text role="body" className="[overflow-wrap:anywhere]">
							{live.currentStep ?? "Starting…"}
						</Text>
						<Text
							role="label"
							tone={live.phase === "stalled" ? "warning" : "secondary"}
							className="tabular-nums"
						>
							{[
								live.elapsedMs != null
									? `running ${formatDurationMs(Math.floor(live.elapsedMs / 1_000) * 1_000)}`
									: null,
								live.idleMs != null
									? live.phase === "stalled"
										? `no activity for ${shortAge(live.idleMs)}, it may be stuck`
										: live.idleMs >= DELEGATION_IDLE_NOTICE_AFTER_MS
											? `last activity ${shortAge(live.idleMs)} ago`
											: null
									: null,
							]
								.filter(Boolean)
								.join(" · ")}
						</Text>
					</div>
				</PageSection>
			) : null}

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>{tediName}'s answer</SectionTitle>
						<SectionDescription>
							What {tediName} sent back to Home.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<DelegatedResultView evidence={evidence} tediName={tediName} />
			</PageSection>

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Tool activity</SectionTitle>
						<SectionDescription>
							Tools {tediName} used, in order.
						</SectionDescription>
					</SectionHeading>
					<Badge variant="secondary">{toolEvents.length}</Badge>
				</SectionHeader>
				{toolEvents.length ? (
					<Collection aria-label="Tool activity">
						{toolEvents.map((event) => {
							const payload = asRecord(event.payload);
							const name = safeText(payload?.name) ?? "Tool action";
							const detail = compactPreview(
								payload?.error ?? payload?.result ?? payload?.args,
							);
							return (
								<EvidenceRow
									key={event.id}
									title={`${name} · ${sentenceCase(event.kind.replace("tool.", ""))}`}
									detail={detail ?? absoluteTime(event.createdAt)}
								/>
							);
						})}
					</Collection>
				) : (
					<Text role="body" tone="secondary">
						No tools used yet.
					</Text>
				)}
			</PageSection>

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>{tediName}'s events</SectionTitle>
						<SectionDescription>
							Everything {tediName} recorded, oldest first.
						</SectionDescription>
					</SectionHeading>
					<Badge variant="secondary">{events.length}</Badge>
				</SectionHeader>
				{events.length ? (
					<Collection aria-label="Agent events">
						{events.map((event) => (
							<EvidenceRow
								key={event.id}
								title={runEventLabel(event.kind)}
								detail={absoluteTime(event.createdAt)}
								tone={event.kind.endsWith(".failed") ? "warning" : "complete"}
							/>
						))}
					</Collection>
				) : (
					<Text role="body" tone="secondary">
						Nothing recorded yet.
					</Text>
				)}
			</PageSection>

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Saved results</SectionTitle>
						<SectionDescription>
							Files and documents {tediName} saved.
						</SectionDescription>
					</SectionHeading>
					<Badge variant="secondary">{evidence.artifacts.length}</Badge>
				</SectionHeader>
				{evidence.artifacts.length ? (
					<Collection aria-label="Saved files and documents">
						{evidence.artifacts.map((artifact) => (
							<EvidenceRow
								key={artifact.id}
								title={sanitizeUntrustedText(artifact.name)}
								detail={[artifact.kind, artifact.mimeType, artifact.uri]
									.filter(Boolean)
									.join(" · ")}
							>
								{artifact.accessClassification === "runtime_private" ? (
									<ArtifactReleaseReview
										tediId={evidence.delegatedTediId}
										artifactId={artifact.id}
									/>
								) : null}
							</EvidenceRow>
						))}
					</Collection>
				) : (
					<Text role="body" tone="secondary">
						No results saved.
					</Text>
				)}
			</PageSection>
		</>
	);
}
