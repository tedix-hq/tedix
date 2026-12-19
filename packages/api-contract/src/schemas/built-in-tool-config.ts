/**
 * Built-in tool type identifiers
 * - search: Product/listing search with adapters (SearchToolHandler)
 * - content: Content search with AI answers (ContentToolHandler)
 * - checkout: Checkout flows (CheckoutToolHandler)
 * - trading: Crypto/stock trading (TradingToolHandler)
 * - booking: Appointment/reservation booking (BookingToolHandler)
 * - memory: Tedi memory graph tools (MemoryToolHandler)
 * - adapter: Generic config-driven adapter execution (AdapterToolHandler)
 */
export type ToolTypeId =
	| "search"
	| "content"
	| "checkout"
	| "trading"
	| "booking"
	| "memory"
	| "adapter"
	| "rpc";

export const TOOL_TYPE_IDS = [
	"search",
	"content",
	"checkout",
	"trading",
	"booking",
	"memory",
	"adapter",
	"rpc",
] as const;

/**
 * Configuration for search-type tools
 * Passed to SearchToolHandler at runtime
 */
export interface SearchToolConfig {
	/** Enable batch mode for multi-product comparison */
	batchMode?: boolean;

	/** Maximum listings in batch mode (default: 8) */
	maxBatchSize?: number;

	/**
	 * Primary input key for batch queries (default: "listings")
	 * Example: "queries" to accept queries[] as batch input
	 */
	batchInputKey?: string;

	/**
	 * Additional input keys to accept for batch queries
	 * Example: ["queries", "items"]
	 */
	batchInputKeys?: string[];

	/** Enable natural language price/filter extraction */
	queryParsing?: boolean;

	/** Supported markets (e.g., ["DE", "AT", "SE"]) */
	markets?: string[];

	/** Default market when not specified */
	defaultMarket?: string;

	/** Default result limit */
	defaultLimit?: number;

	/** Default sort order */
	defaultSort?: "relevance" | "price" | "rating" | "popularity";

	/** Enable result deduplication across adapters */
	deduplication?: boolean;

	/** Similarity threshold for deduplication (0-1, default: 0.7) */
	deduplicationThreshold?: number;

	/** Vertical hint for query parsing (e.g., "automotive") */
	vertical?: string;

	/** Optional enrichment via external scrapers (e.g., Firecrawl) */
	enrichment?: {
		/** Provider identifier */
		provider?: "firecrawl";
		/** Enrichment mode */
		mode?: "none" | "top_n";
		/** Max items to enrich when mode=top_n */
		maxItems?: number;
		/** Scrape method */
		method?: "extract" | "agent";
		/** Scrape timeout in ms */
		timeoutMs?: number;
		/** Vertical hint for extraction prompts */
		vertical?: string;
		/** Price format hint */
		priceFormat?: "german" | "english";
	};
}

/**
 * Configuration for content-type tools
 * Passed to ContentToolHandler at runtime
 */
export interface ContentToolConfig {
	/** AI Search appId for tenant filtering */
	namespace?: string;

	/** Enable AI reranking (default: true) */
	reranking?: boolean;

	/** Semantic vs keyword weight (0-1, default: 0.75) */
	semanticWeight?: number;

	/** Enable AI query enrichment (default: true) */
	inputEnrichment?: boolean;

	/** Default result limit */
	defaultLimit?: number;

	/** Filter by content category */
	category?: "blog" | "docs" | "guide" | "faq" | "news" | "product";

	/** Enable AI-generated answers (requires Workers AI) */
	generateAnswers?: boolean;

	/** AI model for answer generation (default: "@cf/meta/llama-3.3-70b-instruct-fp8-fast") */
	aiModel?: string;

	/** AI temperature for answer generation (default: 0.7) */
	temperature?: number;

	/** Maximum tokens for AI responses (default: 500) */
	maxTokens?: number;

	/** Custom system prompt for AI answer generation */
	systemPrompt?: string;
}

/**
 * Configuration for checkout-type tools
 */
export interface CheckoutToolConfig {
	/** Supported checkout methods */
	methods?: ("native" | "redirect" | "deeplink" | "modal")[];

	/** Currency code (e.g., "EUR", "USD") */
	currency?: string;

	/** Minimum order value for checkout */
	minOrderValue?: number;

	/** Enable Apple Pay / Google Pay */
	nativePayments?: boolean;
}

/**
 * Configuration for trading-type tools (crypto, stocks)
 */
export interface TradingToolConfig {
	/** Supported assets/symbols */
	assets?: string[];

	/** Fiat currency for pricing */
	fiatCurrency?: string;

	/** Enable price history */
	priceHistory?: boolean;

	/** Real-time price updates */
	realtime?: boolean;

	/** Trading API provider */
	provider?: string;
}

/**
 * Configuration for booking-type tools
 */
export interface BookingToolConfig {
	/** Booking types supported */
	bookingTypes?: ("appointment" | "reservation" | "ticket" | "rental")[];

	/** Timezone for availability */
	timezone?: string;

	/** Advance booking limit in days */
	maxAdvanceDays?: number;

	/** Minimum notice in hours */
	minNoticeHours?: number;
}

/**
 * Configuration for memory-type tools (tedi memory graph)
 * Passed to MemoryToolHandler at runtime
 */
export interface MemoryToolConfig {
	/** Which memory operation this tool performs */
	operation?:
		| "search"
		| "learn"
		| "reflect"
		| "expertise"
		| "promote"
		| "gaps_detect"
		| "gaps_list"
		| "gaps_resolve"
		| "gaps_report"
		| "health"
		| "link"
		| "synthesize"
		| "opine"
		| "curiosity_queue"
		| "curiosity_next"
		| "curiosity_complete"
		| "curiosity_list"
		| "curiosity_suggest"
		| "optimize_scan"
		| "optimize_backlog"
		| "optimize_execute"
		| "optimize_review"
		| "synthesize_knowledge"
		| "opine_knowledge"
		| "list_knowledge"
		| "get_knowledge"
		| "record_skill"
		| "improve_skill"
		| "promote_skill"
		| "delete_skill"
		| "list_skills"
		| "list_skills_by_app"
		| "find_skills"
		| "get_skill"
		| "track_skill_usage"
		| "list_muscle_memories"
		| "register_muscle_memory"
		| "crystallize_muscle_memory"
		| "track_muscle_usage";

	/** Default topK for search queries (default: 10) */
	defaultTopK?: number;

	/** Minimum confidence threshold for search results (0-1, default: 0.3) */
	minConfidence?: number;

	/** Filter to a specific knowledge domain */
	domain?: string;

	/** Default confidence for new facts (0-1, default: 0.8) */
	defaultLearnConfidence?: number;

	/** Default reflection scope */
	defaultReflectScope?: "full" | "recent" | "domain";
}

/**
 * Configuration for generic adapter-type tools
 * Passed to AdapterToolHandler at runtime
 *
 * Enables tedis to create arbitrary API-backed tools via D1 config
 * without modifying source code.
 */
export interface AdapterToolConfig {
	/** Endpoint path (relative to API_URL) or absolute URL */
	endpoint: string;

	/** HTTP method (default: "POST") */
	method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

	/**
	 * Map tool input fields to request fields
	 * Key = input param name, Value = request body/query field name
	 * Example: { "query": "q", "maxResults": "limit" }
	 * If not set, input is passed through as-is.
	 */
	paramMap?: Record<string, string>;

	/**
	 * Constant params merged into every request
	 * Example: { "includeOffers": true }
	 */
	staticParams?: Record<string, unknown>;

	/**
	 * Map response fields to output fields
	 * Key = response field path (dot notation), Value = output field name
	 * Example: { "data.items": "results", "data.total": "totalResults" }
	 * If not set, response is passed through as-is.
	 */
	responseMap?: Record<string, string>;

	/** Request timeout in milliseconds (default: 30000) */
	timeout?: number;

	/** Extra headers to send with the request */
	headers?: Record<string, string>;

	/** Whether to use the service token for auth (default: true for relative endpoints) */
	useServiceAuth?: boolean;

	/** Text template for buildTextContent — interpolates {fieldName} from result */
	textTemplate?: string;
}

/**
 * Config for toolTypeId="prompt" rows.
 * Defines a reusable prompt template with {{argName}} placeholders.
 */
export interface PromptToolConfig {
	/** Prompt template with {{argName}} substitution placeholders */
	template: string;
}
