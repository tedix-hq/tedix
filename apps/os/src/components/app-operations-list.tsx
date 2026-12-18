import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { AppOperationRunPanel } from "@/components/app-operation-run-panel";
import { ListSkeleton } from "@/components/list-skeleton";
import { appOperationsQueryOptions } from "@/lib/query-options/workspace-apps";

const EFFECT_LABEL = {
	read: "Reads",
	write: "Writes",
	destructive: "Destroys",
} as const;

const EFFECT_VARIANT = {
	read: "info",
	write: "warning",
	destructive: "error",
} as const;

/** The input fields a declared JSON Schema names, with whether each is required. */
function inputFields(input: Record<string, unknown>) {
	const properties =
		input.properties && typeof input.properties === "object"
			? Object.entries(input.properties as Record<string, unknown>)
			: [];
	const required = new Set(
		Array.isArray(input.required) ? (input.required as string[]) : [],
	);
	return properties.map(([name, schema]) => {
		const type =
			schema && typeof schema === "object" && "type" in schema
				? String((schema as { type: unknown }).type)
				: "any";
		return { name, type, required: required.has(name) };
	});
}

/**
 * The actions a runtime app declares: name, description, whether it reads,
 * writes or destroys, the Output slot it touches and its input fields.
 */
export function AppOperationsList({
	workspaceId,
	gadgetId,
}: {
	workspaceId: string;
	gadgetId: string;
}) {
	const query = useQuery(appOperationsQueryOptions(workspaceId, gadgetId));
	if (query.isPending) return <ListSkeleton />;
	if (query.isError)
		return (
			<LoadError
				title="Could not load this app's operations."
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	const operations = query.data.operations;
	if (operations.length === 0)
		return (
			<Text as="p" role="body" tone="secondary">
				This app declares no operations.
			</Text>
		);
	return (
		<ul className="flex flex-col gap-3">
			{operations.map((operation) => {
				const fields = inputFields(operation.input);
				return (
					<li key={operation.name}>
						<Surface className="flex flex-col gap-2 p-4">
							<div className="flex flex-wrap items-center gap-2">
								<Text as="span" role="label">
									{operation.name}
								</Text>
								<Badge variant={EFFECT_VARIANT[operation.effect]}>
									{EFFECT_LABEL[operation.effect]}
								</Badge>
								{operation.outputSlot ? (
									<Badge variant="outline">
										Output: {operation.outputSlot}
									</Badge>
								) : null}
							</div>
							<Text as="p" role="body" tone="secondary">
								{operation.description}
							</Text>
							<Text as="p" role="body" tone="secondary">
								{fields.length === 0
									? "No input"
									: `Input: ${fields
											.map(
												(field) =>
													`${field.name} (${field.type}${field.required ? ", required" : ""})`,
											)
											.join(", ")}`}
							</Text>
							<AppOperationRunPanel
								key={query.data.revisionId}
								workspaceId={workspaceId}
								gadgetId={gadgetId}
								revisionId={query.data.revisionId}
								operation={operation}
							/>
						</Surface>
					</li>
				);
			})}
		</ul>
	);
}
