import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	RoutingProfilePatchSchema,
	type RoutingProfileState,
	type RoutingProfilePatch,
	type RoutingProfileScope,
	type RoutingProfileTarget,
	type RoutingRouteRef,
	type SetRoutingProfileInput,
} from "@tedix/api-contract/schemas/routing-profile";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { errorMessage } from "@/lib/orpc-error";
import { Button } from "@/components/kumo/button";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";

const SCOPES = [
	{ value: "organization", label: "Organization" },
	{ value: "project", label: "Project" },
	{ value: "owner", label: "Work owner" },
] as const;
const routeName = (route: RoutingRouteRef | null) =>
	route
		? [
				route.tool,
				route.model ?? "any model",
				route.effort ?? "any effort",
			].join(" · ")
		: "None (first offered route)";

export function RoutingProfilePanel() {
	const [scope, setScope] = useState<RoutingProfileScope>("organization");
	const [scopeId, setScopeId] = useState("");
	const [selectedId, selectId] = useState("");
	const target: RoutingProfileTarget =
		scope === "organization" ? { scope } : { scope, scopeId: selectedId };
	return (
		<SettingsSection aria-label="Routing profile">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Routing profile</SectionTitle>
					<SectionDescription>
						Clef picks the route with the best measured success rate on this
						kind of Work. Until some route has 5 results, it uses the default
						route. Routes switched off are never picked. Work owner settings
						take precedence over project and organization settings.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-4">
				<SettingsForm
					className="flex flex-wrap items-end gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						selectId(scopeId.trim());
					}}
				>
					<div className="min-w-40">
						<KumoSelect<RoutingProfileScope>
							label="Profile scope"
							value={scope}
							items={[...SCOPES]}
							onValueChange={(next) => {
								if (!next) return;
								setScope(next);
								setScopeId("");
								selectId("");
							}}
						/>
					</div>
					{scope !== "organization" && (
						<>
							<div className="min-w-56">
								<Input
									label={
										scope === "project" ? "Project ID" : "Work owner's user ID"
									}
									value={scopeId}
									onChange={(event) => setScopeId(event.target.value)}
									maxLength={128}
									required
								/>
							</div>
							<Button
								type="submit"
								variant="outline"
								disabled={!scopeId.trim()}
							>
								Open profile
							</Button>
						</>
					)}
				</SettingsForm>
				{(scope === "organization" || selectedId) && (
					<ProfileEditor key={JSON.stringify(target)} target={target} />
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function ProfileEditor({ target }: { target: RoutingProfileTarget }) {
	const cache = useQueryClient();
	const options = osQuery.routingMode.getProfile.queryOptions({
		input: target,
	});
	const state = useQuery(options);
	const save = useMutation({
		mutationFn: (input: SetRoutingProfileInput) =>
			osApi.routingMode.setProfile(input),
		onSuccess: (data) => cache.setQueryData(options.queryKey, data),
	});
	if (state.isPending)
		return <LoadingArea className="h-28" label="Loading routing profile" />;
	if (state.isError)
		return (
			<Alert variant="destructive">
				<AlertTitle>Routing profile could not be loaded</AlertTitle>
				<AlertDescription>
					{errorMessage(
						state.error,
						"Routing settings could not be loaded. Check your connection and try again.",
					)}{" "}
					<Button variant="outline" onClick={() => void state.refetch()}>
						Retry
					</Button>
				</AlertDescription>
			</Alert>
		);
	const { data } = state;
	return (
		<>
			{save.error && (
				<Alert variant="destructive">
					<AlertTitle>Routing profile could not be saved</AlertTitle>
					<AlertDescription>
						{errorMessage(
							save.error,
							"The change could not be saved. Try again.",
						)}
					</AlertDescription>
				</Alert>
			)}
			<ProfileFields
				key={JSON.stringify(data.patch)}
				data={data}
				busy={save.isPending}
				onSave={(patch) => save.mutate({ ...target, patch })}
			/>
		</>
	);
}

type RouteRow = {
	tool: string;
	model: string;
	effort: string;
	enabled: boolean;
};
const text = (value: string | null) => value ?? "";
const optional = (value: string) => value.trim() || null;

function ProfileFields({
	data,
	busy,
	onSave,
}: {
	data: RoutingProfileState;
	busy: boolean;
	onSave: (patch: RoutingProfilePatch | null) => void;
}) {
	const { patch, inherited, effective, canEdit } = data;
	const [error, setError] = useState<string>();
	const [defaultRoute, setDefaultRoute] = useState({
		tool: text(patch?.defaultRoute?.tool ?? null),
		model: text(patch?.defaultRoute?.model ?? null),
		effort: text(patch?.defaultRoute?.effort ?? null),
	});
	const [routes, setRoutes] = useState<RouteRow[]>(
		(patch?.routes ?? []).map((route) => ({
			tool: route.tool,
			model: text(route.model),
			effort: text(route.effort),
			enabled: route.enabled,
		})),
	);
	const updateRoute = (index: number, next: Partial<RouteRow>) =>
		setRoutes((rows) =>
			rows.map((row, at) => (at === index ? { ...row, ...next } : row)),
		);
	if (!canEdit)
		return (
			<div className="grid gap-2">
				<Text as="p">Default route: {routeName(effective.defaultRoute)}</Text>
				{effective.routes.map((route) => (
					<Text as="p" key={routeName(route)}>
						{routeName(route)}: {route.enabled ? "on" : "off"}
					</Text>
				))}
			</div>
		);
	return (
		<SettingsForm
			className="grid gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				const parsed = RoutingProfilePatchSchema.safeParse({
					escalationLadder: patch?.escalationLadder,
					...(defaultRoute.tool.trim() && {
						defaultRoute: {
							tool: defaultRoute.tool.trim(),
							model: optional(defaultRoute.model),
							effort: optional(defaultRoute.effort),
						},
					}),
					...(routes.length && {
						routes: routes.map((route) => ({
							tool: route.tool.trim(),
							model: optional(route.model),
							effort: optional(route.effort),
							enabled: route.enabled,
						})),
					}),
				});
				if (!parsed.success) {
					setError("Every route needs a tool name.");
					return;
				}
				setError(undefined);
				onSave(
					parsed.data.defaultRoute ||
						parsed.data.routes ||
						parsed.data.escalationLadder !== undefined
						? parsed.data
						: null,
				);
			}}
		>
			<fieldset className="grid gap-2">
				<legend className="mb-2">
					<Text role="label" weight="medium">
						Default route
					</Text>
				</legend>
				<Text role="caption" tone="secondary">
					Leave the tool empty to use {routeName(inherited.defaultRoute)}. Leave
					the model or effort empty to match any.
				</Text>
				<div className="grid gap-3 sm:grid-cols-3">
					{(["tool", "model", "effort"] as const).map((field) => (
						<Input
							key={field}
							label={field[0]!.toUpperCase() + field.slice(1)}
							value={defaultRoute[field]}
							onChange={(event) =>
								setDefaultRoute((route) => ({
									...route,
									[field]: event.target.value,
								}))
							}
						/>
					))}
				</div>
			</fieldset>
			<fieldset className="grid gap-2">
				<legend className="mb-2">
					<Text role="label" weight="medium">
						Routes switched on or off
					</Text>
				</legend>
				<Text role="caption" tone="secondary">
					Routes are on unless switched off here.
					{inherited.routes.some((route) => !route.enabled) &&
						` Already off: ${inherited.routes
							.filter((route) => !route.enabled)
							.map(routeName)
							.join(", ")}.`}
				</Text>
				{routes.map((route, index) => (
					<div
						// biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity until saved
						key={index}
						className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_1fr_auto_auto]"
					>
						{(["tool", "model", "effort"] as const).map((field) => (
							<Input
								key={field}
								label={field[0]!.toUpperCase() + field.slice(1)}
								value={route[field]}
								onChange={(event) =>
									updateRoute(index, { [field]: event.target.value })
								}
							/>
						))}
						<KumoSelect<"on" | "off">
							label="Switch"
							value={route.enabled ? "on" : "off"}
							items={[
								{ value: "on", label: "On" },
								{ value: "off", label: "Off" },
							]}
							onValueChange={(next) =>
								next && updateRoute(index, { enabled: next === "on" })
							}
						/>
						<Button
							type="button"
							variant="outline"
							onClick={() =>
								setRoutes((rows) => rows.filter((_, at) => at !== index))
							}
						>
							Remove
						</Button>
					</div>
				))}
				<div>
					<Button
						type="button"
						variant="outline"
						onClick={() =>
							setRoutes((rows) => [
								...rows,
								{ tool: "", model: "", effort: "", enabled: false },
							])
						}
					>
						Add route
					</Button>
				</div>
			</fieldset>
			{error && (
				<Text as="p" role="caption">
					{error}
				</Text>
			)}
			<div className="flex flex-wrap gap-2">
				<Button type="submit" disabled={busy}>
					Save profile
				</Button>
				<Button
					type="button"
					variant="outline"
					disabled={busy || !patch}
					onClick={() => onSave(null)}
				>
					Reset profile
				</Button>
			</div>
		</SettingsForm>
	);
}
