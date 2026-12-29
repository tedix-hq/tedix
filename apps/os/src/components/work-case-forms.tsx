import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { useContext, useMemo, useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { WorkActorOwnerContext } from "@/components/work-actor-avatar";
import {
	WORK_EPIC_KIND_LABELS,
	type WorkEpicKind,
} from "@/components/work-cases-pages";
import { osApi } from "@/lib/api";
import { orpcErrorCode } from "@/lib/orpc-error";
import { memberDirectoryQueryOptions } from "@/lib/query-options/admin";
import { projectPortfolioQueryOptions } from "@/lib/query-options/projects";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { MutationError } from "./work-operations-shared";
import { OperationPicker } from "./operation-picker";

const EPIC_KIND_OPTIONS = Object.entries(WORK_EPIC_KIND_LABELS).map(
	([value, label]) => ({ value, label }),
);

const caseFormSchema = z.object({
	title: z.string().trim().min(1, "Give the work group a name."),
});

/** Project names by id, from the shared Projects read. */
export function useProjectNames() {
	const portfolio = useQuery(projectPortfolioQueryOptions());
	return useMemo(
		() =>
			new Map(
				(portfolio.data?.data ?? []).map((row) => [
					row.project.id,
					row.project.name,
				]),
			),
		[portfolio.data],
	);
}

/** Owner/admin action: move the epic to another non-archived project. */
export function MoveEpicToProject({
	open,
	onOpenChange,
	currentProjectId,
	projectOptions,
	isPending,
	error,
	onMove,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	currentProjectId: string | null;
	projectOptions: { value: string; label: string }[];
	isPending: boolean;
	error: unknown;
	onMove: (projectId: string, onDone: () => void) => void;
}) {
	const [projectId, setProjectId] = useState("");
	const options = projectOptions.filter(
		(option) => option.value !== currentProjectId,
	);
	const conflict = orpcErrorCode(error) === "CONFLICT";
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={onOpenChange}
			title="Move to project"
			description="The work group will use the new project's goal. Linked tasks keep their own projects and history."
			confirmLabel="Move"
			pendingLabel="Moving…"
			isPending={isPending}
			confirmDisabled={!projectId}
			error={
				conflict
					? new Error(
							"This work group changed and has been reloaded. Choose the project again.",
						)
					: error
			}
			onConfirm={() =>
				onMove(projectId, () => {
					onOpenChange(false);
					setProjectId("");
				})
			}
		>
			<OperationPicker
				label="Choose a project"
				options={options}
				value={projectId}
				onSelect={setProjectId}
			/>
		</ConfirmDialog>
	);
}

export function NewWorkStreamForm({
	projects,
	onCreated,
}: {
	projects: ReadonlyMap<string, string>;
	onCreated: () => Promise<void>;
}) {
	const currentUserId = useContext(WorkActorOwnerContext);
	const context = useOsOperationalContext();
	const organizationId = context.data?.organization?.id ?? "";
	const members = useInfiniteQuery({
		...memberDirectoryQueryOptions(organizationId),
		enabled: Boolean(organizationId),
	});
	const [ownerId, setOwnerId] = useState(currentUserId ?? "");
	const [projectId, setProjectId] = useState("");
	const [kind, setKind] = useState<WorkEpicKind>("other");
	const create = useMutation({
		mutationFn: (value: z.output<typeof caseFormSchema>) =>
			osApi.workItems.createCase({
				title: value.title,
				kind,
				accountableOwnerType: "user",
				accountableOwnerId: ownerId || currentUserId || "",
				...(projectId ? { projectId } : {}),
			}),
		onSuccess: async () => {
			form.reset();
			setProjectId("");
			setKind("other");
			await onCreated();
		},
	});
	const form = useZodForm({
		schema: caseFormSchema,
		defaultValues: { title: "" },
		validateOn: "submit",
		onSubmit: ({ value }) => create.mutate(value),
	});
	const ownerOptions = (
		members.data?.pages.flatMap((page) => page.data) ?? []
	).flatMap((member) =>
		member.descopeUserId
			? [{ value: member.descopeUserId, label: member.name || member.email }]
			: [],
	);
	const projectOptions = [...projects]
		.map(([value, label]) => ({ value, label }))
		.sort((a, b) => a.label.localeCompare(b.label));
	return (
		<Surface className="p-4">
			<form
				className="grid gap-3 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] md:items-end"
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					void form.handleSubmit();
				}}
			>
				<FormField form={form} name="title" label="Name">
					{(field, meta) => <FormInput field={field} {...meta} />}
				</FormField>
				<div className="grid min-w-0 gap-1">
					<Text as="span" role="label" tone="secondary">
						Kind
					</Text>
					<OperationPicker
						label="Choose kind"
						options={EPIC_KIND_OPTIONS}
						value={kind}
						onSelect={(value) => setKind(value as WorkEpicKind)}
					/>
				</div>
				<div className="grid min-w-0 gap-1">
					<Text as="span" role="label" tone="secondary">
						Owner
					</Text>
					<OperationPicker
						label="Choose owner"
						options={ownerOptions}
						value={ownerId || currentUserId || ""}
						selectedLabel={
							!ownerId || ownerId === currentUserId ? "You" : undefined
						}
						status={
							context.isError ||
							members.isError ||
							(!organizationId && !context.isPending)
								? "error"
								: members.isPending
									? "loading"
									: "ready"
						}
						onRetry={() => {
							if (!organizationId || context.isError) void context.refetch();
							else if (members.isFetchNextPageError)
								void members.fetchNextPage();
							else void members.refetch();
						}}
						onSelect={setOwnerId}
					/>
					{members.hasNextPage && (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={members.isFetching}
							onClick={() => void members.fetchNextPage()}
						>
							{members.isFetchingNextPage
								? "Loading owners…"
								: members.isFetchNextPageError
									? "Retry loading more owners"
									: "Load more owners"}
						</Button>
					)}
				</div>
				<div className="grid min-w-0 gap-1">
					<Text as="span" role="label" tone="secondary">
						Project (optional)
					</Text>
					<OperationPicker
						label="Choose project"
						options={projectOptions}
						value={projectId}
						onSelect={setProjectId}
					/>
				</div>
				<Button
					type="submit"
					disabled={create.isPending || !(ownerId || currentUserId)}
				>
					{create.isPending ? "Creating…" : "Create"}
				</Button>
			</form>
			<MutationError error={create.error} />
		</Surface>
	);
}
