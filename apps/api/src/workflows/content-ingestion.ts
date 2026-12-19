/**
 * Discover URLs, scrape pages or extract PDFs, index the documents in AI
 * Search, and record the ingestion result.
 */

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";

import { coreDb } from "@tedix/db/core-store/scope";
import { getAppById } from "@tedix/db/queries/app-records";
import {
	getContentSource,
	updateContentSourceIngestStatus,
} from "@tedix/db/queries/content-sources";
import { indexContentDocument } from "../integrations/ai-search/content-index";
import {
	IngestionBrowserError,
	type IngestionBrowserTelemetry,
	isKitesurfIngestionEligible,
	scrapeIngestionPage,
} from "./content-ingestion-browser";
import { discoverContentUrls } from "./content-ingestion-discovery";
import { extractPdf } from "./content-ingestion-pdf-fetch";
import { withCoreStoreSteps } from "./core-store-step";

export interface ContentIngestionParams {
	/** Content source ID (from content_sources table) */
	sourceId: string;
	/** App ID for namespace isolation */
	appId: string;
}

interface ScrapedPage {
	url: string;
	title: string;
	content: string;
}

export class ContentIngestionWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	ContentIngestionParams
> {
	async run(event: WorkflowEvent<ContentIngestionParams>, step: WorkflowStep) {
		step = withCoreStoreSteps(this.env, step);
		const { sourceId, appId } = event.payload;

		console.log(`[ContentIngestion] Starting ingestion for source ${sourceId}`);

		// Step 1: Load source and app from D1
		const context = await step.do(
			"load-source",
			{ retries: { limit: 2, delay: "2 seconds" }, timeout: "15 seconds" },
			async () => {
				const db = coreDb(this.env);
				const source = await getContentSource(db, sourceId);
				if (!source)
					throw new NonRetryableError(`Source not found: ${sourceId}`);
				if (source.appId !== appId) {
					throw new NonRetryableError(
						`Source ${sourceId} does not belong to app ${appId}`,
					);
				}

				const app = await getAppById(db, appId);
				if (!app) throw new NonRetryableError(`App not found: ${appId}`);

				// Mark as in-progress (we use 'pending' since that's the closest status)
				await updateContentSourceIngestStatus(db, sourceId, {
					lastIngestStatus: "pending",
					lastError: null,
				});

				return {
					source: {
						id: source.id,
						sourceType: source.sourceType,
						sourceUrl: source.sourceUrl,
						title: source.title,
						config: source.config,
					},
					appSlug: app.slug,
					appVisibility: app.visibility ?? "private",
				};
			},
		);

		const { source, appSlug, appVisibility } = context as {
			source: {
				id: string;
				sourceType: string;
				sourceUrl: string;
				title: string | null;
				config: Record<string, unknown> | null;
			};
			appSlug: string;
			appVisibility: "public" | "private" | "disabled";
		};

		let urls: string[];
		try {
			urls = await this.discoverAndValidate(step, source);
		} catch (error) {
			// Without this the source stays "pending" from load-source forever.
			const msg = error instanceof Error ? error.message : String(error);
			await step.do(
				"update-status-failed",
				{ retries: { limit: 2, delay: "2 seconds" }, timeout: "10 seconds" },
				async () => {
					const db = coreDb(this.env);
					await updateContentSourceIngestStatus(db, sourceId, {
						lastIngestStatus: "failed",
						lastError: msg.slice(0, 4_000),
					});
				},
			);
			throw error;
		}
		console.log(
			`[ContentIngestion] Found ${urls.length} URLs to scrape for source ${sourceId}`,
		);

		if (urls.length === 0) {
			await step.do("mark-empty", { timeout: "10 seconds" }, async () => {
				const db = coreDb(this.env);
				await updateContentSourceIngestStatus(db, sourceId, {
					lastIngestStatus: "success",
					documentCount: 0,
					lastError: null,
				});
			});
			return { success: true, sourceId, documents: 0 };
		}

		// Step 3b: scrape + write each URL as its own durable step.
		// Each URL gets independent retry/timeout — one slow or transiently
		// failing page can't block the rest of the crawl. step.do natural
		// latency (~100-500ms per step) provides inherent pacing without
		// needing setTimeout.
		const isPdfSource = source.sourceType === "pdf";
		const category =
			source.sourceType === "rss"
				? "news"
				: source.sourceType === "pdf"
					? "pdf"
					: "docs";
		let docsWritten = 0;
		const failures: string[] = [];
		const browserSummary = {
			operations: 0,
			kitesurfRequested: 0,
			fallbacks: 0,
			browserMsUsed: 0,
			wallMs: 0,
		};
		for (let i = 0; i < urls.length; i++) {
			const url = urls[i]!;
			try {
				const result = await step.do(
					`scrape-${i}`,
					{
						retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
						timeout: "5 minutes",
					},
					async (): Promise<{
						browserTelemetry?: IngestionBrowserTelemetry;
					}> => {
						console.log(
							`[ContentIngestion] ${isPdfSource ? "Extracting PDF" : "Scraping"}: ${url}`,
						);
						let page: ScrapedPage | null;
						let browserTelemetry: IngestionBrowserTelemetry | undefined;
						if (isPdfSource) {
							const ownerDb = coreDb(this.env);
							const owner = await getAppById(ownerDb, appId);
							if (!owner?.organizationId)
								throw new Error(
									"PDF processing requires organization attribution",
								);
							page = await extractPdf(this.env, owner.organizationId, url);
						} else {
							const browserEnv = this.env as CloudflareEnv & {
								CLOUDFLARE_API_TOKEN?: string;
							};
							let browserResult;
							try {
								browserResult = await scrapeIngestionPage(
									this.env.BROWSER,
									url,
									{
										requestKitesurf: isKitesurfIngestionEligible({
											appVisibility,
											sourceType: source.sourceType,
											config: source.config,
											url,
										}),
										rest: {
											accountId: browserEnv.CF_ACCOUNT_ID,
											apiToken: browserEnv.CLOUDFLARE_API_TOKEN ?? "",
										},
									},
								);
							} catch (error) {
								if (error instanceof IngestionBrowserError) {
									console.log(
										`[ContentIngestion] browser_operation ${JSON.stringify({
											operationId: `${sourceId}:${i}`,
											url,
											...error.telemetry,
										})}`,
									);
								}
								throw error;
							}
							page = browserResult.page;
							browserTelemetry = browserResult.telemetry;
							console.log(
								`[ContentIngestion] browser_operation ${JSON.stringify({
									operationId: `${sourceId}:${i}`,
									url,
									...browserTelemetry,
								})}`,
							);
						}
						if (!page) {
							throw new Error("Scraper returned empty page");
						}

						const db = coreDb(this.env);
						await indexContentDocument(db, this.env, {
							appId,
							appSlug,
							sourceId,
							canonicalUrl: page.url,
							title: page.title,
							contentType: category,
							visibility: appVisibility,
							markdown: page.content,
						});
						return {
							...(browserTelemetry ? { browserTelemetry } : {}),
						};
					},
				);
				if (result.browserTelemetry) {
					const telemetry = result.browserTelemetry;
					browserSummary.operations++;
					if (telemetry.requestedEngine === "kitesurf") {
						browserSummary.kitesurfRequested++;
					}
					if (telemetry.retryCount > 0) browserSummary.fallbacks++;
					browserSummary.browserMsUsed += telemetry.browserMsUsed;
					browserSummary.wallMs += telemetry.totalWallMs;
				}
				docsWritten++;
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				failures.push(`${url}: ${msg}`);
				console.log(`[ContentIngestion] Failed after retries: ${url} — ${msg}`);
			}
		}
		console.log(
			`[ContentIngestion] Indexed ${docsWritten}/${urls.length} URLs (${failures.length} failed after retries) for source ${sourceId}`,
		);
		const ingestionSucceeded = failures.length === 0;
		const lastError = ingestionSucceeded
			? null
			: failures.join("\n").slice(0, 4_000);

		// Step 4: Update source status in D1
		await step.do(
			"update-status",
			{ retries: { limit: 2, delay: "2 seconds" }, timeout: "10 seconds" },
			async () => {
				const db = coreDb(this.env);
				await updateContentSourceIngestStatus(db, sourceId, {
					lastIngestStatus: ingestionSucceeded ? "success" : "failed",
					documentCount: docsWritten,
					lastError,
				});
			},
		);

		console.log(
			`[ContentIngestion] ${ingestionSucceeded ? "Complete" : "Incomplete"}: ${docsWritten}/${urls.length} documents recorded in D1, R2, and AI Search for source ${sourceId}`,
		);

		return {
			success: ingestionSucceeded,
			sourceId,
			documents: docsWritten,
			failures,
			browser: browserSummary,
		};
	}

	/** Steps 2-3a: discover URLs, then fail fast if runtime bindings are missing. */
	private async discoverAndValidate(
		step: WorkflowStep,
		source: Parameters<typeof discoverContentUrls>[1],
	): Promise<string[]> {
		// Step 2: Discover URLs to scrape
		const urls = (await step.do(
			"discover-urls",
			{
				retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
				timeout: "2 minutes",
			},
			() => discoverContentUrls(this.env.BROWSER, source),
		)) as string[];
		if (urls.length === 0) return urls;

		// Step 3a: validate runtime env once (so missing config fails fast
		// rather than 50 retried per-URL steps each surfacing the same error).
		await step.do(
			"validate-env",
			// `limit` is total attempts. NonRetryableError below provides the
			// deterministic fail-fast behavior; one attempt keeps the config valid.
			{ retries: { limit: 1, delay: "1 second" }, timeout: "5 seconds" },
			async () => {
				if (!this.env.BROWSER) {
					throw new NonRetryableError("BROWSER binding not configured");
				}
				if (!this.env.CONTENT_CMS_BUCKET) {
					throw new NonRetryableError(
						"CONTENT_CMS_BUCKET R2 binding not configured",
					);
				}
				if (!this.env.CONTENT_AI_SEARCH) {
					throw new NonRetryableError(
						"CONTENT_AI_SEARCH namespace binding not configured",
					);
				}
			},
		);

		return urls;
	}
}
