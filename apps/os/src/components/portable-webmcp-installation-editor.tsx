import { Checkbox } from "@/components/kumo/checkbox";
import type { PortableWebMcpProfile } from "@tedix/api-contract/schemas/portable-webmcp";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { osApi } from "@/lib/api";
import { portableWebMcpConfigurationsQueryOptions } from "@/lib/query-options/connections";
import { buildPortableCatalogTool } from "./portable-webmcp-catalog-tool";

type Configuration = Awaited<
	ReturnType<typeof osApi.tedis.listPortableWebMcpConfigurations>
>[number];

async function publishPortableWebMcpRollout(input: {
	profile: PortableWebMcpProfile;
	changeSummary: string;
	targets: Pick<Configuration, "installationId" | "revision">[];
	publish?: typeof osApi.tedis.publishPortableWebMcpProfile;
}) {
	const publish = input.publish ?? osApi.tedis.publishPortableWebMcpProfile;
	const published: string[] = [];
	for (const target of input.targets) {
		await publish({
			installationId: target.installationId,
			expectedRevision: target.revision,
			profile: input.profile,
			changeSummary: input.changeSummary,
		});
		published.push(target.installationId);
	}
	return published;
}

export function PortableWebMcpInstallationEditor({
	configuration,
	fallbackProfile,
}: {
	configuration: Configuration;
	fallbackProfile?: PortableWebMcpProfile;
}) {
	const client = useQueryClient();
	const [rolloutIds, setRolloutIds] = useState<string[]>([]);
	const [profile, setProfile] = useState<PortableWebMcpProfile>(
		configuration.profile ?? fallbackProfile ?? { version: 1, routes: [] },
	);
	const [changeSummary, setChangeSummary] = useState("Update page tools");
	const [actionDrafts, setActionDrafts] = useState<
		Record<string, { prepareCallable?: string; convergeCallable?: string }>
	>({});
	const mutation = useMutation({
		mutationFn: (nextProfile: PortableWebMcpProfile) =>
			osApi.tedis.publishPortableWebMcpProfile({
				installationId: configuration.installationId,
				expectedRevision: configuration.revision,
				profile: nextProfile,
				changeSummary,
			}),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: portableWebMcpConfigurationsQueryOptions().queryKey,
			}),
	});
	const rolloutTargets = (
		configuration.installationId
			? (client.getQueryData<Configuration[]>(
					portableWebMcpConfigurationsQueryOptions().queryKey,
				) ?? [])
			: []
	).filter((item) => rolloutIds.includes(item.installationId));
	const rollout = useMutation({
		mutationFn: () =>
			publishPortableWebMcpRollout({
				profile,
				changeSummary: `Rollout: ${changeSummary}`,
				targets: rolloutTargets,
			}),
		onSettled: () =>
			client.invalidateQueries({
				queryKey: portableWebMcpConfigurationsQueryOptions().queryKey,
			}),
	});
	const updateRoute = (
		index: number,
		update: (
			route: PortableWebMcpProfile["routes"][number],
		) => PortableWebMcpProfile["routes"][number],
	) =>
		setProfile({
			...profile,
			routes: profile.routes.map((route, routeIndex) =>
				routeIndex === index ? update(route) : route,
			),
		});
	return (
		<Surface tier="panel" className="grid gap-4 p-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<p className="font-medium">Site {configuration.externalTenantId}</p>
					<p className="text-kumo-subtle type-tedix-label">
						{configuration.hostTenantNamespace} tool prefix · revision{" "}
						{configuration.revision}
					</p>
				</div>
				<Badge
					variant={
						configuration.activation.status === "ready"
							? "success"
							: configuration.activation.status === "blocked"
								? "error"
								: "secondary"
					}
				>
					{configuration.activation.status === "ready"
						? `${configuration.activation.routeCount} page rules · ${configuration.activation.admittedToolCount} tools ready`
						: configuration.activation.status === "blocked"
							? `Blocked · ${configuration.activation.reasonCodes.join(", ")}`
							: "Profile not published"}
				</Badge>
				<Button
					variant="secondary"
					onClick={() =>
						setProfile({
							...profile,
							routes: [
								...profile.routes,
								{
									id: `route-${profile.routes.length + 1}`,
									match: { routeKey: `route-${profile.routes.length + 1}` },
									tools: [],
								},
							],
						})
					}
				>
					Add route
				</Button>
			</div>
			{profile.routes.map((route, routeIndex) => (
				<Surface key={`${route.id}:${routeIndex}`} className="grid gap-3 p-3">
					<div className="grid gap-2 md:grid-cols-2">
						<Label className="grid gap-1">
							Route id
							<Input
								aria-label={`Route ${routeIndex + 1} id`}
								value={route.id}
								onChange={(event) =>
									updateRoute(routeIndex, (item) => ({
										...item,
										id: event.target.value,
									}))
								}
							/>
						</Label>
						<Label className="grid gap-1">
							Stable route key
							<Input
								aria-label={`Route ${routeIndex + 1} key`}
								value={route.match.routeKey ?? ""}
								onChange={(event) =>
									updateRoute(routeIndex, (item) => ({
										...item,
										match: {
											...item.match,
											routeKey: event.target.value || undefined,
										},
									}))
								}
							/>
						</Label>
					</div>
					<div className="grid gap-2 md:grid-cols-2">
						{configuration.eligibleTools.map((tool) => {
							const checked = route.tools.some(
								(item) => item.callable === tool.callable,
							);
							const actionDraft = actionDrafts[tool.callable] ?? {};
							const readTools = configuration.eligibleTools.filter(
								(candidate) => candidate.writeCapability === "read",
							);
							const action =
								tool.writeCapability === "write" &&
								actionDraft.prepareCallable &&
								actionDraft.convergeCallable
									? {
											prepareCallable: actionDraft.prepareCallable,
											convergeCallable: actionDraft.convergeCallable,
											confirmationTitle: `Confirm ${tool.title ?? tool.toolId}`,
											confirmationLabel: tool.title ?? tool.toolId,
										}
									: undefined;
							return (
								<Surface key={tool.callable} className="grid gap-2 p-3">
									<Checkbox
										label={
											<span>
												<strong>
													{tool.title ?? tool.toolId}
													{tool.writeCapability === "write"
														? " · confirmed write"
														: ""}
												</strong>
												<span className="block text-kumo-subtle type-tedix-label">
													{tool.description ?? tool.callable}
												</span>
											</span>
										}
										checked={checked}
										disabled={
											tool.writeCapability === "write" &&
											(!actionDraft.prepareCallable ||
												!actionDraft.convergeCallable)
										}
										onCheckedChange={(nextChecked) =>
											updateRoute(routeIndex, (item) => ({
												...item,
												tools: nextChecked
													? [
															...item.tools,
															buildPortableCatalogTool(tool, action),
														]
													: item.tools.filter(
															(entry) => entry.callable !== tool.callable,
														),
											}))
										}
									/>
									{tool.writeCapability === "write" && (
										<div className="grid gap-2">
											<Select
												value={actionDraft.prepareCallable ?? ""}
												onValueChange={(value) =>
													setActionDrafts((current) => ({
														...current,
														[tool.callable]: {
															...current[tool.callable],
															prepareCallable: value || undefined,
														},
													}))
												}
											>
												<SelectTrigger
													aria-label={`${tool.toolId} preparation tool`}
												>
													<SelectValue placeholder="Choose preparation tool" />
												</SelectTrigger>
												<SelectContent>
													{readTools.map((candidate) => (
														<SelectItem
															key={candidate.callable}
															value={candidate.callable}
														>
															{candidate.title ?? candidate.toolId}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
											<Select
												value={actionDraft.convergeCallable ?? ""}
												onValueChange={(value) =>
													setActionDrafts((current) => ({
														...current,
														[tool.callable]: {
															...current[tool.callable],
															convergeCallable: value || undefined,
														},
													}))
												}
											>
												<SelectTrigger
													aria-label={`${tool.toolId} convergence tool`}
												>
													<SelectValue placeholder="Choose convergence tool" />
												</SelectTrigger>
												<SelectContent>
													{readTools.map((candidate) => (
														<SelectItem
															key={candidate.callable}
															value={candidate.callable}
														>
															{candidate.title ?? candidate.toolId}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</div>
									)}
								</Surface>
							);
						})}
					</div>
					<Button
						variant="secondary"
						size="sm"
						onClick={() =>
							setProfile({
								...profile,
								routes: profile.routes.filter(
									(_, index) => index !== routeIndex,
								),
							})
						}
					>
						Remove route
					</Button>
				</Surface>
			))}
			<Label className="grid gap-1">
				Change summary
				<Input
					aria-label="Page tool change summary"
					value={changeSummary}
					onChange={(event) => setChangeSummary(event.target.value)}
				/>
			</Label>
			{rolloutTargets.length > 0 && (
				<p className="text-kumo-subtle type-tedix-label">
					This revision will also be published to {rolloutTargets.length}{" "}
					selected {rolloutTargets.length === 1 ? "site" : "sites"}. Each site
					is checked against its current revision before publishing.
				</p>
			)}
			<Surface className="grid gap-2 p-3">
				<p className="font-medium">Publish to other sites</p>
				<p className="text-kumo-subtle type-tedix-label">
					Choose sites to update. If a site’s revision changed since you loaded
					it, publishing stops without overwriting that site.
				</p>
				{(
					client.getQueryData<Configuration[]>(
						portableWebMcpConfigurationsQueryOptions().queryKey,
					) ?? []
				)
					.filter(
						(item) => item.installationId !== configuration.installationId,
					)
					.map((item) => (
						<Checkbox
							key={item.installationId}
							label={`Site ${item.externalTenantId} · revision ${item.revision}`}
							checked={rolloutIds.includes(item.installationId)}
							onCheckedChange={(checked) =>
								setRolloutIds((current) =>
									checked
										? [...current, item.installationId]
										: current.filter((id) => id !== item.installationId),
								)
							}
						/>
					))}
			</Surface>
			<div className="flex flex-wrap gap-2">
				<Button
					loading={mutation.isPending}
					disabled={
						mutation.isPending ||
						profile.routes.some((route) => route.tools.length === 0)
					}
					onClick={() => mutation.mutate(profile)}
				>
					Publish changes
				</Button>
				<Button
					loading={rollout.isPending}
					variant="secondary"
					disabled={
						rollout.isPending ||
						rolloutTargets.length === 0 ||
						profile.routes.some((route) => route.tools.length === 0)
					}
					onClick={() => rollout.mutate()}
				>
					Publish to selected sites
				</Button>
				{configuration.history
					.slice()
					.reverse()
					.slice(1, 4)
					.map((revision) => (
						<Button
							key={revision.revision}
							variant="secondary"
							disabled={mutation.isPending}
							onClick={() => {
								setChangeSummary(`Restore revision ${revision.revision}`);
								mutation.mutate(revision.profile);
							}}
						>
							Restore revision {revision.revision}
						</Button>
					))}
				{mutation.isSuccess && <Badge variant="success">Published</Badge>}
				{mutation.isError && (
					<span role="alert" className="text-kumo-danger">
						The page tool changes could not be published. Refresh if another
						editor published first.
					</span>
				)}
				{rollout.isSuccess && (
					<Badge variant="success">Rollout published</Badge>
				)}
				{rollout.isError && (
					<span role="alert" className="text-kumo-danger">
						Publishing stopped. Refresh to see which sites were updated before a
						site was out of date or unavailable.
					</span>
				)}
			</div>
		</Surface>
	);
}
