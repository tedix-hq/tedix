import { useDeferredValue, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Wrench } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { PageSection } from "@/components/kumo/page";
import { Pagination } from "@/components/kumo/pagination";
import { SearchInput } from "@/components/kumo/search-input";
import { Text } from "@/components/kumo/text";
import { TableHead } from "@/components/kumo/table";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import {
	APP_TOOLS_PAGE_SIZE,
	appToolsListQueryOptions,
} from "@/lib/query-options/apps";
import {
	AppTabTable,
	AppTabHeader,
	AppTabEmpty,
	AppTabError,
	AppTabLoading,
} from "./app-detail-tab-shared";
import { ToolCreateDialog } from "./app-tool-create-dialog";
import { GatewayToolsSection } from "./app-gateway-tools";
import { PendingToolReviews } from "./app-tool-pending-reviews";
import { ToolRow } from "./app-tool-row";
import { useReorderToolsMutation } from "./app-tools-hooks";
import { MAX_TOOL_QUERY_CHARS } from "./app-tools-shared";

export function AppToolInventory({
	appId,
	canManage,
}: {
	appId: string;
	canManage: boolean;
}) {
	const [addingTool, setAddingTool] = useState(false);
	const [toolQuery, setToolQuery] = useState("");
	const [toolPage, setToolPage] = useState(1);
	const deferredToolQuery = useDeferredValue(toolQuery.trim());
	const toolsQueryOptions = appToolsListQueryOptions(appId, {
		page: toolPage,
		query: deferredToolQuery || undefined,
	});

	const tools = useQuery({
		...toolsQueryOptions,
		enabled: appId.length > 0,
		staleTime: 30_000,
	});

	const toolRows = tools.data?.data ?? [];
	const undeclaredToolCount = toolRows.filter((t) => !t.writeCapability).length;

	// `pagination.total` is the exact search result count. `inventoryTotal`
	// remains the exact unfiltered count, so filtering never rewrites inventory.
	const toolTotal = tools.data?.pagination.total ?? 0;
	const inventoryTotal = tools.data?.inventoryTotal ?? 0;
	const toolPageCount = Math.max(1, Math.ceil(toolTotal / APP_TOOLS_PAGE_SIZE));
	// Clamped rather than reset, so a shrinking result set (a search, a delete)
	// cannot strand the collection on a page that no longer exists.
	const currentToolPage = Math.min(toolPage, toolPageCount);

	// The server stores each tool's position as its index in the list it is
	// sent, so an order is only well defined when this list is the whole
	// inventory: one page, no search.
	const canReorder =
		canManage &&
		!deferredToolQuery &&
		inventoryTotal > 1 &&
		inventoryTotal <= APP_TOOLS_PAGE_SIZE &&
		toolRows.length === inventoryTotal;
	const reorderMutation = useReorderToolsMutation(appId);
	const moveTool = (index: number, direction: -1 | 1) => {
		const ids = toolRows.map((row) => row.id);
		const target = index + direction;
		if (target < 0 || target >= ids.length) return;
		const moved = ids.splice(index, 1)[0];
		if (moved === undefined) return;
		ids.splice(target, 0, moved);
		reorderMutation.mutate(ids);
	};

	return (
		<>
			{canManage && <PendingToolReviews appId={appId} />}
			<PageSection aria-labelledby="app-tools-title">
				<AppTabHeader
					id="app-tools-title"
					title="Direct tools"
					description={
						<>
							Tools configured directly on this app. A gateway can also compose
							tools from other apps and the host.
						</>
					}
					actions={
						<div className="flex min-w-0 items-center gap-2 sm:shrink-0">
							{inventoryTotal > 0 && (
								<SearchInput
									aria-label="Search MCP tools"
									containerClassName="w-full sm:w-56"
									onChange={(event) => {
										setToolQuery(
											event.target.value.slice(0, MAX_TOOL_QUERY_CHARS),
										);
										setToolPage(1);
									}}
									placeholder="Search tools"
									value={toolQuery}
								/>
							)}
							{/*
							 * The inventory count, not the length of what one request
							 * returned: past the fetch limit the two differ, and the
							 * badge used to report the smaller number as if it were the
							 * whole app.
							 */}
							<Button
								size="sm"
								variant="outline"
								icon={<Plus size={14} />}
								title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
								disabled={!canManage}
								onClick={() => setAddingTool(true)}
							>
								Add tool
							</Button>
							<Badge variant="secondary">
								{tools.data
									? deferredToolQuery
										? `${toolTotal} of ${inventoryTotal}`
										: inventoryTotal
									: "—"}
							</Badge>
						</div>
					}
				/>
				<ToolCreateDialog
					appId={appId}
					open={addingTool}
					onOpenChange={setAddingTool}
				/>
				{tools.isPending && <AppTabLoading label="Loading tools" />}
				{tools.isError && (
					<AppTabError title="Tools are unavailable" query={tools} />
				)}
				{/*
				 * One empty state, two claims. Only the unfiltered branch may say the
				 * app has no tools, and it can only be reached when the server's
				 * exact `total` is zero; a search that found nothing reports its own
				 * reach instead of the app's inventory.
				 */}
				{tools.data && toolRows.length === 0 && (
					<AppTabEmpty
						icon={<Wrench size={20} />}
						title={
							deferredToolQuery
								? "No matching tools"
								: "No direct tools configured"
						}
						description={
							deferredToolQuery
								? `No tool in this app's ${inventoryTotal}-tool inventory matches this search.`
								: "No direct tools configured for this app. This does not mean its gateway has no tools."
						}
					/>
				)}
				{toolRows.length > 0 && (
					<Text as="p" role="label" tone="secondary" className="m-0">
						{undeclaredToolCount === 0
							? "All tools on this page declare what they do."
							: `${undeclaredToolCount} of ${toolRows.length} tools on this page ${undeclaredToolCount === 1 ? "has" : "have"} no declaration and ${undeclaredToolCount === 1 ? "is" : "are"} treated as able to change data.`}
					</Text>
				)}
				{toolRows.length > 0 && (
					<AppTabTable
						label="Direct tools"
						headings={
							<>
								<TableHead>Tool</TableHead>
								<TableHead className="text-right">Safety</TableHead>
								<TableHead className="text-right">Actions</TableHead>
							</>
						}
					>
						{toolRows.map((tool, index) => (
							<ToolRow
								key={tool.id}
								tool={tool}
								appId={appId}
								canManage={canManage}
								listKey={toolsQueryOptions.queryKey}
								reorder={
									canReorder
										? {
												canMoveUp: index > 0,
												canMoveDown: index < toolRows.length - 1,
												pending: reorderMutation.isPending,
												onMove: (direction) => moveTool(index, direction),
											}
										: undefined
								}
							/>
						))}
					</AppTabTable>
				)}
				{toolPageCount > 1 && (
					<Pagination
						className="flex-col items-stretch gap-3 sm:flex-row sm:items-center"
						page={currentToolPage}
						perPage={APP_TOOLS_PAGE_SIZE}
						totalCount={toolTotal}
						setPage={setToolPage}
					>
						<Pagination.Info />
						<Pagination.Controls controls="simple" />
					</Pagination>
				)}
			</PageSection>
			<GatewayToolsSection appId={appId} />
		</>
	);
}
