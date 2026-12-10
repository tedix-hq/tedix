/**
 * Admin › Organization › Purpose.
 *
 * Read-only view of the organization's active Purpose Charter and its past
 * revisions (`organizationPurpose.getActive` and `.listRevisions`). Writing a
 * new revision stays with the human-governed `createRevision` path.
 */
import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import {
	Collection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import {
	organizationPurposeActiveQueryOptions,
	organizationPurposeRevisionsQueryOptions,
} from "@/lib/os-query-options";
import { formatDateTime } from "@/lib/time";

function formatDate(value: string) {
	const date = new Date(value);
	return Number.isNaN(date.getTime())
		? value
		: formatDateTime(date, {
				year: "numeric",
				month: "short",
				day: "numeric",
			});
}

function Header() {
	return (
		<SectionHeader>
			<SectionHeading>
				<SectionTitle>Purpose</SectionTitle>
				<SectionDescription>
					Why this organization exists and how it decides what to work on. New
					objectives link to the active charter.
				</SectionDescription>
			</SectionHeading>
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
			<Header />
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
								{formatDate(charter.activatedAt)} · reviewed every{" "}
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

function PastRevisions({ activeId }: { activeId: string }) {
	const revisions = useQuery(organizationPurposeRevisionsQueryOptions());
	let body;
	if (revisions.isPending) {
		body = <LoadingArea className="h-16" label="Loading past revisions" />;
	} else if (revisions.isError || !revisions.data) {
		body = (
			<LoadError
				error={revisions.error}
				onRetry={() => {
					void revisions.refetch();
				}}
				retrying={revisions.isFetching}
			/>
		);
	} else {
		const past = revisions.data.data.filter(
			(revision) => revision.id !== activeId,
		);
		body =
			past.length === 0 ? (
				<Text role="label" tone="secondary">
					No earlier revisions.
				</Text>
			) : (
				<SettingsRows>
					<Collection appearance="inline" aria-label="Past revisions">
						{past.map((revision) => (
							<li key={revision.id}>
								<SettingsRow
									title={`Version ${revision.version}`}
									description={
										<>
											<span className="block">{revision.revisionReason}</span>
											<span className="block">
												Active {formatDate(revision.activatedAt)}
												{revision.supersededAt
													? ` to ${formatDate(revision.supersededAt)}`
													: ""}
											</span>
										</>
									}
								/>
							</li>
						))}
					</Collection>
				</SettingsRows>
			);
	}
	return (
		<div className="space-y-2">
			<Text as="h3" role="body" weight="medium">
				Past revisions
			</Text>
			{body}
		</div>
	);
}
