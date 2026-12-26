import { Plus, X } from "@phosphor-icons/react";
import { useStore } from "@tanstack/react-form";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Input } from "@/components/kumo/input";
import { PageSection } from "@/components/kumo/page";
import { Switch } from "@/components/kumo/switch";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { isImeComposing } from "@/lib/keyboard";
import { AppTabHeader } from "./app-detail-tab-shared";
import type { McpOAuthSectionForm } from "./app-mcp-oauth-form";

export function McpToolAuthSection({
	form,
	tools,
	canManage,
}: {
	form: McpOAuthSectionForm;
	tools: Array<Pick<AppTool, "id" | "toolId" | "title">>;
	canManage: boolean;
}) {
	const toolAuthRequirements = useStore(
		form.store,
		(state) => state.values.toolAuthRequirements,
	);
	const toolScopes = useStore(form.store, (state) => state.values.toolScopes);
	const newScopeInputs = useStore(
		form.store,
		(state) => state.values.newScopeInputs,
	);

	function handleToolAuthToggle(toolId: string, required: boolean) {
		form.setFieldValue("toolAuthRequirements", (prev) => ({
			...prev,
			[toolId]: {
				...prev[toolId],
				authRequired: required,
				scopes: prev[toolId]?.scopes ?? [],
			},
		}));
	}

	function handleToolScopeInputChange(toolId: string, value: string) {
		form.setFieldValue("newScopeInputs", (prev) => ({
			...prev,
			[toolId]: value,
		}));
	}

	function handleAddToolScope(toolId: string) {
		const tokens = (newScopeInputs[toolId] ?? "").split(/\s+/).filter(Boolean);
		if (tokens.length === 0) return;

		form.setFieldValue("toolScopes", (prev) => {
			const existing = prev[toolId] ?? [];
			const added = [...new Set(tokens)].filter(
				(scope) => !existing.includes(scope),
			);
			if (added.length === 0) return prev;
			return { ...prev, [toolId]: [...existing, ...added] };
		});
		handleToolScopeInputChange(toolId, "");
	}

	function handleRemoveToolScope(toolId: string, scope: string) {
		form.setFieldValue("toolScopes", (prev) => ({
			...prev,
			[toolId]: (prev[toolId] ?? []).filter((entry) => entry !== scope),
		}));
	}

	return (
		<PageSection>
			<AppTabHeader
				title="Per-tool authentication"
				description="Configure which tools require authentication and their scope requirements. Tools not listed here will follow the server-level auth mode."
			/>
			{tools.length === 0 ? (
				<Empty
					appearance="quiet"
					title="No tools yet"
					description="Per-tool authentication appears here once this app has tools."
				/>
			) : (
				<Table scrollLabel="Per-tool auth requirements">
					<TableHeader>
						<TableRow>
							<TableHead className="w-[200px]">Tool</TableHead>
							<TableHead className="w-[120px]">Auth Required</TableHead>
							<TableHead>Required permissions</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{tools.map((tool) => {
							const authRequired =
								toolAuthRequirements[tool.toolId]?.authRequired ?? true;
							const scopes = toolScopes[tool.toolId] ?? [];
							const inputValue = newScopeInputs[tool.toolId] ?? "";

							return (
								<TableRow key={tool.id}>
									<TableCell className="font-medium">
										{tool.title}
										<Text
											as="p"
											role="label"
											tone="mono-secondary"
											className="m-0"
										>
											{tool.toolId}
										</Text>
									</TableCell>
									<TableCell>
										<Switch
											aria-label={`${authRequired ? "Disable" : "Require"} authentication for ${tool.title}`}
											checked={authRequired}
											onCheckedChange={(checked) =>
												handleToolAuthToggle(tool.toolId, checked)
											}
											disabled={!canManage}
										/>
									</TableCell>
									<TableCell>
										<div className="space-y-2">
											<div className="flex flex-wrap gap-1">
												{scopes.map((scope) => (
													<Badge
														key={scope}
														variant="secondary"
														className="gap-1 pr-1"
													>
														{scope}
														<Button
															variant="ghost"
															size="icon-xs"
															aria-label={`Remove ${scope} scope`}
															type="button"
															disabled={!canManage}
															onClick={() =>
																handleRemoveToolScope(tool.toolId, scope)
															}
															className="ml-0.5 rounded-full"
															icon={<X size={10} aria-hidden />}
														/>
													</Badge>
												))}
											</div>
											<div className="flex items-center gap-1.5">
												<Input
													aria-label={`New scope for ${tool.title}`}
													value={inputValue}
													disabled={!canManage}
													onChange={(event) =>
														handleToolScopeInputChange(
															tool.toolId,
															event.target.value,
														)
													}
													onKeyDown={(event) => {
														if (
															event.key === "Enter" &&
															!isImeComposing(event)
														) {
															event.preventDefault();
															handleAddToolScope(tool.toolId);
														}
													}}
													placeholder="e.g., read:data"
													size="sm"
												/>
												<Button
													type="button"
													aria-label={`Add scope to ${tool.title}`}
													variant="ghost"
													size="icon-sm"
													disabled={!canManage}
													onClick={() => handleAddToolScope(tool.toolId)}
													icon={<Plus size={14} aria-hidden />}
												/>
											</div>
										</div>
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			)}
		</PageSection>
	);
}
