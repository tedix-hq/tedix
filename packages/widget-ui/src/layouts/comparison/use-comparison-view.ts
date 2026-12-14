import * as React from "react";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import type { ComparisonFilters, ComparisonSort } from "./items";
import type { ComparisonView, ComparisonWidgetState } from "./types";

interface UseComparisonViewOptions<T extends LayoutItem> {
	selectedIds: string[];
	sortBy: ComparisonSort;
	filters: ComparisonFilters;
	widgetState?: ComparisonWidgetState;
	onWidgetStateChange?: (state: ComparisonWidgetState) => void;
	displayMode?: "inline" | "fullscreen";
	onDisplayModeChange?: (mode: "inline" | "fullscreen") => void;
	onRequestDetail?: (item: T) => void;
	onSelectionChange?: (ids: string[]) => void;
	onSetPriceAlert?: (itemId: string, targetPrice: number) => void;
}

export function useComparisonView<T extends LayoutItem>({
	selectedIds,
	sortBy,
	filters,
	widgetState,
	onWidgetStateChange,
	displayMode,
	onDisplayModeChange,
	onRequestDetail,
	onSelectionChange,
	onSetPriceAlert,
}: UseComparisonViewOptions<T>) {
	// View state - initialize from widgetState if provided
	const [view, setView] = React.useState<ComparisonView>(
		widgetState?.view ?? "results",
	);
	const [internalFullscreen, setInternalFullscreen] = React.useState(false);
	const [selectedForCompare, setSelectedForCompare] = React.useState<string[]>(
		widgetState?.selectedIds ?? selectedIds,
	);
	const [priceAlertItem, setPriceAlertItem] = React.useState<T | null>(null);
	const [targetPrice, setTargetPrice] = React.useState<string>("");
	const [detailItem, setDetailItem] = React.useState<T | null>(null);

	// Notify parent of state changes for persistence (useWidgetState integration)
	// Skip initial mount to avoid infinite re-render loop in ChatGPT's iframe
	// where setWidgetState → host notification → re-render → effect fires again.
	const isInitialMount = React.useRef(true);
	const prevStateRef = React.useRef<string>("");
	React.useEffect(() => {
		if (isInitialMount.current) {
			isInitialMount.current = false;
			prevStateRef.current = JSON.stringify({
				selectedIds: selectedForCompare,
				sortBy,
				filters,
				view,
			});
			return;
		}
		if (!onWidgetStateChange) return;
		const nextState = {
			selectedIds: selectedForCompare,
			sortBy,
			filters,
			view,
		};
		const serialized = JSON.stringify(nextState);
		if (serialized === prevStateRef.current) return;
		prevStateRef.current = serialized;
		onWidgetStateChange(nextState);
	}, [selectedForCompare, sortBy, filters, view, onWidgetStateChange]);

	// Check if we have AI host/MCP Apps display mode control
	// Widget layer passes this from host display-mode hook
	const hasHostDisplayMode = displayMode !== undefined;

	// Compute fullscreen state from:
	// 1. displayMode prop from widget layer (AI host environment via MCP Apps)
	// 2. Internal state (fallback for non-AI host environments)
	const isInFullscreen =
		displayMode === "fullscreen" || (!hasHostDisplayMode && internalFullscreen);

	// Handle fullscreen toggle
	const handleFullscreenToggle = React.useCallback(() => {
		if (onDisplayModeChange) {
			// Request display mode change via callback (connected to MCP Apps in widget layer)
			const newMode = isInFullscreen ? "inline" : "fullscreen";
			onDisplayModeChange(newMode);
		} else {
			// Fallback for non-AI host environments
			setInternalFullscreen((prev) => !prev);
		}
	}, [isInFullscreen, onDisplayModeChange]);

	// Sync external selection state
	React.useEffect(() => {
		setSelectedForCompare(selectedIds);
	}, [selectedIds]);

	const handleItemDetail = React.useCallback(
		(item: T) => {
			if (onRequestDetail) {
				onRequestDetail(item);
				return;
			}
			setDetailItem(item);
		},
		[onRequestDetail],
	);

	const handleSelectForCompare = (id: string) => {
		const newSelection = selectedForCompare.includes(id)
			? selectedForCompare.filter((sid) => sid !== id)
			: [...selectedForCompare, id].slice(0, 4); // Max 4 items

		setSelectedForCompare(newSelection);
		if (onSelectionChange) {
			onSelectionChange(newSelection);
		}
	};

	const handleClearSelection = () => {
		setSelectedForCompare([]);
		if (onSelectionChange) {
			onSelectionChange([]);
		}
	};

	const handleSetAlert = () => {
		if (priceAlertItem && targetPrice && onSetPriceAlert) {
			onSetPriceAlert(priceAlertItem.id, Number.parseFloat(targetPrice));
			setPriceAlertItem(null);
			setTargetPrice("");
			setView("results");
		}
	};

	const handleCancelAlert = () => {
		setPriceAlertItem(null);
		setTargetPrice("");
		setView("results");
	};

	return {
		view,
		setView,
		selectedForCompare,
		priceAlertItem,
		targetPrice,
		setTargetPrice,
		detailItem,
		setDetailItem,
		isInFullscreen,
		handleFullscreenToggle,
		handleItemDetail,
		handleSelectForCompare,
		handleClearSelection,
		handleSetAlert,
		handleCancelAlert,
	};
}
