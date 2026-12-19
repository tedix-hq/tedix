/**
 * Read-only AWS usage reads for Bedrock calls that do not pass through the
 * AI Gateway: CloudWatch `AWS/Bedrock` token sums per model, and Cost
 * Explorer's daily billed cost per service, and AWS Billing's credit balances.
 *
 * https://docs.aws.amazon.com/bedrock/latest/userguide/monitoring-runtime-metrics.html
 * https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/API_GetMetricData.html
 * https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetCostAndUsage.html
 * https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_billing_GetCredits.html
 */
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { AwsClient } from "aws4fetch";

export interface BedrockBucketUsage {
	/** Fresh input tokens, excluding cache reads and writes (CloudWatch semantics). */
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	invocations: number;
}

/** Usage by model, then by bucket start (ISO-8601). */
type BedrockUsageByModel = Map<string, Map<string, BedrockBucketUsage>>;

interface AwsDailyServiceCost {
	/** UTC day, `YYYY-MM-DD`. */
	day: string;
	/** Billed usage cost per AWS service name, in USD micros, before credits. */
	services: Record<string, number>;
	estimated: boolean;
}

export interface BedrockUsageReader {
	/** Model IDs with `AWS/Bedrock` token metrics in the region (last two weeks). */
	listModelIds(region: string): Promise<string[]>;
	readUsage(input: {
		region: string;
		modelIds: string[];
		start: Date;
		end: Date;
		periodSeconds: number;
	}): Promise<BedrockUsageByModel>;
	/** Days in [startDay, endDay); usage only, so credits do not hide spend. */
	readDailyServiceCost(input: {
		startDay: string;
		endDay: string;
	}): Promise<AwsDailyServiceCost[]>;
	/** Credits the account held during the last year, from AWS Billing. */
	readCredits(input: { accountId: string; now: Date }): Promise<AwsCredit[]>;
}

export interface AwsCredit {
	creditId: string;
	/** `ENABLED` or `DISABLED`; absent when AWS does not report it. */
	status: string | null;
	currency: string;
	/** Estimated unused balance including open bills, else the last billed balance. */
	remaining: number;
	/** Expiry in epoch milliseconds, or null when the credit does not expire. */
	endsAt: number | null;
	/** Services the credit pays for; empty means every service. */
	products: string[];
}

const METRICS = {
	InputTokenCount: "inputTokens",
	OutputTokenCount: "outputTokens",
	CacheReadInputTokenCount: "cacheReadTokens",
	CacheWriteInputTokenCount: "cacheWriteTokens",
	Invocations: "invocations",
} as const satisfies Record<string, keyof BedrockBucketUsage>;
const METRIC_NAMES = Object.keys(METRICS) as (keyof typeof METRICS)[];
/** GetMetricData accepts at most 500 queries per request. */
const MODELS_PER_REQUEST = Math.floor(500 / METRIC_NAMES.length);
const MAX_PAGES = 20;
/** Covers aws4fetch's retries and the body read of one AWS call. */
const AWS_TIMEOUT_MS = 30_000;
/** A full GetMetricData page (100,800 data points) is a few MB of JSON. */
const AWS_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** A partial read would undercount, so a page left after the limit fails it. */
function assertNoPageLeft(target: string, token: string | undefined): void {
	if (token)
		throw new Error(
			`AWS ${target} still had more pages after ${MAX_PAGES}; refusing a partial result`,
		);
}

export function emptyBucketUsage(): BedrockBucketUsage {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		invocations: 0,
	};
}

function toIso(timestamp: unknown): string | null {
	const ms =
		typeof timestamp === "number"
			? timestamp * 1000
			: typeof timestamp === "string"
				? Date.parse(timestamp)
				: Number.NaN;
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function nonNegativeCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.round(value)
		: 0;
}

async function awsJson(
	client: AwsClient,
	url: string,
	target: string,
	contentType: string,
	body: unknown,
): Promise<Record<string, unknown>> {
	const signal = AbortSignal.timeout(AWS_TIMEOUT_MS);
	const response = await client.fetch(url, {
		method: "POST",
		headers: { "content-type": contentType, "x-amz-target": target },
		body: JSON.stringify(body),
		signal,
	});
	const bytes = await readBytesCapped(response, AWS_MAX_RESPONSE_BYTES, signal);
	if (!bytes) throw new Error(`AWS ${target} failed: response too large`);
	const text = new TextDecoder().decode(bytes);
	if (!response.ok) {
		let code = "";
		try {
			const parsed = JSON.parse(text) as { __type?: unknown; code?: unknown };
			code = String(parsed.__type ?? parsed.code ?? "");
		} catch {
			// A non-JSON error body has no code to report.
		}
		throw new Error(
			`AWS ${target} failed: HTTP ${response.status}${code ? ` ${code.split("#").at(-1)}` : ""}`,
		);
	}
	return JSON.parse(text) as Record<string, unknown>;
}

export function createAwsBedrockUsageReader(credentials: {
	accessKeyId: string;
	secretAccessKey: string;
}): BedrockUsageReader {
	const monitoring = (region: string) => ({
		client: new AwsClient({
			...credentials,
			service: "monitoring",
			region,
			retries: 2,
		}),
		url: `https://monitoring.${region}.amazonaws.com/`,
	});
	const cloudWatch = (
		region: string,
		operation: "ListMetrics" | "GetMetricData",
		body: unknown,
	) => {
		const { client, url } = monitoring(region);
		return awsJson(
			client,
			url,
			`GraniteServiceVersion20100801.${operation}`,
			"application/x-amz-json-1.0",
			body,
		);
	};
	// Cost Explorer has one global endpoint in us-east-1.
	const costExplorer = new AwsClient({
		...credentials,
		service: "ce",
		region: "us-east-1",
		retries: 2,
	});
	// AWS Billing is global too, signed for us-east-1.
	const billing = new AwsClient({
		...credentials,
		service: "billing",
		region: "us-east-1",
		retries: 2,
	});

	return {
		async listModelIds(region) {
			const models = new Set<string>();
			let nextToken: string | undefined;
			for (let page = 0; page < MAX_PAGES; page++) {
				const body = await cloudWatch(region, "ListMetrics", {
					Namespace: "AWS/Bedrock",
					MetricName: "InputTokenCount",
					Dimensions: [{ Name: "ModelId" }],
					...(nextToken ? { NextToken: nextToken } : {}),
				});
				for (const metric of (body.Metrics as unknown[] | undefined) ?? []) {
					const dimensions = (metric as { Dimensions?: unknown[] }).Dimensions;
					// The ModelId + ContextWindow series is a subset of ModelId alone.
					if (!Array.isArray(dimensions) || dimensions.length !== 1) continue;
					const dimension = dimensions[0] as {
						Name?: unknown;
						Value?: unknown;
					};
					if (
						dimension.Name === "ModelId" &&
						typeof dimension.Value === "string" &&
						dimension.Value.trim()
					)
						models.add(dimension.Value);
				}
				nextToken =
					typeof body.NextToken === "string" ? body.NextToken : undefined;
				if (!nextToken) break;
			}
			assertNoPageLeft("ListMetrics", nextToken);
			return [...models].sort();
		},

		async readUsage({ region, modelIds, start, end, periodSeconds }) {
			const usage: BedrockUsageByModel = new Map();
			for (let i = 0; i < modelIds.length; i += MODELS_PER_REQUEST) {
				const chunk = modelIds.slice(i, i + MODELS_PER_REQUEST);
				const queries = chunk.flatMap((modelId, modelIndex) =>
					METRIC_NAMES.map((metricName, metricIndex) => ({
						Id: `m${modelIndex}_${metricIndex}`,
						MetricStat: {
							Metric: {
								Namespace: "AWS/Bedrock",
								MetricName: metricName,
								Dimensions: [{ Name: "ModelId", Value: modelId }],
							},
							Period: periodSeconds,
							Stat: "Sum",
						},
						ReturnData: true,
					})),
				);
				let nextToken: string | undefined;
				for (let page = 0; page < MAX_PAGES; page++) {
					const body = await cloudWatch(region, "GetMetricData", {
						StartTime: Math.floor(start.getTime() / 1000),
						EndTime: Math.floor(end.getTime() / 1000),
						ScanBy: "TimestampAscending",
						MetricDataQueries: queries,
						...(nextToken ? { NextToken: nextToken } : {}),
					});
					for (const result of (body.MetricDataResults as unknown[]) ?? []) {
						const { Id, Timestamps, Values } = result as {
							Id?: unknown;
							Timestamps?: unknown[];
							Values?: unknown[];
						};
						const match = /^m(\d+)_(\d+)$/.exec(String(Id));
						const modelId = match ? chunk[Number(match[1])] : undefined;
						const metricName = match
							? METRIC_NAMES[Number(match[2])]
							: undefined;
						if (!modelId || !metricName || !Array.isArray(Timestamps)) continue;
						const field = METRICS[metricName];
						const buckets = usage.get(modelId) ?? new Map();
						usage.set(modelId, buckets);
						Timestamps.forEach((timestamp, index) => {
							const bucket = toIso(timestamp);
							if (!bucket) return;
							const row: BedrockBucketUsage =
								buckets.get(bucket) ?? emptyBucketUsage();
							row[field] += nonNegativeCount(Values?.[index]);
							buckets.set(bucket, row);
						});
					}
					nextToken =
						typeof body.NextToken === "string" ? body.NextToken : undefined;
					if (!nextToken) break;
				}
				assertNoPageLeft("GetMetricData", nextToken);
			}
			return usage;
		},

		async readDailyServiceCost({ startDay, endDay }) {
			const days: AwsDailyServiceCost[] = [];
			let nextPageToken: string | undefined;
			for (let page = 0; page < MAX_PAGES; page++) {
				const body = await awsJson(
					costExplorer,
					"https://ce.us-east-1.amazonaws.com/",
					"AWSInsightsIndexService.GetCostAndUsage",
					"application/x-amz-json-1.1",
					{
						TimePeriod: { Start: startDay, End: endDay },
						Granularity: "DAILY",
						Metrics: ["UnblendedCost"],
						Filter: { Dimensions: { Key: "RECORD_TYPE", Values: ["Usage"] } },
						GroupBy: [{ Type: "DIMENSION", Key: "SERVICE" }],
						...(nextPageToken ? { NextPageToken: nextPageToken } : {}),
					},
				);
				for (const result of (body.ResultsByTime as unknown[]) ?? []) {
					const { TimePeriod, Groups, Estimated } = result as {
						TimePeriod?: { Start?: unknown };
						Groups?: unknown[];
						Estimated?: unknown;
					};
					const day = String(TimePeriod?.Start ?? "");
					if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
					let entry = days.find((existing) => existing.day === day);
					if (!entry) {
						entry = { day, services: {}, estimated: false };
						days.push(entry);
					}
					entry.estimated ||= Estimated === true;
					for (const group of Groups ?? []) {
						const { Keys, Metrics } = group as {
							Keys?: unknown[];
							Metrics?: {
								UnblendedCost?: { Amount?: unknown; Unit?: unknown };
							};
						};
						const service = String(Keys?.[0] ?? "");
						const cost = Metrics?.UnblendedCost;
						const amount = Number(cost?.Amount);
						if (!service || cost?.Unit !== "USD" || !Number.isFinite(amount))
							continue;
						entry.services[service] =
							(entry.services[service] ?? 0) + Math.round(amount * 1_000_000);
					}
				}
				nextPageToken =
					typeof body.NextPageToken === "string"
						? body.NextPageToken
						: undefined;
				if (!nextPageToken) break;
			}
			assertNoPageLeft("GetCostAndUsage", nextPageToken);
			return days;
		},

		async readCredits({ accountId, now }) {
			// GetCredits accepts a start at most one year back.
			const body = await awsJson(
				billing,
				"https://billing.us-east-1.api.aws/",
				"AWSBilling.GetCredits",
				"application/x-amz-json-1.0",
				{
					accountId,
					startDate: Math.floor(now.getTime() / 1000) - 364 * 86_400,
				},
			);
			const amount = (value: unknown) => {
				const raw = (value as { currencyAmount?: unknown } | undefined)
					?.currencyAmount;
				const parsed = typeof raw === "string" ? Number(raw) : Number.NaN;
				// AWS writes credits as negative amounts; the balance is the magnitude.
				return Number.isFinite(parsed) ? Math.abs(parsed) : null;
			};
			return ((body.credits as unknown[] | undefined) ?? []).map((entry) => {
				const credit = entry as Record<string, unknown>;
				const estimated = amount(credit.estimatedAmount);
				const remaining = estimated ?? amount(credit.remainingAmount);
				const currency = String(
					(
						(credit.estimatedAmount ?? credit.remainingAmount) as
							| { currencyCode?: unknown }
							| undefined
					)?.currencyCode ?? "",
				);
				if (remaining === null)
					throw new Error(
						`AWS credit ${String(credit.creditId)} has no balance`,
					);
				return {
					creditId: String(credit.creditId ?? ""),
					status:
						typeof credit.creditStatus === "string"
							? credit.creditStatus
							: null,
					currency,
					remaining,
					endsAt:
						typeof credit.endDate === "number" ? credit.endDate * 1000 : null,
					products: Array.isArray(credit.applicableProductNames)
						? credit.applicableProductNames.map(String)
						: [],
				};
			});
		},
	};
}
