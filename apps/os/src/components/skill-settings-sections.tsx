import { useQuery } from "@tanstack/react-query";
import { Link as RouterLink } from "@tanstack/react-router";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { SkillUser } from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { SkillConnectionsList } from "@/components/skill-connections-list";
import { SkillInputsList } from "@/components/skill-inputs-list";
import { SkillMoveDialog } from "@/components/skill-move-dialog";
import { osLocale, osTimeZone, useOsFormattingPreferences } from "@/lib/format";
import { installedAppEligibilityQueryOptions } from "@/lib/query-options/apps";
import { scheduleInWords } from "@/lib/skill-schedule-words";
import { useTediNames } from "@/lib/use-tedi-names";

export function SkillOwnerSection({ skill }: { skill: SkillEntry }) {
	const tediNames = useTediNames();
	const owner = skill.tediId ? tediNames[skill.tediId] : undefined;
	return (
		<SettingsSection
			heading="Owner"
			headingId="skill-owner-title"
			description="The tedi this skill belongs to."
		>
			{skill.tediId ? (
				<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
					<Text as="span" role="body" className="wrap-anywhere">
						{owner ?? "A tedi"}
					</Text>
					<Button
						variant="outline"
						size="sm"
						render={
							<RouterLink
								to="/team/$tediId"
								params={{ tediId: skill.tediId }}
							/>
						}
					>
						Open tedi
					</Button>
					<SkillMoveDialog
						key={skill.id}
						skillId={skill.id}
						ownerId={skill.tediId}
					/>
				</div>
			) : (
				<div className="grid justify-items-start gap-3">
					<Text role="body" tone="secondary" className="m-0">
						Every tedi shares this skill. To run it on a schedule, choose the
						tedi that does the runs.
					</Text>
					<SkillMoveDialog key={skill.id} skillId={skill.id} ownerId={null} />
				</div>
			)}
		</SettingsSection>
	);
}

/** Who depends on this skill, as each user declared it. */
export function SkillUsedBySection({
	usedBy,
}: {
	usedBy: readonly SkillUser[];
}) {
	useOsFormattingPreferences();
	const timezone =
		osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const locale = osLocale();
	const schedules = usedBy.filter(
		(user): user is SkillUser & { cron: string } =>
			user.kind === "schedule" &&
			typeof user.cron === "string" &&
			user.cron.length > 0,
	);
	return (
		<SettingsSection
			heading="Used by"
			headingId="skill-used-by-title"
			description="What depends on this skill. Archiving it stops the ones marked below from working."
		>
			{usedBy.length === 0 ? (
				<Text role="body" tone="secondary" className="m-0">
					Nothing has said that it uses this skill.
				</Text>
			) : (
				<div className="grid min-w-0 gap-3">
					<ul className="m-0 grid list-none gap-2 p-0">
						{usedBy.map((user) => {
							const cadence =
								user.kind === "schedule" && user.cron
									? (scheduleInWords(user.cron, timezone, { locale }).text ??
										"Custom schedule")
									: null;
							return (
								<li
									key={user.key}
									className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
								>
									<span className="grid min-w-0 gap-0.5">
										<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
											<Text as="span" role="body" className="wrap-anywhere">
												{user.label}
											</Text>
											{user.blocksArchive ? (
												<Badge variant="warning">Stops if archived</Badge>
											) : null}
										</span>
										{cadence ? (
											<Text as="span" role="label" tone="secondary">
												{cadence}
											</Text>
										) : null}
									</span>
								</li>
							);
						})}
					</ul>
					{schedules.length > 0 ? (
						<Collapsible>
							<CollapsibleDefaultTrigger>
								Technical details
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent keepMounted>
								<ul className="m-0 grid min-w-0 list-none gap-0.5 px-2 pt-1 pb-2">
									{schedules.map((user) => (
										<li key={user.key}>
											<Text
												role="label"
												tone="mono-secondary"
												className="m-0 wrap-anywhere"
											>
												{`Stored schedule (UTC): ${user.cron}`}
											</Text>
										</li>
									))}
								</ul>
							</CollapsibleDefaultContent>
						</Collapsible>
					) : null}
				</div>
			)}
		</SettingsSection>
	);
}

export function SkillConnectionsSection({ skill }: { skill: SkillEntry }) {
	const installed = useQuery(installedAppEligibilityQueryOptions());
	return (
		<SettingsSection
			heading="Connections and tools"
			headingId="skill-connections-title"
			description="The apps this skill may call when it runs, and whether each one is ready."
		>
			<SkillConnectionsList skill={skill} installed={installed} />
		</SettingsSection>
	);
}

export function SkillInputsSection({ skill }: { skill: SkillEntry }) {
	return (
		<SettingsSection
			heading="Inputs"
			headingId="skill-inputs-title"
			description="What a run can be given when it starts."
		>
			<SkillInputsList skill={skill} />
		</SettingsSection>
	);
}
