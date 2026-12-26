import { useEffect, useId, useState } from "react";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { type Organization } from "@tedix/api-contract/schemas/organization";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	SectionHeader,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { WidgetAppearancePreview } from "@/components/widget-appearance-preview";
import {
	draftIssueMessage,
	mergeExperienceDraft,
	same,
	schema,
	starterText,
	withStarters,
} from "@/components/widget-experience-draft";
import { ExperienceContentSections } from "@/components/widget-experience-content-section";
import { ExperienceQuotaSection } from "@/components/widget-experience-quota-section";
import { WidgetTediSelection } from "@/components/widget-tedi-selection";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { organizationDetailQueryOptions } from "@/lib/query-options/admin";
import { tediRosterPagesQueryOptions } from "@/lib/query-options/tedis";
import {
	resolveTediWidgetConfig,
	type TediWidgetConfig,
} from "@/lib/tedi-widget-config";

export function ExperienceEditor({
	organization,
	config,
}: {
	organization: Organization;
	config: TediWidgetConfig;
}) {
	const client = useQueryClient();
	const ids = useId();
	const tedis = useInfiniteQuery(tediRosterPagesQueryOptions(100));
	useLoadRemainingPages(tedis);
	const [base, setBase] = useState(config);
	const [draft, setDraft] = useState(config);
	const [starters, setStarters] = useState(starterText(config));
	const [saved, setSaved] = useState(false);
	const [previewOpen, setPreviewOpen] = useState(false);
	const candidate = withStarters(draft, starters);
	const dirty = !same(base, candidate);
	useEffect(() => {
		if (!dirty && !same(base, config)) {
			setBase(config);
			setDraft(config);
			setStarters(starterText(config));
		}
	}, [config, base, dirty]);
	const validation = schema.safeParse(candidate);
	const mutation = useMutation({
		mutationFn: async () => {
			const parsed = schema.parse(candidate);
			const current = await osApi.organizations.get({
				organizationId: organization.id,
			});
			client.setQueryData(
				organizationDetailQueryOptions(organization.id).queryKey,
				current,
			);
			const next = mergeExperienceDraft(
				base,
				parsed,
				resolveTediWidgetConfig(current),
			);
			return await osApi.organizations.update({
				organizationId: organization.id,
				metadata: { tediWidget: next },
			});
		},
		onSuccess: (result) => {
			const published = resolveTediWidgetConfig(result);
			setBase(published);
			setDraft(published);
			setStarters(starterText(published));
			setSaved(true);
			client.setQueryData(
				organizationDetailQueryOptions(organization.id).queryKey,
				result,
			);
		},
	});
	const pending = mutation.isPending;
	const edit = <K extends keyof TediWidgetConfig>(
		key: K,
		value: TediWidgetConfig[K],
	) => {
		setDraft((current) => ({ ...current, [key]: value }));
		mutation.reset();
	};
	return (
		<div className="@container/widget-editor grid min-w-0 gap-8 [&_input]:scroll-mt-24 [&_textarea]:scroll-mt-24 [&_button]:scroll-mt-24">
			<Surface
				tier="panel"
				className="sticky top-0 z-10 flex flex-wrap items-center gap-3 px-4 py-3"
			>
				<Button
					disabled={pending || !dirty || !validation.success}
					onClick={() => mutation.mutate()}
				>
					{pending ? "Publishing…" : "Publish changes"}
				</Button>
				<Button
					variant="secondary"
					disabled={pending || !dirty}
					onClick={() => {
						setBase(config);
						setDraft(config);
						setStarters(starterText(config));
						mutation.reset();
					}}
				>
					Discard draft
				</Button>
				<span
					role="status"
					className="font-normal text-kumo-subtle type-tedix-body"
				>
					{pending
						? "Publishing your changes"
						: dirty
							? "Unsaved changes"
							: saved || organization.metadata?.tediWidget
								? "Published"
								: "Not published"}
				</span>
			</Surface>
			{!validation.success && (
				<Alert variant="destructive">
					<AlertTitle>Check your draft</AlertTitle>
					<AlertDescription>
						<ul>
							{validation.error.issues.map((issue, index) => (
								<li key={index}>{draftIssueMessage(issue)}</li>
							))}
						</ul>
					</AlertDescription>
				</Alert>
			)}
			{mutation.isError && (
				<Alert variant="destructive">
					<AlertTitle>Could not publish</AlertTitle>
					<AlertDescription>
						{errorMessage(
							mutation.error,
							"Your draft is saved here. Try again.",
						)}
					</AlertDescription>
				</Alert>
			)}
			<SettingsSection>
				<SectionHeader>
					<SectionTitle>OS quick chat</SectionTitle>
				</SectionHeader>
				<SettingsSectionContent className="grid gap-4">
					{tedis.isError ? (
						<LoadError
							title="Could not load tedis."
							error={tedis.error}
							onRetry={() => {
								if (tedis.isFetchNextPageError) void tedis.fetchNextPage();
								else void tedis.refetch();
							}}
							retrying={tedis.isFetching}
						/>
					) : tedis.isPending || tedis.hasNextPage ? (
						<p role="status" className="text-kumo-subtle type-tedix-body">
							Loading tedis…
						</p>
					) : (
						<WidgetTediSelection
							disabled={pending}
							value={draft.tediSelection}
							tedis={(tedis.data?.pages.flatMap((page) => page.data) ?? [])
								.filter((tedi) => tedi.status === "active" && !tedi.retiredAt)
								.map((tedi) => ({
									id: tedi.id,
									name: tedi.displayName || tedi.name,
								}))}
							onChange={(value) => edit("tediSelection", value)}
						/>
					)}
					<p className="font-normal text-kumo-subtle type-tedix-body">
						Customer widget tedis are configured per business in Access
						settings.
					</p>
				</SettingsSectionContent>
			</SettingsSection>
			<p className="font-normal text-kumo-subtle type-tedix-body">
				Applies to all your customer apps on their next widget load.
			</p>
			<div className="grid min-w-0 items-start gap-8 @min-[55rem]/widget-editor:grid-cols-[minmax(0,1fr)_340px]">
				<aside className="order-first grid gap-3 @min-[55rem]/widget-editor:sticky @min-[55rem]/widget-editor:top-20 @min-[55rem]/widget-editor:order-last">
					<Button
						variant="secondary"
						className="justify-self-start @min-[55rem]/widget-editor:hidden"
						aria-expanded={previewOpen}
						onClick={() => setPreviewOpen((value) => !value)}
					>
						{previewOpen ? "Hide preview" : "Preview"}
					</Button>
					<div
						className={
							previewOpen
								? undefined
								: "hidden @min-[55rem]/widget-editor:block"
						}
					>
						<WidgetAppearancePreview config={candidate} />
					</div>
				</aside>
				<div className="grid gap-8">
					<fieldset
						disabled={pending}
						className="@container/widget-fields grid min-w-0 gap-8"
					>
						<ExperienceContentSections
							ids={ids}
							draft={draft}
							pending={pending}
							edit={edit}
							starters={starters}
							onStartersChange={(value) => {
								setStarters(value);
								mutation.reset();
							}}
							onLocaleChange={(value) => {
								const next = { ...candidate, locale: value };
								setDraft(next);
								setStarters(starterText(next));
								mutation.reset();
							}}
						/>
						<ExperienceQuotaSection ids={ids} draft={draft} edit={edit} />
					</fieldset>
				</div>
			</div>
		</div>
	);
}
