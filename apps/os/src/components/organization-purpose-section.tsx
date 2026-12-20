/**
 * Admin › Organization › Purpose.
 *
 * The organization's active Purpose Charter and its past revisions
 * (`organizationPurpose.getActive` and `.listRevisions`). Members with
 * `settings:manage` can save a new revision with a reason
 * (`organizationPurpose.createRevision`); the old one moves to past revisions.
 */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import {
	formatCharterDate,
	PastRevisions,
	ReviseCharterDialog,
} from "@/components/organization-purpose-revisions";
import { organizationPurposeActiveQueryOptions } from "@/lib/query-options/admin";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

function Header({ onRevise }: { onRevise?: () => void }) {
	return (
		<SectionHeader>
			<SectionHeading>
				<SectionTitle>Purpose</SectionTitle>
				<SectionDescription>
					Why this organization exists and how it decides what to work on. New
					objectives link to the active charter.
				</SectionDescription>
			</SectionHeading>
			{onRevise ? (
				<Button variant="secondary" onClick={onRevise}>
					Revise charter
				</Button>
			) : null}
		</SectionHeader>
	);
}

function CharterList({ title, items }: { title: string; items: string[] }) {
	return (
		<div className="space-y-2">
			<Text as="h3" role="body" weight="medium">
				{title}
			</Text>
			{items.length === 0 ? (
				<Text role="label" tone="secondary">
					None listed.
				</Text>
			) : (
				<ul className="list-disc space-y-1 pl-5">
					{items.map((item) => (
						<li key={item}>
							<Text role="body">{item}</Text>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

export function OrganizationPurposeSection() {
	const active = useQuery(organizationPurposeActiveQueryOptions());
	const context = useOsOperationalContext();
	const [revising, setRevising] = useState(false);
	const canRevise = (context.data?.authority.permissions ?? []).includes(
		"settings:manage",
	);
	if (active.isPending)
		return (
			<SettingsSection>
				<SectionHeader>
					<SectionTitle>Purpose</SectionTitle>
				</SectionHeader>
				<SettingsSectionContent>
					<LoadingArea className="h-24" label="Loading purpose" />
				</SettingsSectionContent>
			</SettingsSection>
		);
	if (active.isError || !active.data)
		return (
			<SettingsSection>
				<SectionHeader>
					<SectionTitle>Purpose</SectionTitle>
				</SectionHeader>
				<SettingsSectionContent>
					<LoadError
						error={active.error}
						onRetry={() => {
							void active.refetch();
						}}
						retrying={active.isFetching}
					/>
				</SettingsSectionContent>
			</SettingsSection>
		);
	const { charter } = active.data;
	return (
		<SettingsSection>
			<Header onRevise={canRevise ? () => setRevising(true) : undefined} />
			{revising ? (
				<ReviseCharterDialog
					charter={charter}
					onClose={() => setRevising(false)}
				/>
			) : null}
			<SettingsSectionContent className="space-y-6">
				{charter === null ? (
					<Text role="label" tone="secondary">
						No Purpose Charter has been written for this organization yet.
					</Text>
				) : (
					<>
						<div className="space-y-2">
							<Text as="h3" role="body" weight="medium">
								Purpose
							</Text>
							<Text role="body" className="whitespace-pre-wrap">
								{charter.purpose}
							</Text>
							<Text role="label" tone="secondary">
								Version {charter.version} · active since{" "}
								{formatCharterDate(charter.activatedAt)} · reviewed every{" "}
								{charter.reviewCadenceDays === 1
									? "day"
									: `${charter.reviewCadenceDays} days`}
							</Text>
						</div>
						<CharterList title="Principles" items={charter.principles} />
						<CharterList
							title="Strategic theses"
							items={charter.strategicTheses}
						/>
						<CharterList title="Non-goals" items={charter.nonGoals} />
						<PastRevisions activeId={charter.id} />
					</>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
