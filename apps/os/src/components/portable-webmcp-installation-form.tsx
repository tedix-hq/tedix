import { Checkbox } from "@/components/kumo/checkbox";
import type { PortableWebMcpProfile } from "@tedix/api-contract/schemas/portable-webmcp";
import { useState, type Dispatch, type SetStateAction } from "react";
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
import { buildPortableCatalogTool } from "./portable-webmcp-catalog-tool";

export type Configuration = Awaited<
	ReturnType<typeof osApi.tedis.listPortableWebMcpConfigurations>
>[number];

export async function publishPortableWebMcpRollout(input: {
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

export function PortableWebMcpRoutes({
	eligibleTools,
	profile,
	setProfile,
}: {
	eligibleTools: Configuration["eligibleTools"];
	profile: PortableWebMcpProfile;
	setProfile: (profile: PortableWebMcpProfile) => void;
}) {
	const [actionDrafts, setActionDrafts] = useState<
		Record<string, { prepareCallable?: string; convergeCallable?: string }>
	>({});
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
		<>
			{profile.routes.map((route, routeIndex) => (
				<Surface key={`${route.id}:${routeIndex}`} className="grid gap-3 p-3">
					<div className="grid gap-2 md:grid-cols-2">
						<Label className="grid gap-1">
							Page rule name
							<Input
								aria-label={`Page rule ${routeIndex + 1} name`}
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
							Page key (the key the site sends for this page)
							<Input
								aria-label={`Page rule ${routeIndex + 1} page key`}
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
						{eligibleTools.map((tool) => {
							const checked = route.tools.some(
								(item) => item.callable === tool.callable,
							);
							const actionDraft = actionDrafts[tool.callable] ?? {};
							const readTools = eligibleTools.filter(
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
														? " · asks before it changes anything"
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
													aria-label={`Tool that prepares the change for ${tool.title ?? tool.toolId}`}
												>
													<SelectValue placeholder="Choose the tool that prepares the change" />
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
													aria-label={`Tool that checks the result for ${tool.title ?? tool.toolId}`}
												>
													<SelectValue placeholder="Choose the tool that checks the result" />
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
						Remove page rule
					</Button>
				</Surface>
			))}
		</>
	);
}

export function PortableWebMcpRolloutSites({
	configurations,
	installationId,
	rolloutIds,
	setRolloutIds,
	targetCount,
}: {
	configurations: Configuration[];
	installationId: string;
	rolloutIds: string[];
	setRolloutIds: Dispatch<SetStateAction<string[]>>;
	targetCount: number;
}) {
	return (
		<>
			{targetCount > 0 && (
				<p className="text-kumo-subtle type-tedix-label">
					These changes will also be published to {targetCount} selected{" "}
					{targetCount === 1 ? "site" : "sites"}. Each site is checked first for
					changes made since you opened this page.
				</p>
			)}
			<Surface className="grid gap-2 p-3">
				<p className="font-medium">Publish to other sites</p>
				<p className="text-kumo-subtle type-tedix-label">
					Choose sites to update. If someone changed a site after you opened
					this page, publishing stops and that site is not overwritten.
				</p>
				{configurations
					.filter((item) => item.installationId !== installationId)
					.map((item) => (
						<Checkbox
							key={item.installationId}
							label={`Site ${item.externalTenantId}`}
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
		</>
	);
}
