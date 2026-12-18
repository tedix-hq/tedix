import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { appListQueryOptions } from "@/lib/query-options/apps";
import { osQuery } from "@/lib/os-query-options";

const GATEWAY_SLUG_SUFFIX = "-unified";
const TOOL_POLL_MS = 3000;
const TOOL_POLL_TIMEOUT_MS = 120_000;

function slugFrom(name: string) {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60);
}

/** "From OpenAPI": create an app from a public spec URL and list its tools. */
export function CreateOpenApiAppView({ onClose }: { onClose: () => void }) {
	const client = useQueryClient();
	const [name, setName] = useState("");
	const [specUrl, setSpecUrl] = useState("");
	const [baseUrl, setBaseUrl] = useState("");
	const [pollingExpired, setPollingExpired] = useState(false);
	const apps = useQuery(appListQueryOptions(100));
	const gateway = apps.data?.data.find((app) =>
		app.slug.endsWith(GATEWAY_SLUG_SUFFIX),
	);
	const appSlug = slugFrom(name);

	const create = useMutation({
		mutationFn: () =>
			osApi.catalog.createTenantOpenApiMcpApp({
				appSlug,
				name: name.trim(),
				specUrl: specUrl.trim(),
				...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
				targetAggregatorSlug: gateway!.slug,
				dryRun: false,
			}),
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: osQuery.apps.key() });
			void client.invalidateQueries({ queryKey: osQuery.catalog.key() });
		},
	});
	const created = create.data;
	const createdSlug = created?.baseApp.slug;
	useEffect(() => {
		if (!createdSlug) return;
		const timeout = setTimeout(
			() => setPollingExpired(true),
			TOOL_POLL_TIMEOUT_MS,
		);
		return () => clearTimeout(timeout);
	}, [createdSlug]);

	const tools = useQuery({
		...osQuery.apps.getBySlugWithTools.queryOptions({
			input: { slug: createdSlug ?? "" },
		}),
		enabled: Boolean(createdSlug),
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		refetchInterval: (query) =>
			pollingExpired ||
			query.state.status === "error" ||
			query.state.data?.tools.length
				? false
				: TOOL_POLL_MS,
	});
	const toolRows = tools.data?.tools ?? [];

	if (created) {
		return (
			<div className="grid gap-3" aria-label="Created app">
				<Alert>
					<AlertTitle>{created.baseApp.name} created</AlertTitle>
					<AlertDescription>{created.summary}</AlertDescription>
				</Alert>
				{tools.isError ? (
					<LoadError
						title="App tools could not be loaded"
						error={tools.error}
						onRetry={() => tools.refetch()}
						retrying={tools.isFetching}
					/>
				) : (
					<Text as="p" role="label" tone="secondary" className="m-0">
						{toolRows.length
							? `${toolRows.length} tools`
							: pollingExpired
								? "No tools were found."
								: "Reading the spec to build tools. They appear here when ready."}
					</Text>
				)}
				{toolRows.length > 0 && (
					<ul aria-label="App tools" className="m-0 grid gap-1 pl-5">
						{toolRows.map((tool) => (
							<li key={tool.id}>
								<Text as="span" role="body">
									{tool.title || tool.toolId}
								</Text>
							</li>
						))}
					</ul>
				)}
				<div>
					<Button onClick={onClose}>Done</Button>
				</div>
			</div>
		);
	}

	const ready = Boolean(name.trim() && appSlug && specUrl.trim() && gateway);
	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				if (ready && !create.isPending) create.mutate();
			}}
		>
			<div className="grid gap-1">
				<Label htmlFor="openapi-app-name">App name</Label>
				<Input
					id="openapi-app-name"
					value={name}
					onChange={(event) => setName(event.target.value)}
					disabled={create.isPending}
				/>
			</div>
			<div className="grid gap-1">
				<Label htmlFor="openapi-spec-url">OpenAPI spec URL</Label>
				<Input
					id="openapi-spec-url"
					type="url"
					placeholder="https://example.com/openapi.json"
					value={specUrl}
					onChange={(event) => setSpecUrl(event.target.value)}
					disabled={create.isPending}
				/>
			</div>
			<div className="grid gap-1">
				<Label htmlFor="openapi-base-url">API base URL (optional)</Label>
				<Input
					id="openapi-base-url"
					type="url"
					placeholder="Taken from the spec when empty"
					value={baseUrl}
					onChange={(event) => setBaseUrl(event.target.value)}
					disabled={create.isPending}
				/>
			</div>
			{apps.isError && (
				<LoadError
					title="Couldn't load the app list"
					error={apps.error}
					onRetry={() => apps.refetch()}
					retrying={apps.isFetching}
				/>
			)}
			{apps.isSuccess && !gateway && (
				<Text as="p" role="label" tone="secondary" className="m-0">
					This organization has no gateway app to attach the new app to.
				</Text>
			)}
			{create.isError && (
				<Alert variant="destructive">
					<AlertTitle>App not created</AlertTitle>
					<AlertDescription>{errorMessage(create.error)}</AlertDescription>
				</Alert>
			)}
			<div>
				<Button type="submit" disabled={!ready} loading={create.isPending}>
					Create app
				</Button>
			</div>
		</form>
	);
}
