/**
 * Admin › Organization › Purpose.
 *
 * The organization's active Purpose Charter and its past revisions
 * (`organizationPurpose.getActive` and `.listRevisions`). Members with
 * `settings:manage` can save a new revision with a reason
 * (`organizationPurpose.createRevision`); the old one moves to past revisions.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Textarea } from "@/components/kumo/textarea";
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
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	organizationPurposeActiveQueryOptions,
	organizationPurposeRevisionsQueryOptions,
} from "@/lib/query-options/admin";
import { osQueryKeys } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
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

type ActiveCharter = NonNullable<
	Awaited<ReturnType<typeof osApi.organizationPurpose.getActive>>["charter"]
>;

const toLines = (text: string) =>
	text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);

function ListField({
	label,
	hint,
	value,
	onChange,
}: {
	label: string;
	hint: string;
	value: string;
	onChange: (value: string) => void;
}) {
	return (
		<label className="block space-y-1">
			<Text role="body" weight="medium">
				{label}
			</Text>
			<Text role="label" tone="secondary">
				{hint}
			</Text>
			<Textarea
				aria-label={label}
				rows={3}
				value={value}
				onChange={(event) => onChange(event.target.value)}
			/>
		</label>
	);
}

function ReviseCharterDialog({
	charter,
	onClose,
}: {
	charter: ActiveCharter | null;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const [purpose, setPurpose] = useState(charter?.purpose ?? "");
	const [principles, setPrinciples] = useState(
		(charter?.principles ?? []).join("\n"),
	);
	const [theses, setTheses] = useState(
		(charter?.strategicTheses ?? []).join("\n"),
	);
	const [nonGoals, setNonGoals] = useState(
		(charter?.nonGoals ?? []).join("\n"),
	);
	const [cadence, setCadence] = useState(
		String(charter?.reviewCadenceDays ?? 30),
	);
	const [reason, setReason] = useState("");
	const cadenceDays = Number(cadence);
	const invalid =
		purpose.trim().length < 20 ||
		purpose.trim().length > 3000 ||
		!Number.isInteger(cadenceDays) ||
		cadenceDays < 7 ||
		cadenceDays > 365 ||
		reason.trim().length < 3 ||
		[principles, theses, nonGoals].some((text) => {
			const lines = toLines(text);
			return lines.length > 20 || lines.some((line) => line.length > 500);
		});
	const mutation = useMutation({
		mutationFn: () =>
			osApi.organizationPurpose.createRevision({
				purpose: purpose.trim(),
				principles: toLines(principles),
				strategicTheses: toLines(theses),
				nonGoals: toLines(nonGoals),
				evidenceRefs: charter?.evidenceRefs ?? [],
				reviewCadenceDays: cadenceDays,
				revisionReason: reason.trim(),
			}),
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.organizationPurpose(),
			});
			onClose();
		},
	});
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{charter ? "Revise Purpose Charter" : "Write Purpose Charter"}
					</DialogTitle>
					<DialogDescription>
						The charter governs which objectives and work this organization
						takes on. Saving makes this the active version; the current one
						moves to past revisions.
					</DialogDescription>
				</DialogHeader>
				<div className="max-h-[60vh] space-y-4 overflow-y-auto">
					<label className="block space-y-1">
						<Text role="body" weight="medium">
							Purpose
						</Text>
						<Text role="label" tone="secondary">
							20 to 3000 characters.
						</Text>
						<Textarea
							aria-label="Purpose"
							rows={5}
							value={purpose}
							onChange={(event) => setPurpose(event.target.value)}
						/>
					</label>
					<ListField
						label="Principles"
						hint="One per line, up to 20."
						value={principles}
						onChange={setPrinciples}
					/>
					<ListField
						label="Strategic theses"
						hint="One per line, up to 20."
						value={theses}
						onChange={setTheses}
					/>
					<ListField
						label="Non-goals"
						hint="One per line, up to 20."
						value={nonGoals}
						onChange={setNonGoals}
					/>
					<label className="block space-y-1">
						<Text role="body" weight="medium">
							Review every (days)
						</Text>
						<Input
							aria-label="Review every (days)"
							type="number"
							min={7}
							max={365}
							value={cadence}
							onChange={(event) => setCadence(event.target.value)}
						/>
					</label>
					<label className="block space-y-1">
						<Text role="body" weight="medium">
							Reason for this revision
						</Text>
						<Input
							aria-label="Reason for this revision"
							value={reason}
							onChange={(event) => setReason(event.target.value)}
						/>
					</label>
					{mutation.isError ? (
						<Alert variant="destructive">
							<AlertDescription>
								{errorMessage(mutation.error, "Could not save the charter.")}
							</AlertDescription>
						</Alert>
					) : null}
				</div>
				<DialogFooter>
					<Button variant="secondary" onClick={onClose}>
						Cancel
					</Button>
					<Button
						disabled={invalid || mutation.isPending}
						onClick={() => mutation.mutate()}
					>
						{mutation.isPending ? "Saving…" : "Save revision"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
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
