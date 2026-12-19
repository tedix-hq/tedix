import type { CatalogMcpToolWithMetrics } from "@tedix/api-contract/schemas/catalog-mcp-surface";
import { Badge } from "@/components/kumo/badge";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { formatPercent } from "@/lib/format";

export function CatalogToolList({
	tools,
}: {
	tools: CatalogMcpToolWithMetrics[];
}) {
	return (
		<Collection aria-label="MCP tools">
			{tools.map((tool) => (
				<li key={tool.id} className="min-w-0 space-y-2 px-4 py-3">
					<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
						<Text
							as="code"
							role="body"
							tone="mono"
							weight="semibold"
							className="min-w-0 max-w-full [overflow-wrap:anywhere]"
						>
							{tool.toolName}
						</Text>
						<div className="flex flex-wrap gap-2">
							{tool.annotations?.readOnlyHint ? (
								<Badge variant="outline">Read-only</Badge>
							) : null}
							{tool.annotations?.destructiveHint ? (
								<Badge variant="error">Destructive</Badge>
							) : null}
							{tool.testSuccessRate != null ? (
								<Badge
									variant={
										tool.testSuccessRate >= 0.8
											? "success"
											: tool.testSuccessRate >= 0.5
												? "secondary"
												: "error"
									}
								>
									{formatPercent(tool.testSuccessRate)} success
								</Badge>
							) : null}
						</div>
					</div>
					{tool.description ? (
						<Text
							as="p"
							role="label"
							tone="secondary"
							className="[overflow-wrap:anywhere]"
						>
							{tool.description}
						</Text>
					) : null}
					{tool.inputSchema ? (
						<Collapsible className="min-w-0 type-tedix-caption">
							<CollapsibleDefaultTrigger className="cursor-pointer text-kumo-subtle hover:text-kumo-default">
								Input schema
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent className="min-w-0 max-w-full">
								<CodeBlock
									className="mt-1 max-h-48 w-full min-w-0 max-w-full overflow-auto"
									code={JSON.stringify(tool.inputSchema, null, 2)}
									lang="json"
								/>
							</CollapsibleDefaultContent>
						</Collapsible>
					) : null}
				</li>
			))}
		</Collection>
	);
}
