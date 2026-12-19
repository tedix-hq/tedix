import type { Components } from "@json-render/react";
import type { tedixCatalog } from "./catalog";
import {
	ActionButtonComponent,
	type ActionButtonTone,
} from "./components/ActionButton";
import {
	DeadlineChipComponent,
	DecisionCardComponent,
	DecisionDetailsComponent,
	DraftPreviewComponent,
	OptionListComponent,
	ProvenanceBadgeComponent,
	SwipeStackComponent,
} from "./components/DecisionPrimitives";
import { emitWidgetEvent } from "./emit-widget-event";

export const decisionRenderers = {
	DecisionCard: ({ props, children }) => (
		<DecisionCardComponent {...props}>{children}</DecisionCardComponent>
	),
	DecisionDetails: ({ props, children }) => (
		<DecisionDetailsComponent {...props}>{children}</DecisionDetailsComponent>
	),
	SwipeStack: ({ props, children }) => (
		<SwipeStackComponent {...props}>{children}</SwipeStackComponent>
	),
	ProvenanceBadge: ({ props }) => <ProvenanceBadgeComponent {...props} />,
	DeadlineChip: ({ props }) => <DeadlineChipComponent {...props} />,
	DraftPreview: ({ props }) => <DraftPreviewComponent {...props} />,
	OptionList: ({ props }) => <OptionListComponent {...props} />,
	ActionButton: ({ props, on }) => (
		<ActionButtonComponent
			label={props.label as string | null | undefined}
			tone={props.tone as ActionButtonTone | null | undefined}
			disabled={props.disabled as boolean | null | undefined}
			fullWidth={props.fullWidth as boolean | null | undefined}
			onPress={() => emitWidgetEvent(on("press").emit)}
		/>
	),
} satisfies Partial<Components<typeof tedixCatalog>>;
