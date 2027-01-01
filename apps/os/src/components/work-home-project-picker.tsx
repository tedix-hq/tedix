import { germanCopy } from "@/shared/os-copy-de";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "./kumo/button";
import { Checkbox } from "./kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "./kumo/dialog";
import { Empty } from "./kumo/empty";
import { Input } from "./kumo/input";
import { Label } from "./kumo/label";
import { Skeleton } from "./kumo/skeleton";
import { Text } from "./kumo/text";
import { WorkReadFailure } from "./work-surface-primitives";
import { sendKeys } from "@/lib/send-key";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { useState } from "react";

const PROJECT_PAGE = 50;

function ProjectPickerSkeleton() {
	return (
		<div
			className="grid gap-2"
			role="status"
			aria-label={germanCopy("Loading projects", "Projekte werden geladen")}
		>
			{Array.from({ length: 4 }, (_, index) => (
				<div key={index} className="flex items-center gap-2">
					<Skeleton className="size-4 shrink-0" />
					<Skeleton className="h-4 w-40" />
				</div>
			))}
		</div>
	);
}

function projectKey(name: string) {
	return (
		name
			.trim()
			.replace(/[^A-Za-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "project"
	);
}

/**
 * An archived project keeps its key, and names in other scripts share one, so a
 * taken key gets a short ending instead of stopping the person.
 */
export async function createNamedProject(
	name: string,
	sends: ReturnType<typeof sendKeys>,
	taskImportId?: string,
) {
	const input = sends.keyed({ name, key: projectKey(name), taskImportId });
	const create = async () => {
		try {
			return await osApi.projects.create(input);
		} catch (error) {
			if ((error as { code?: unknown } | null)?.code !== "CONFLICT")
				throw error;
			return osApi.projects.create({
				...input,
				key: `${input.key.slice(0, 35)}-${crypto.randomUUID().slice(0, 4)}`,
			});
		}
	};
	const project = await create();
	sends.saved();
	return project;
}

export function CreateProjectButton({
	onCreated,
}: {
	onCreated?: (projectId: string) => void;
}) {
	const queryClient = useQueryClient();
	const [creating, setCreating] = useState(false);
	const [name, setName] = useState("");
	const [sends] = useState(sendKeys);
	const create = useMutation({
		mutationFn: (value: string) => createNamedProject(value, sends),
		onSuccess: async (project) => {
			setName("");
			setCreating(false);
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.projects() });
			onCreated?.(project.id);
		},
	});
	const trimmed = name.trim();
	return (
		<Dialog
			open={creating}
			onOpenChange={(open) => {
				if (!open && create.isPending) return;
				setCreating(open);
				if (!open) {
					setName("");
					create.reset();
				}
			}}
		>
			<DialogTrigger render={<Button size="sm">New project</Button>} />
			<DialogContent size="sm" showCloseButton={!create.isPending}>
				<DialogHeader>
					<DialogTitle>New project</DialogTitle>
					<DialogDescription>
						Group related tasks and follow their progress.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (trimmed && !create.isPending) create.mutate(trimmed);
					}}
				>
					<Label>
						Project name
						<Input
							maxLength={200}
							value={name}
							disabled={create.isPending}
							onChange={(event) => setName(event.target.value)}
						/>
					</Label>
					{create.isError && (
						<Text role="body" tone="error" as="p" aria-live="polite">
							Could not create the project. Try again.
						</Text>
					)}
					<DialogFooter>
						<Button
							type="submit"
							disabled={!trimmed}
							loading={create.isPending}
						>
							Create project
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** Projects to follow on Work home, fifty at a time. */
export function WorkHomeProjectPicker({
	projectIds,
	disabled,
	onChange,
}: {
	projectIds: string[];
	disabled: boolean;
	onChange: (projectIds: string[]) => void;
}) {
	const [offset, setOffset] = useState(0);
	const available = useQuery(projectListQueryOptions(PROJECT_PAGE, { offset }));
	return (
		<fieldset className="grid max-h-64 gap-2 overflow-auto">
			<legend>Projects to follow</legend>
			{available.isPending && <ProjectPickerSkeleton />}
			{available.isError && (
				<WorkReadFailure
					title="Could not load projects"
					error={available.error}
					onRetry={() => available.refetch()}
				/>
			)}
			{available.data && available.data.data.length === 0 && offset === 0 && (
				<Empty
					appearance="quiet"
					title="No projects yet"
					description="Create a project to follow its activity here."
				>
					<CreateProjectButton />
				</Empty>
			)}
			{available.data?.data.map((project) => (
				<Checkbox
					key={project.id}
					label={project.name}
					checked={projectIds.includes(project.id)}
					disabled={disabled}
					onCheckedChange={(checked) =>
						onChange(
							checked
								? [...projectIds, project.id]
								: projectIds.filter((id) => id !== project.id),
						)
					}
				/>
			))}
			{(offset > 0 || available.data?.pagination.hasMore) && (
				<div className="flex gap-2">
					<Button
						size="sm"
						variant="ghost"
						disabled={!offset}
						onClick={() => setOffset((n) => Math.max(0, n - PROJECT_PAGE))}
					>
						Previous projects
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={!available.data?.pagination.hasMore}
						onClick={() => setOffset((n) => n + PROJECT_PAGE)}
					>
						More projects
					</Button>
				</div>
			)}
		</fieldset>
	);
}
