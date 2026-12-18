import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { useEffect, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Input } from "@/components/kumo/input";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { WorkspaceSkillDrafts } from "./workspace-skill-drafts";

export function WorkspaceSkillDraftPanel({
	workspaceId,
	resources,
}: {
	workspaceId: string;
	resources: OsWorkspaceResource[];
}) {
	const context = useOsOperationalContext();
	const queryClient = useQueryClient();
	const canManage =
		context.data?.authority.permissions.includes("team:manage") === true;
	const [search, setSearch] = useState("");
	const [debouncedSearch, setDebouncedSearch] = useState("");
	const [skillId, setSkillId] = useState("");
	useEffect(() => {
		const timeout = window.setTimeout(() => setDebouncedSearch(search), 250);
		return () => window.clearTimeout(timeout);
	}, [search]);
	const skills = useQuery({
		...osQuery.skills.listByOrg.queryOptions({
			input: {
				summary: true,
				limit: 100,
				offset: 0,
				query: debouncedSearch || undefined,
			},
		}),
		enabled: canManage,
	});
	const available = (skills.data?.entries ?? []).filter(
		(skill) =>
			skill.lifecycleState !== "archived" &&
			!resources.some((resource) => resource.providerResourceId === skill.id),
	);
	const attach = useMutation({
		mutationFn: () => {
			const selected = available.find((skill) => skill.id === skillId);
			if (!selected) throw new Error("Choose an existing skill.");
			return osApi.osWorkspaces.resources.create({
				workspaceId,
				selection: {
					providerId: "tedix",
					connectionScope: "tenant",
					resourceType: "skill",
					providerResourceId: selected.id,
					name: selected.title,
					metadata: {},
					requiredScopes: [],
				},
			});
		},
		onSuccess: () => {
			setSkillId("");
			return queryClient.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
			});
		},
	});
	if (!canManage && !resources.length) return null;
	return (
		<section className="grid gap-3" aria-label="Skill draft proposals">
			<SectionEyebrow title="Skill draft proposals" />
			{resources.map((resource) => (
				<Surface key={resource.id} className="p-3">
					<Text weight="semibold">{resource.name}</Text>
					<WorkspaceSkillDrafts workspaceId={workspaceId} resource={resource} />
				</Surface>
			))}
			{canManage && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Link an existing skill
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<div className="mt-2 grid gap-2">
							<Input
								aria-label="Find existing skill"
								placeholder="Find a skill by name or slug"
								value={search}
								onChange={(event) => {
									setSearch(event.target.value);
									setSkillId("");
								}}
							/>
							{skills.isError && (
								<LoadError
									title="Skills could not be loaded."
									error={skills.error}
									onRetry={skills.refetch}
									retrying={skills.isFetching}
								/>
							)}
							<Select
								disabled={search !== debouncedSearch}
								value={skillId}
								onValueChange={(value) => value && setSkillId(value)}
							>
								<SelectTrigger aria-label="Existing workspace skill">
									<SelectValue placeholder="Choose an existing skill" />
								</SelectTrigger>
								<SelectContent>
									{available.map((skill) => (
										<SelectItem key={skill.id} value={skill.id}>
											{skill.title} · {skill.slug} · v{skill.revision}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Button
								size="sm"
								variant="outline"
								disabled={!skillId || attach.isPending}
								onClick={() => attach.mutate()}
							>
								Link selected skill
							</Button>
							{attach.isError && (
								<Text role="label" tone="error">
									{errorMessage(attach.error, "The skill could not be linked.")}
								</Text>
							)}
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</section>
	);
}
