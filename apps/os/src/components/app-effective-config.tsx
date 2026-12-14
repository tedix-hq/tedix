import { useQuery } from "@tanstack/react-query";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { Badge } from "@/components/kumo/badge";
import { SettingsSection } from "@/components/kumo/page";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import {
	appConfigVersionsQueryOptions,
	appEffectiveConfigQueryOptions,
} from "@/lib/query-options/apps";
import { errorMessage } from "@/lib/orpc-error";
import {
	AppTabError,
	AppTabLoading,
	AppTabTable,
} from "./app-detail-tab-shared";

type ConfigRow = { path: string; value: JsonValue; overridden: boolean };

function isObject(value: JsonValue | undefined): value is {
	[key: string]: JsonValue;
} {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Flattens nested objects to dotted paths; a leaf is overridden when the
 * active version sets that same path (the server deep-merges objects). */
function flatten(
	value: JsonValue,
	override: JsonValue | undefined,
	path: string,
	rows: ConfigRow[],
) {
	if (isObject(value) && Object.keys(value).length > 0) {
		for (const [key, child] of Object.entries(value)) {
			flatten(
				child,
				isObject(override) ? override[key] : undefined,
				path ? `${path}.${key}` : key,
				rows,
			);
		}
		return;
	}
	rows.push({ path, value, overridden: override !== undefined });
}

export function AppEffectiveConfig({ appId }: { appId: string }) {
	const effective = useQuery(appEffectiveConfigQueryOptions(appId));
	const versions = useQuery(appConfigVersionsQueryOptions(appId));

	if (effective.isPending || versions.isPending) {
		return <AppTabLoading label="Loading effective configuration" />;
	}
	const failed = effective.isError
		? effective
		: versions.isError
			? versions
			: null;
	if (failed || !effective.data) {
		return (
			<AppTabError
				title="Effective configuration is unavailable"
				query={failed ?? effective}
			>
				{errorMessage(
					failed?.error,
					"The effective configuration could not be read.",
				)}
			</AppTabError>
		);
	}

	const { config, activeConfigVersionId, activeConfigVersionNumber } =
		effective.data;
	const override = versions.data?.find(
		(row) => row.id === activeConfigVersionId,
	)?.config;
	const rows: ConfigRow[] = [];
	flatten(config, override, "", rows);

	return (
		<SettingsSection
			id="app-settings-effective-config"
			heading="Effective configuration"
			headingId="app-effective-config-heading"
		>
			<Text as="p" tone="secondary">
				{activeConfigVersionNumber === null
					? "No active config version, so these are the live app values."
					: `Live app values merged with the overrides from version ${activeConfigVersionNumber}.`}
			</Text>
			<AppTabTable
				label="Effective configuration"
				headings={
					<>
						<TableHead>Setting</TableHead>
						<TableHead>Value</TableHead>
						<TableHead>Source</TableHead>
					</>
				}
			>
				{rows.map((row) => (
					<TableRow key={row.path}>
						<TableCell className="font-mono">{row.path}</TableCell>
						<TableCell className="font-mono break-all">
							{JSON.stringify(row.value)}
						</TableCell>
						<TableCell>
							{row.overridden ? <Badge>Override</Badge> : "Live app"}
						</TableCell>
					</TableRow>
				))}
			</AppTabTable>
		</SettingsSection>
	);
}
