import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { Button } from "@/components/kumo/button";
import {
	PageSection,
	SectionTitle,
	SectionDescription,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { inputLabel } from "@/lib/skill-anatomy-labels";
import { useTediNames } from "@/lib/use-tedi-names";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const states = {
	allowed: "Allowed",
	ended: "Ended",
	not_allowed: "Not allowed",
};

const stateNotes = {
	allowed: "This tedi can use it in this skill without asking each time.",
	ended:
		"The earlier permission no longer applies, for example because the skill was edited, someone withdrew it or its time ran out.",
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
				Destructive tool permissions
			</SectionTitle>
			<SectionDescription>
				These are the permissions recorded for this revision. Allow a tool for
				30 days without asking on each run. Editing the skill or withdrawing
				permission ends it sooner.
			</SectionDescription>
			{skill.tediId ? (
				<Text role="body" className="m-0">
					Tedi: {names[skill.tediId] ?? skill.tediId}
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
			<div
				role="alert"
				className="flex flex-wrap items-center gap-x-3 gap-y-2 type-tedix-body"
			>
				Could not read these permissions.
				<Button
					variant="outline"
					size="sm"
					onClick={() => void query.refetch()}
				>
					Try again
				</Button>
			</div>
		);
	if (!tools.length)
		return (
			<Text role="body" tone="secondary" className="m-0">
				No destructive tools found for this revision.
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
							<strong>{review?.title || inputLabel(tool.method)}</strong> in{" "}
							{inputLabel(tool.namespace)} · {states[tool.status]}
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
											"No verified account for this permission."}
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
											{review.consentId ? "Withdraw" : "Allow for 30 days"}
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
