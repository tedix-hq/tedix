import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Wrench } from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { PageSection } from "@/components/kumo/page";
import { Pagination } from "@/components/kumo/pagination";
import { SearchInput } from "@/components/kumo/search-input";
import { Text } from "@/components/kumo/text";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import { APP_TOOLS_PAGE_SIZE } from "@/lib/query-options/apps";
import { osQuery } from "@/lib/os-query-options";
import {
	AppTabTable,
	AppTabHeader,
	AppTabEmpty,
	AppTabError,
	AppTabLoading,
} from "./app-detail-tab-shared";
import { scopeHint } from "./app-tool-schema";
import { MAX_TOOL_QUERY_CHARS } from "./app-tools-shared";

export function GatewayToolsSection({ appId }: { appId: string }) {
	const [gatewayQuery, setGatewayQuery] = useState("");
	const [gatewayPage, setGatewayPage] = useState(1);
	const gateway = useQuery({
		...osQuery.mcpServer.previewToolScopes.queryOptions({ input: { appId } }),
		enabled: appId.length > 0,
		staleTime: 30_000,
	});
	const gatewayTools = Object.entries(gateway.data?.toolScopes ?? {}).filter(
		([name]) => name.toLowerCase().includes(gatewayQuery.trim().toLowerCase()),
	);
	const currentGatewayPage = Math.min(
		gatewayPage,
		Math.max(1, Math.ceil(gatewayTools.length / APP_TOOLS_PAGE_SIZE)),
	);

	return (
		<PageSection aria-labelledby="gateway-tools-title">
			<AppTabHeader
				id="gateway-tools-title"
				title="Gateway tools"
				description={
					<>
						Configured tools from this app and its composed apps. Host-generated
						tools and your connection's granted access can differ; this is not a
						connection health check.
					</>
				}
				actions={
					<Badge variant="secondary">
						{gateway.data ? gateway.data.toolCount : "—"}
					</Badge>
				}
			/>
			{gateway.isPending && <AppTabLoading label="Loading gateway preview" />}
			{gateway.isError && (
				<AppTabError title="Gateway preview is unavailable" query={gateway} />
			)}
			{gateway.data && (
				<>
					{!gateway.data.complete && (
						<Alert>
							<AlertTitle>Partial gateway inventory</AlertTitle>
							<AlertDescription>
								Some sources could not be included:{" "}
								{gateway.data.skippedSources
									.map((source) => source.slug)
									.join(", ")}
								.
							</AlertDescription>
						</Alert>
					)}
					<SearchInput
						aria-label="Search gateway tools"
						placeholder="Search gateway tools"
						value={gatewayQuery}
						onChange={(event) => {
							setGatewayQuery(
								event.target.value.slice(0, MAX_TOOL_QUERY_CHARS),
							);
							setGatewayPage(1);
						}}
					/>
					{gatewayTools.length === 0 && (
						<AppTabEmpty
							icon={<Wrench size={20} />}
							title={
								gatewayQuery
									? "No matching gateway tools"
									: "No configured tools found in this preview"
							}
							description={
								gatewayQuery
									? "No tool name in the preview matches this search."
									: "Host-generated tools may still be available."
							}
						/>
					)}
					<AppTabTable
						label="Gateway tools"
						headings={
							<>
								<TableHead>Tool</TableHead>
								<TableHead>Required access</TableHead>
							</>
						}
					>
						{gatewayTools
							.slice(
								(currentGatewayPage - 1) * APP_TOOLS_PAGE_SIZE,
								currentGatewayPage * APP_TOOLS_PAGE_SIZE,
							)
							.map(([name, scopes]) => (
								<TableRow key={name}>
									<TableCell className="whitespace-normal break-all">
										<Text as="span">{name}</Text>
									</TableCell>
									<TableCell className="whitespace-normal">
										<div className="flex flex-wrap gap-2">
											{scopes.map((scope) => (
												<Badge
													key={scope}
													variant="outline"
													title={scopeHint(scope)}
												>
													{scope}
												</Badge>
											))}
										</div>
									</TableCell>
								</TableRow>
							))}
					</AppTabTable>
					{gatewayTools.length > APP_TOOLS_PAGE_SIZE && (
						<Pagination
							page={currentGatewayPage}
							perPage={APP_TOOLS_PAGE_SIZE}
							totalCount={gatewayTools.length}
							setPage={setGatewayPage}
						>
							<Pagination.Info />
							<Pagination.Controls controls="simple" />
						</Pagination>
					)}
				</>
			)}
		</PageSection>
	);
}
