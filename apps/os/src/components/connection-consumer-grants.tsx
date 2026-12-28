import type { ConnectionConsumerGrants } from "@tedix/api-contract/schemas/connection-credentials";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { LoadError, Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Skeleton } from "@/components/kumo/skeleton";
import { Switch } from "@/components/kumo/switch";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { skillCatalogPagesQueryOptions } from "@/lib/query-options/skills";
import { tediRosterPagesQueryOptions } from "@/lib/query-options/tedis";

const DIRECTORY_PAGE_SIZE = 100;

type Draft = {
	source: ConnectionConsumerGrants | undefined;
	mode: ConnectionConsumerGrants["mode"];
	tediIds: string[];
	skills: Array<{ id: string; revision: number }>;
};

function includesSkill(
	skills: Draft["skills"],
	skill: { id: string; revision: number },
) {
	return skills.some(
		(item) => item.id === skill.id && item.revision === skill.revision,
	);
}

export function ConnectionConsumerGrantsEditor({
	providerId,
	connectionInstanceId,
	accountLabel,
	canManage,
	scope = "tenant",
}: {
	providerId: string;
	connectionInstanceId?: string;
	accountLabel?: string;
	canManage: boolean;
	/** "user" edits the signed-in person's own rule for their personal account. */
	scope?: "tenant" | "user";
}) {
	const queryClient = useQueryClient();
	const personal = scope === "user";
	const input = {
		providerId,
		scope,
		...(connectionInstanceId ? { connectionInstanceId } : {}),
	};
	const options = osQuery.connections.getConsumerGrants.queryOptions({ input });
	const grants = useQuery(options);
	const tedis = useInfiniteQuery(
		tediRosterPagesQueryOptions(DIRECTORY_PAGE_SIZE),
	);
	const skills = useInfiniteQuery(
		skillCatalogPagesQueryOptions(DIRECTORY_PAGE_SIZE),
	);
	useLoadRemainingPages(tedis);
	useLoadRemainingPages(skills);
	const [draft, setDraft] = useState<Draft | null>(null);
	const current = draft?.source === grants.data ? draft : null;
	const mode = current?.mode ?? grants.data?.mode ?? "all";
	const tediIds =
		current?.tediIds ??
		(grants.data?.mode === "selected" ? grants.data.tediIds : []);
	const selectedSkills =
		current?.skills ??
		(grants.data?.mode === "selected" ? grants.data.skills : []);
	const saved = grants.data;
	const dirty =
		saved != null &&
		(mode !== saved.mode ||
			(saved.mode === "selected" &&
				(tediIds.length !== saved.tediIds.length ||
					tediIds.some((id) => !saved.tediIds.includes(id)) ||
					selectedSkills.length !== saved.skills.length ||
					selectedSkills.some(
						(skill) => !includesSkill(saved.skills, skill),
					))));
	const rosterComplete = tedis.isSuccess && !tedis.hasNextPage;
	const catalogComplete = skills.isSuccess && !skills.hasNextPage;
	const listsLoaded = grants.isSuccess && rosterComplete && catalogComplete;
	const readsReady =
		listsLoaded &&
		!grants.isFetching &&
		!tedis.isFetching &&
		!skills.isFetching;
	const save = useMutation({
		...osQuery.connections.setConsumerGrants.mutationOptions(),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: options.queryKey });
			setDraft(null);
		},
	});
	const disabled = !canManage || !readsReady || save.isPending;
	const set = (next: Partial<Omit<Draft, "source">>) => {
		save.reset();
		setDraft({
			source: grants.data,
			mode,
			tediIds,
			skills: selectedSkills,
			...next,
		});
	};
	const roster = tedis.data?.pages.flatMap((page) => page.data) ?? [];
	const catalog = skills.data?.pages.flatMap((page) => page.entries) ?? [];
	const missingTediIds = rosterComplete
		? tediIds.filter((id) => !roster.some((tedi) => tedi.id === id))
		: [];
	// A changed skill stays listed at its earlier versions too. Show those only
	// when the current one is not ticked, once per skill.
	const olderSkills = catalogComplete
		? selectedSkills.filter(
				(selected, index) =>
					selectedSkills.findIndex((item) => item.id === selected.id) ===
						index &&
					!catalog.some(
						(skill) =>
							skill.id === selected.id && includesSkill(selectedSkills, skill),
					),
			)
		: [];
	const failedRead = grants.isError || tedis.isError || skills.isError;

	return (
		<div
			className="grid gap-3"
			data-connection-consumer-grants={connectionInstanceId ?? "default"}
		>
			<div className="flex min-h-8 flex-wrap items-center gap-3">
				<Switch
					aria-label={
						personal
							? `Allow tedis, skills and connected agents to use ${accountLabel ?? providerId}`
							: `Allow everyone in the organization to use ${accountLabel ?? providerId}`
					}
					checked={mode === "all"}
					disabled={disabled}
					onCheckedChange={(checked) =>
						set({ mode: checked ? "all" : "selected" })
					}
				/>
				<span>
					{personal
						? "Tedis, skills and connected agents working for you"
						: "Everyone in the organization"}
				</span>
			</div>
			{personal ? (
				<p className="m-0 text-kumo-subtle type-tedix-label">
					{mode === "all"
						? "You can always use this account yourself. Turn this off to choose which tedis and skills may use it."
						: "You can always use this account yourself, including from your signed-in chat and coding plugins. Other members and connected agents cannot. Only the tedis and skills ticked below may use it; if none are ticked, none can. A changed skill keeps its access unless it needs more tools; then tick it again."}
				</p>
			) : (
				<p className="m-0 text-kumo-subtle type-tedix-label">
					{mode === "all"
						? "Turn this off to choose which tedis and skills may use this account."
						: "Only the tedis and skills ticked below can use this account; connected agents cannot. If none are ticked, nobody can use it. A changed skill keeps its access unless it needs more tools; then tick it again."}
				</p>
			)}
			{!listsLoaded && !failedRead ? (
				<div
					role="status"
					aria-label="Loading who can use this account"
					className="grid gap-4 sm:grid-cols-2"
				>
					{["Tedis", "Skills"].map((label) => (
						<div key={label} aria-hidden="true" className="grid gap-2">
							<span className="mb-1 font-medium">{label}</span>
							{["w-24", "w-32", "w-20"].map((width) => (
								<div key={width} className="flex items-center gap-2">
									<Skeleton className="size-4 rounded-sm" />
									<Skeleton className={`h-3 ${width}`} />
								</div>
							))}
						</div>
					))}
				</div>
			) : null}
			{failedRead ? (
				<LoadError
					title="Could not load who can use this account"
					retrying={grants.isFetching || tedis.isFetching || skills.isFetching}
					onRetry={() => {
						if (grants.isError) void grants.refetch();
						if (tedis.isFetchNextPageError) void tedis.fetchNextPage();
						else if (tedis.isError) void tedis.refetch();
						if (skills.isFetchNextPageError) void skills.fetchNextPage();
						else if (skills.isError) void skills.refetch();
					}}
					error={grants.error ?? tedis.error ?? skills.error}
				/>
			) : null}
			{mode === "selected" && listsLoaded && (
				<div className="grid gap-4 sm:grid-cols-2">
					<fieldset className="m-0 grid min-w-0 gap-2 border-0 p-0">
						<legend className="mb-1 font-medium">Tedis</legend>
						{roster.map((tedi) => (
							<Checkbox
								key={tedi.id}
								label={tedi.displayName?.trim() || tedi.name}
								checked={tediIds.includes(tedi.id)}
								disabled={disabled}
								onCheckedChange={(checked) =>
									set({
										tediIds: checked
											? [...tediIds, tedi.id]
											: tediIds.filter((id) => id !== tedi.id),
									})
								}
							/>
						))}
						{missingTediIds.map((id) => (
							<Checkbox
								key={id}
								label="A tedi that is no longer available"
								checked
								disabled={disabled}
								onCheckedChange={(checked) => {
									if (!checked)
										set({ tediIds: tediIds.filter((item) => item !== id) });
								}}
							/>
						))}
					</fieldset>
					<fieldset className="m-0 grid min-w-0 gap-2 border-0 p-0">
						<legend className="mb-1 font-medium">Skills</legend>
						{catalog.map((skill) => {
							const selected = { id: skill.id, revision: skill.revision };
							return (
								<Checkbox
									key={`${skill.id}:${skill.revision}`}
									label={skill.title}
									checked={includesSkill(selectedSkills, selected)}
									disabled={disabled}
									onCheckedChange={(checked) =>
										set({
											skills: checked
												? [...selectedSkills, selected]
												: selectedSkills.filter(
														(item) => item.id !== selected.id,
													),
										})
									}
								/>
							);
						})}
						{olderSkills.map((selected) => {
							const title = catalog.find(
								(skill) => skill.id === selected.id,
							)?.title;
							return (
								<Checkbox
									key={`${selected.id}:${selected.revision}`}
									label={
										title
											? `${title} · earlier version`
											: "A skill that is no longer available"
									}
									checked
									disabled={disabled}
									onCheckedChange={(checked) => {
										if (!checked)
											set({
												skills: selectedSkills.filter(
													(item) => item.id !== selected.id,
												),
											});
									}}
								/>
							);
						})}
					</fieldset>
				</div>
			)}
			{!canManage ? (
				<p className="m-0 text-kumo-subtle type-tedix-label">
					{personal
						? "You need workspace access to change who can use your account."
						: "Only an organization admin can change who can use this account."}
				</p>
			) : null}
			{save.isError ? (
				<Alert variant="destructive">
					<AlertDescription>
						{errorMessage(
							save.error,
							"Could not save who can use this. Try again.",
						)}
					</AlertDescription>
				</Alert>
			) : null}
			{save.isSuccess ? <p role="status">Who can use this was saved.</p> : null}
			{dirty && (
				<Button
					size="sm"
					className="w-fit"
					disabled={disabled}
					onClick={() =>
						save.mutate({
							...input,
							policy:
								mode === "all"
									? { mode: "all" }
									: { mode: "selected", tediIds, skills: selectedSkills },
						})
					}
				>
					Save who can use this
				</Button>
			)}
		</div>
	);
}
