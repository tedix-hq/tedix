import type { DbClient } from "../../client";
import {
	activeSystemPolicy,
	systemPolicyQuery,
} from "../control-plane/system-policy";
import {
	primeOrganizationResidencyPolicy,
	residencyPolicyQuery,
} from "../data-residency";
import {
	catalogForRunnerPolicy,
	parsePublishedCatalog,
} from "../model-catalog";
import { providerExecutionAdmissionQuery } from "../provider-executions";
import { listRunnerPolicyRevisions } from "../runner-policy";
import {
	inferenceAdmissionFromRows,
	inferenceAdmissionStatements,
} from "./inference-admission";
import {
	primeProviderModelRates,
	providerModelRatesQuery,
} from "./provider-usage-prices";

export type InferenceReads = ReturnType<typeof startInferenceReads>;

/**
 * Read in one round trip what admitting a model call decides on. Queries of
 * one request share a connection, so these reads cost a round trip each when
 * sent separately, before every model call.
 *
 * Every value is read fresh for this call. Residency and rates reach their
 * readers through those modules' own per-client snapshots. If the combined
 * read fails, each value is read by itself.
 */
export function startInferenceReads(
	db: DbClient,
	input: {
		organizationId: string;
		tediId?: string | null;
		idempotencyKey: string;
		billingPlan: boolean;
	},
) {
	const { organizationId } = input;
	const queries = {
		runnerPolicy: () => listRunnerPolicyRevisions(db, organizationId, 1),
		catalog: () => systemPolicyQuery(db, "model-catalog"),
		residency: () => residencyPolicyQuery(db, organizationId),
		rates: () => providerModelRatesQuery(db),
		execution: () =>
			providerExecutionAdmissionQuery(db, organizationId, input.idempotencyKey),
	};
	const admission = () => inferenceAdmissionStatements(db, input);
	const all = (async () => {
		const [runnerPolicy, catalog, residency, rates, execution, ...rest] =
			await db.batch([
				queries.runnerPolicy() as never,
				queries.catalog(),
				queries.residency(),
				queries.rates(),
				queries.execution(),
				...admission(),
			]);
		return { runnerPolicy, catalog, residency, rates, execution, rest } as {
			[K in keyof typeof queries]: Awaited<ReturnType<(typeof queries)[K]>>;
		} & { rest: unknown[][] };
	})();
	/** A result nobody waits for must not surface as an unhandled rejection. */
	const started = <T>(result: Promise<T>) => {
		result.catch(() => undefined);
		return result;
	};
	const rows = <K extends keyof typeof queries>(key: K) =>
		all.then(
			(result) => result[key],
			() => queries[key]() as unknown as Promise<Awaited<ReturnType<(typeof queries)[K]>>>,
		);
	const runnerPolicy = started(
		rows("runnerPolicy").then(([current]) => current?.policy),
	);
	primeOrganizationResidencyPolicy(
		db,
		organizationId,
		started(rows("residency").then(([row]) => row ?? null)),
	);
	primeProviderModelRates(db, started(rows("rates")));
	return {
		runnerPolicy,
		catalog: started(
			Promise.all([rows("catalog"), runnerPolicy]).then(([heads, policy]) =>
				catalogForRunnerPolicy(
					parsePublishedCatalog(
						activeSystemPolicy(heads, "model-catalog")?.definition,
					),
					policy,
				),
			),
		),
		execution: started(rows("execution").then(([row]) => row ?? null)),
		admission: started(
			all
				.then(
					({ rest }) => rest,
					async () => (await db.batch(admission())) as unknown as unknown[][],
				)
				.then((results) => inferenceAdmissionFromRows(input, results)),
		),
	};
}
