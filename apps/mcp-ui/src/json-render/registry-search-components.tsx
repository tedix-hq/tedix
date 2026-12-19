import type { Components } from "@json-render/react";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import type { tedixCatalog } from "./catalog";
import {
	AnswerBlockComponent,
	type AnswerBlockSource,
} from "./components/AnswerBlock";
import {
	ComparisonLayoutComponent,
	type ComparisonLayoutComponentProps,
} from "./components/ComparisonLayout";
import { EmptyStateComponent } from "./components/EmptyState";
import { ItemDetailDialogComponent } from "./components/ItemDetailDialog";
import { emitWidgetEvent } from "./emit-widget-event";

export const searchRenderers = {
	EmptyState: ({ props, on }) => (
		<EmptyStateComponent
			title={props.title}
			description={props.description}
			icon={props.icon}
			actionLabel={props.actionLabel}
			action={props.action}
			onAction={() => emitWidgetEvent(on("press").emit)}
		/>
	),
	AnswerBlock: ({ props }) => (
		<AnswerBlockComponent
			answer={props.answer as string}
			query={props.query as string | null | undefined}
			sources={props.sources as AnswerBlockSource[] | null | undefined}
		/>
	),
	ItemDetailDialog: ({ props, on }) => {
		const close = on("close");
		return (
			<ItemDetailDialogComponent
				item={props.item as LayoutItem | null}
				onClose={() => emitWidgetEvent(close.emit)}
			/>
		);
	},
	ComparisonLayout: ({ props, bindings, emit, on }) => {
		// Spec syntax to wire widget state persistence:
		//   { "$bindState": "widgetState" }
		// This binds the widgetState prop to the store path "widgetState" for
		// cross-session persistence via the host view-state bridge.
		const p = props as ComparisonLayoutComponentProps;
		return (
			<ComparisonLayoutComponent
				results={p.results}
				items={p.items}
				query={p.query}
				batchMode={p.batchMode}
				listingGroups={p.listingGroups}
				batchContext={p.batchContext}
				currency={p.currency}
				vertical={p.vertical}
				hideFilters={p.hideFilters}
				strings={p.strings}
				sortBy={p.sortBy}
				filters={p.filters}
				selectedIds={p.selectedIds}
				allowFullscreen={p.allowFullscreen}
				className={p.className}
				metadata={p.metadata}
				isLoading={p.isLoading}
				error={p.error}
				errorTitle={p.errorTitle}
				errorMessage={p.errorMessage}
				emptyTitle={p.emptyTitle}
				emptyMessage={p.emptyMessage}
				comparePrompt={p.comparePrompt}
				widgetState={p.widgetState}
				widgetStateBinding={bindings?.widgetState}
				emit={emit}
				on={on}
			/>
		);
	},
} satisfies Partial<Components<typeof tedixCatalog>>;
