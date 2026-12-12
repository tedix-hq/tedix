import {
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";

/**
 * Versioned platform snapshots of the models.dev catalog. A snapshot row is
 * written after all of its model rows, so a reader that takes the highest
 * version never sees a partly loaded snapshot.
 */
export const modelsDevSnapshots = sqliteTable("models_dev_snapshots", {
	version: integer("version").primaryKey(),
	fetchedAt: text("fetched_at").notNull(),
	/** SHA-256 of the normalized rows; an unchanged digest skips a new version. */
	sourceDigest: text("source_digest").notNull(),
	modelCount: integer("model_count").notNull(),
});

/** One model of one provider in one snapshot. Prices are micro-USD per million tokens. */
export const modelsDevModels = sqliteTable(
	"models_dev_models",
	{
		version: integer("version").notNull(),
		/** Tedix provider id: anthropic, openai, aws-bedrock, openrouter, google. */
		provider: text("provider").notNull(),
		modelId: text("model_id").notNull(),
		name: text("name").notNull(),
		contextTokens: integer("context_tokens"),
		outputTokens: integer("output_tokens"),
		imageInput: integer("image_input", { mode: "boolean" })
			.notNull()
			.default(false),
		reasoning: integer("reasoning", { mode: "boolean" })
			.notNull()
			.default(false),
		/** Null in snapshots stored before models.dev tool_call was kept. */
		toolCall: integer("tool_call", { mode: "boolean" }),
		/** models.dev attachment: accepts files as input. Null in older snapshots. */
		fileInput: integer("file_input", { mode: "boolean" }),
		/** JSON array of effort names, e.g. ["low","medium","high"]. */
		reasoningEfforts: text("reasoning_efforts"),
		inputMicrousdPerMillion: integer("input_microusd_per_million"),
		outputMicrousdPerMillion: integer("output_microusd_per_million"),
		cacheReadMicrousdPerMillion: integer("cache_read_microusd_per_million"),
		cacheWriteMicrousdPerMillion: integer("cache_write_microusd_per_million"),
	},
	(table) => [
		primaryKey({
			name: "pk_models_dev_models",
			columns: [table.version, table.provider, table.modelId],
		}),
		index("idx_models_dev_models_provider").on(table.version, table.provider),
	],
);
export type ModelsDevModelRow = typeof modelsDevModels.$inferSelect;
export type NewModelsDevModelRow = typeof modelsDevModels.$inferInsert;
