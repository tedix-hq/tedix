import { ArrowCounterClockwise, ClockCountdown } from "@phosphor-icons/react";
import type { RunnerPolicyRevision } from "@tedix/api-contract/schemas/runner-policy";
import type { UseQueryResult } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListState } from "@/components/list-state";
import { diffRunnerPolicies } from "@/lib/runner-policy-diff";
import { absoluteTime } from "@/lib/time";

export function PolicyHistorySection({
	query,
	workTitles,
	editorName,
	currentRevisionNumber,
	canEdit,
	busy,
	onRevert,
}: {
	query: UseQueryResult<{ revisions: RunnerPolicyRevision[] }>;
	workTitles: ReadonlyMap<string, string>;
	editorName: (userId: string) => string | undefined;
	currentRevisionNumber: number | null;
	canEdit: boolean;
	busy: boolean;
	onRevert: (revision: RunnerPolicyRevision) => void;
}) {
	const revisions = query.data?.revisions ?? [];
	return (
		<SettingsSection aria-label="Policy history">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Policy history</SectionTitle>
					<SectionDescription>
						Recent runner policy revisions, what changed, and one-click revert.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<ListState
					query={query}
					label="policy history"
					rowClassName="h-24"
					isEmpty={revisions.length === 0}
					empty={
						<Text as="p" tone="secondary">
							No policy revisions saved yet.
						</Text>
					}
				>
					<div className="grid gap-2">
						{revisions.map((rev, index) => {
							const previous = revisions[index + 1];
							const diff =
								rev.revision === 1 || previous?.revision === rev.revision - 1
									? diffRunnerPolicies(
											previous?.policy ?? null,
											rev.policy,
											workTitles,
										)
									: null;
							const reason = readableReason(rev.reason, workTitles);
							const isCurrent = rev.revision === currentRevisionNumber;
							return (
								<Surface
									key={rev.revision}
									className="grid gap-2 rounded-lg border border-kumo-line p-3"
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex flex-wrap items-center gap-2">
											<Badge variant={isCurrent ? "primary" : "secondary"}>
												Revision #{rev.revision}
												{isCurrent ? " (current)" : ""}
											</Badge>
											<Text as="span" role="caption" tone="secondary">
												<ClockCountdown
													size={13}
													className="mr-1 inline align-text-bottom"
												/>
												{absoluteTime(rev.updatedAt)}
												{editorName(rev.updatedBy)
													? ` · ${editorName(rev.updatedBy)}`
													: ""}
											</Text>
										</div>
										{canEdit && !isCurrent && (
											<Button
												size="sm"
												variant="outline"
												disabled={busy}
												onClick={() => onRevert(rev)}
											>
												<ArrowCounterClockwise size={14} />
												Revert to #{rev.revision}
											</Button>
										)}
									</div>

									{reason && (
										<Text as="p" role="body">
											{reason}
										</Text>
									)}

									{diff === null ? (
										<Text as="p" role="caption" tone="secondary">
											Earlier revisions are not loaded.
										</Text>
									) : (
										<Collapsible defaultOpen={index < 2}>
											<CollapsibleDefaultTrigger>
												{diff.length === 1
													? "1 change"
													: `${diff.length} changes`}
											</CollapsibleDefaultTrigger>
											<CollapsibleDefaultContent>
												<ul className="mt-2 grid list-disc gap-1 pl-5">
													{diff.map((line, index) => (
														<li key={`${index}:${line}`}>
															<Text as="span" role="caption" tone="secondary">
																{line}
															</Text>
														</li>
													))}
												</ul>
											</CollapsibleDefaultContent>
										</Collapsible>
									)}
								</Surface>
							);
						})}
					</div>
				</ListState>
			</SettingsSectionContent>
		</SettingsSection>
	);
}

/**
 * Stored reasons name Work by an 8-character id prefix so readers who cannot
 * see the Work learn nothing from it. Show the title when this reader has it,
 * and reword labels written by older saves.
 */
function readableReason(
	reason: string | null | undefined,
	workTitles: ReadonlyMap<string, string>,
) {
	return reason
		?.replace(
			/\bWork ([\da-f]{8})(?= (?:to|pin on|from) )/gi,
			(match, prefix) => {
				for (const [id, title] of workTitles) {
					if (id.startsWith(prefix.toLowerCase())) return title;
				}
				return match;
			},
		)
		.replaceAll("Unknown Work Item", "a Work Item")
		.replace(/\bClef\b/g, "Tedix picks");
}
