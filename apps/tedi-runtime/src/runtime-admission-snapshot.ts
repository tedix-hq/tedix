import { canonical, fail, parse, record } from "./runtime-admission-codec";
import { tableNames } from "./runtime-admission-custody";
import {
	appendNativeKeyValueFacts,
	appendNativeTableFacts,
} from "./runtime-admission-snapshot-facts";
import type { AdmissionCtx } from "./runtime-admission-types";

export function nativeSnapshot(ctx: AdmissionCtx): string {
	const names = tableNames(ctx),
		facts: unknown[] = [];
	if (!names.has("cf_agents_state")) fail("missing stored owner");
	const stateRow = ctx.storage.sql
		.exec<{ state: string }>(
			"SELECT state FROM cf_agents_state WHERE id='cf_state_row_id'",
		)
		.toArray()[0];
	if (!stateRow) fail("missing stored owner");
	const state = parse(stateRow.state);
	if (ctx.facetCustody) {
		const custody = ctx.facetCustody,
			metadata = record(state.aigMetadata);
		if (
			custody.objectId !== ctx.owner.objectId ||
			metadata.tediId !== ctx.owner.tediId ||
			metadata.orgId !== ctx.owner.orgId ||
			ctx.storage.kv.get("cf_agents_is_facet") !== true ||
			ctx.storage.kv.get("cf_agents_facet_name") !== custody.facetName ||
			canonical(ctx.storage.kv.get("cf_agents_parent_path")) !==
				canonical(custody.parentPath) ||
			!custody.identityName
		)
			fail("unverified facet custody");
		facts.push(["facetCustody", custody]);
	} else if (
		state.tediId !== ctx.owner.tediId ||
		state.orgId !== ctx.owner.orgId
	)
		fail("stored tenant owner mismatch");
	facts.push(["owner", ctx.owner]);
	appendNativeTableFacts(ctx, names, facts);
	appendNativeKeyValueFacts(ctx, facts);
	return canonical(facts);
}
