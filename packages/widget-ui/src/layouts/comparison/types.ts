import type * as React from "react";
import type {
	LayoutItemOfferSchemaType as LayoutItemOffer,
	LayoutItemSchemaType as LayoutItem,
} from "@tedix/api-contract/schemas/layout";
import type { ComparisonFilters, ComparisonSort } from "./items";
import type { ComparisonVertical } from "./vertical";

/**
 * Product group for batch/multi-product search results.
 * Each group contains results for a single product query in the batch.
 */
export interface ListingGroup<T extends LayoutItem = LayoutItem> {
	/** The product query (e.g., "iPhone 16 Pro") */
	query: string;
	/** Results for this product */
	items: T[];
	/** Total results found for this product */
	totalResults: number;
	/** Error message if search failed for this product */
	error?: string;
}

/**
 * Persistable widget state for ComparisonLayout.
 * Use with the widget owner's view-state hook to persist state across conversations.
 *
 * @example
 * ```tsx
 * const [widgetState, setWidgetState] = useWidgetState<ComparisonWidgetState>();
 *
 * <ComparisonLayout
 *   widgetState={widgetState}
 *   onWidgetStateChange={setWidgetState}
 *   ...
 * />
 * ```
 */
export interface ComparisonWidgetState {
	/** IDs of items selected for comparison */
	selectedIds?: string[];
	/** Current sort option */
	sortBy?: ComparisonSort;
	/** Active filters */
	filters?: ComparisonFilters;
	/** Current view */
	view?: "results" | "compare" | "alert";
}

/**
 * Configurable UI strings for ComparisonLayout
 * Enables per-brand localization without code changes
 */
export interface ComparisonStrings {
	/** Filter label: "Free Shipping" / "Versandkostenfrei" */
	freeShipping?: string;
	/** Filter label: "In Stock" / "Auf Lager" */
	inStock?: string;
	/** Filter label: "Top Rated" / "Top bewertet" */
	topRated?: string;
	/** Clear filters: "Clear all" / "Alle löschen" */
	clearAll?: string;
	/** Compare button: "Compare Now" / "Jetzt vergleichen" */
	compareNow?: string;
	/** Clear selection: "Clear" / "Löschen" */
	clear?: string;
	/** Back button: "Back to Results" / "Zurück zu Ergebnissen" */
	backToResults?: string;
	/** Best price badge: "Best Price" / "Bester Preis" */
	bestPrice?: string;
	/** Selection text: "{count} items selected" / "{count} Artikel ausgewählt" */
	selectedForComparison?: string;
	/** Comparing header: "Comparing {count} Items" / "{count} Artikel vergleichen" */
	comparingItems?: string;
	/** AI comparison CTA: "Ask AI host to Compare" / "AI host vergleichen lassen" */
	askAIToCompare?: string;
	/** Empty comparison: "No items selected for comparison" */
	noItemsSelected?: string;
}

export interface ComparisonLayoutProps<T extends LayoutItem> {
	// Data
	/** Array of search results with merchant/source info (used in single-query mode) */
	results: T[];

	/** Search query that produced these results */
	query?: string;

	// Batch Mode (multi-product search)
	/**
	 * Whether this is a batch/multi-product search.
	 * When true, listingGroups should be provided instead of results.
	 */
	batchMode?: boolean;

	/**
	 * Grouped results by product query (only present in batch mode).
	 * Each group contains results for a single product query.
	 */
	listingGroups?: ListingGroup<T>[];

	/** User-provided context for the batch search (displayed as subtitle) */
	batchContext?: string;

	/** Currency code (default: EUR) */
	currency?: string;

	/** Locale for number/currency formatting (e.g., "de-DE", "en-US"). Defaults to "en-US". */
	locale?: string;

	/** Vertical type - controls which filters are shown */
	vertical?: ComparisonVertical;

	/** Hide filter bar entirely */
	hideFilters?: boolean;

	/**
	 * Configurable UI strings for localization
	 * Pass from brand's widgetConfig.strings via useWidgetStrings() hook
	 */
	strings?: ComparisonStrings;

	// Sorting
	/** Current sort option - "relevance" preserves backend semantic ranking */
	sortBy?: ComparisonSort;

	/** Callback when sort changes */
	onSortChange?: (sort: ComparisonSort) => void;

	// Filtering
	/** Active filters */
	filters?: ComparisonFilters;

	/** Callback when filters change */
	onFilterChange?: (filters: ComparisonFilters) => void;

	// Actions
	/** Callback when user sets a price alert */
	onSetPriceAlert?: (itemId: string, targetPrice: number) => void;

	/** Callback when user clicks external redirect (includes offer when clicking specific merchant) */
	onExternalRedirect?: (item: T, offer?: LayoutItemOffer) => void;

	/** Callback when user requests item details (host modal) */
	onRequestDetail?: (item: T) => void;

	// Selection (for comparison table)
	/** IDs of selected items for comparison */
	selectedIds?: string[];

	/** Callback when selection changes */
	onSelectionChange?: (ids: string[]) => void;

	// Render slots
	/** Custom result card renderer */
	renderResultCard?: (result: T) => React.ReactNode;

	/** Custom comparison table renderer */
	renderCompareTable?: (items: T[]) => React.ReactNode;

	/** Custom price alert renderer */
	renderPriceAlert?: (item: T) => React.ReactNode;

	// Layout options
	/** Enable fullscreen toggle */
	allowFullscreen?: boolean;

	/** Custom className for container */
	className?: string;

	/** Additional metadata */
	metadata?: Record<string, unknown>;

	// State
	/** Loading state - renders skeleton when true */
	isLoading?: boolean;

	/** Error state - renders error view with retry option */
	error?: React.ReactNode;

	/** Empty state - renders empty view when true and no data */
	isEmpty?: boolean;

	/** Callback when retry button is clicked */
	onRetry?: () => void;

	/** Custom error title */
	errorTitle?: string;

	/** Custom error message */
	errorMessage?: string;

	/** Custom empty state title */
	emptyTitle?: string;

	/** Custom empty state message */
	emptyMessage?: string;

	/**
	 * Per-item CTA text generator - overrides default CTA
	 * Use this for multi-source searches where each item has different source
	 */
	getItemCtaText?: (item: T) => string;

	/**
	 * Display mode from Apps SDK.
	 * - 'inline': Lightweight card in conversation
	 * - 'fullscreen': Immersive experience
	 *
	 * Per OpenAI guidelines: "Do not include your logo as part of the response.
	 * AI host will always append your logo and app name before the widget."
	 *
	 * Widget layer should pass this from host display-mode hook.
	 */
	displayMode?: "inline" | "fullscreen";

	/**
	 * Callback when display mode should change.
	 * Widget layer should pass setDisplayMode from host display-mode hook.
	 */
	onDisplayModeChange?: (mode: "inline" | "fullscreen") => void;

	/** Callback when user submits a new search query from within the widget */
	onRefineSearch?: (query: string) => void;

	/** Whether a search refinement is currently loading */
	isRefining?: boolean;

	/**
	 * Callback when user requests AI-powered comparison of selected items.
	 * Widget layer should use its MCP Apps message handler to
	 * send a comparison request to AI host with the selected items.
	 *
	 * @example
	 * ```tsx
	 * const sendFollowUp = useSendFollowUpMessage();
	 *
	 * <ComparisonLayout
	 *   onRequestAIComparison={(items) => {
	 *     const titles = items.map(i => i.title).join(", ");
	 *     sendFollowUp(`Compare these products: ${titles}`);
	 *   }}
	 * />
	 * ```
	 */
	onRequestAIComparison?: (items: T[]) => void;

	// Widget State Persistence
	/**
	 * Persisted widget state from parent.
	 * When provided, initializes internal state from this object.
	 * Use with the widget owner's view-state hook.
	 *
	 * @example
	 * ```tsx
	 * const [widgetState, setWidgetState] = useWidgetState<ComparisonWidgetState>();
	 *
	 * <ComparisonLayout
	 *   widgetState={widgetState}
	 *   onWidgetStateChange={setWidgetState}
	 * />
	 * ```
	 */
	widgetState?: ComparisonWidgetState;

	/**
	 * Callback to persist state changes.
	 * Called whenever internal state changes (selectedIds, sortBy, filters, view).
	 * Use with the widget owner's view-state hook.
	 */
	onWidgetStateChange?: (state: ComparisonWidgetState) => void;
}

export type ComparisonView = "results" | "compare" | "alert";
