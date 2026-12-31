import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	PageSection,
	SectionTitle,
	SectionDescription,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { orpcErrorCode } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { inputLabel } from "@/lib/skill-anatomy-labels";
import { useTediNames } from "@/lib/use-tedi-names";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const states = {
	allowed: "Allowed",
	ended: "Permission ended",
	not_allowed: "Asks each time",
};

const stateNotes = {
	allowed: "This tedi can use it in this skill without asking each time.",
	ended:
		"The earlier permission has ended, for example because the skill was edited, someone withdrew it or the 30 days ran out. A person must approve each use again.",
	not_allowed: "A person must approve each use.",
};

export function SkillToolPermissions({ skill }: { skill: SkillEntry }) {
	const names = useTediNames();
	const [chosen, setChosen] = useState("");
	const tediId = skill.tediId || chosen;
	const authority = useOsOperationalContext();
	const role = authority.data?.authority.role;
	const manage = role === "owner" || role === "admin";
	return (
		<PageSection aria-labelledby="tool-permissions">
			<SectionTitle id="tool-permissions">
				Tools that can change or delete things
			</SectionTitle>
			<SectionDescription>
				A person approves each use of these tools. An owner or admin can allow
				one for 30 days instead. Editing the skill or withdrawing the permission
				ends it sooner.
			</SectionDescription>
			{skill.tediId ? (
				<Text role="body" className="m-0">
					Tedi: {names[skill.tediId] ?? "Name not available"}
				</Text>
			) : (
				<KumoSelect<string>
					label="Tedi"
					placeholder="Choose a tedi"
					value={chosen}
					onValueChange={(value) => setChosen(value ?? "")}
				>
					{Object.entries(names).map(([id, name]) => (
						<KumoSelect.Option key={id} value={id}>
							{name}
						</KumoSelect.Option>
					))}
				</KumoSelect>
			)}
			{tediId && (
				<PermissionRows
					key={`${tediId}:${skill.revision}:${manage}`}
					skill={skill}
					tediId={tediId}
					manage={manage}
				/>
			)}
		</PageSection>
	);
}

function PermissionRows({
	skill,
	tediId,
	manage,
}: {
	skill: SkillEntry;
	tediId: string;
	manage: boolean;
}) {
	const cache = useQueryClient();
	const summary = useQuery({
		...osQuery.skills.get.queryOptions({
			input: {
				id: skill.id,
				consentForTedi: tediId,
				expectedSkillRevision: skill.revision,
			},
		}),
		enabled: !manage,
	});
	const reviews = useQuery({
		...osQuery.mcpGovernance.listSkillToolConsents.queryOptions({
			input: {
				skillId: skill.id,
				reviewForTedi: tediId,
				expectedSkillRevision: skill.revision,
			},
		}),
		enabled: manage,
	});
	type Review = NonNullable<NonNullable<typeof reviews.data>["tools"]>[number];
	const change = useMutation({
		mutationFn: async (tool: Review) => {
			if (tool.consentId)
				return osApi.mcpGovernance.revokeSkillToolConsent({
					id: tool.consentId,
				});
			if (!tool.mountDigest || !tool.accountRevision)
				throw new Error("The account could not be checked.");
			return osApi.mcpGovernance.issueSkillToolConsent({
				skillId: skill.id,
				skillRevision: skill.revision,
				tediId,
				namespace: tool.namespace,
				method: tool.method,
				appSlug: tool.appSlug,
				toolId: tool.toolId,
				expectedMountDigest: tool.mountDigest,
				expectedAccountRevision: tool.accountRevision,
				expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(),
			});
		},
		onSettled: async () => {
			await Promise.all([
				cache.invalidateQueries({
					queryKey: osQuery.skills.get.key({ input: { id: skill.id } }),
				}),
				cache.invalidateQueries({
					queryKey: osQuery.mcpGovernance.listSkillToolConsents.key({
						input: { skillId: skill.id },
					}),
				}),
			]);
		},
	});
	const query = manage ? reviews : summary;
	const tools = manage ? reviews.data?.tools : summary.data?.toolStatuses;
	if (query.isPending)
		return (
			<p role="status" className="m-0 text-kumo-subtle type-tedix-body">
				Checking permissions…
			</p>
		);
	if (query.isError || !tools)
		return (
			<LoadError
				title="Could not load these permissions"
				error={query.error}
				// An owner or admin has nobody to ask for access.
				help={
					manage && orpcErrorCode(query.error) === "FORBIDDEN"
						? "Your role may have changed. Reload the page, then try again."
						: undefined
				}
				onRetry={() => query.refetch()}
				retrying={query.isFetching}
				retryLabel="Try again"
			/>
		);
	if (!tools.length)
		return (
			<Text role="body" tone="secondary" className="m-0">
				This skill uses no tools that can change or delete things.
			</Text>
		);
	return (
		<>
			<ul className="m-0 grid list-none gap-3 p-0 type-tedix-body">
				{tools.map((tool) => {
					const review =
						manage && "mountDigest" in tool ? (tool as Review) : null;
					return (
						<li
							key={`${tool.namespace}.${tool.method}:${review?.toolId ?? ""}`}
						>
							<span className="flex flex-wrap items-center gap-2">
								<span>
									<strong>{review?.title || inputLabel(tool.method)}</strong> in{" "}
									{inputLabel(tool.namespace)}
								</span>
								<Badge
									variant={tool.status === "allowed" ? "success" : "outline"}
								>
									{states[tool.status]}
								</Badge>
							</span>
							<p className="m-0">
								It can change or delete information in{" "}
								{inputLabel(tool.namespace)}. {stateNotes[tool.status]}
							</p>
							{review?.description && (
								<p className="m-0 line-clamp-4 break-words text-kumo-subtle">
									What the provider says it does: {review.description}
								</p>
							)}
							{review && (
								<div className="flex flex-wrap items-center gap-3">
									<span>
										{review.account ??
											"No connected account was found for this tool."}
									</span>
									{review.account &&
										!review.consentId &&
										!review.accountRevision && (
											<span>
												{review.accountRefusal ??
													"Tedix could not check this account, so you cannot allow the tool now. Check the account in Admin > Connections."}
											</span>
										)}
									{(review.consentId || review.accountRevision) && (
										<Button
											variant="outline"
											size="sm"
											disabled={change.isPending || query.isFetching}
											onClick={() => change.mutate(review)}
										>
											{review.consentId
												? "Withdraw permission"
												: "Allow for 30 days"}
										</Button>
									)}
								</div>
							)}
						</li>
					);
				})}
			</ul>
			{change.isError && (
				<p role="alert" className="m-0 text-kumo-danger type-tedix-body">
					{change.error.message}
				</p>
			)}
		</>
	);
}
