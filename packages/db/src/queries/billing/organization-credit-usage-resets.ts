import { sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	billingAccounts,
	billingCreditNotices,
	billingCreditUsageTotals,
	billingMemberCreditNotices,
	billingUsageResetGrants,
} from "../../schema-pg/tables/billing";
import { coreAuditWriteTable } from "../audit-delivery/tables";
import type {
	OrganizationCreditUsageReset,
	ResetOrganizationCreditUsageInput,
} from "./organization-credit-usage-reset-breakdown";

/**
 * Restore the plan's included credits; amounts already drawn from packs or
 * billed as pay-as-you-go stay used. Lock the account before reading totals,
 * so a wallet flush either contributes to the reset or sees its new cutoff.
 */
export async function resetOrganizationCreditUsage(
	db: DbClient,
	input: ResetOrganizationCreditUsageInput,
): Promise<OrganizationCreditUsageReset | null> {
	const { organizationId, periodStart, now } = input;
	const totals = billingCreditUsageTotals;
	const grants = billingUsageResetGrants;
	const audit = coreAuditWriteTable(db);
	const auditId = `billing-credit-usage-reset:${input.id}`;
	const [, rows] = await db.batch([
		db.run(sql`
			SELECT organization_id FROM ${billingAccounts}
			WHERE organization_id = ${organizationId}
			FOR NO KEY UPDATE
		`),
		db.all<{ cleared: OrganizationCreditUsageReset }>(sql`
			WITH current_period AS (
				SELECT organization_id, period_start, period_end,
					floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS cutoff
				FROM ${billingAccounts}
				WHERE organization_id = ${organizationId} AND period_start = ${periodStart}
					AND NOT EXISTS (SELECT 1 FROM ${audit} WHERE id = ${auditId})
			), claimed AS (
				UPDATE ${grants} SET used_at = ${now}, used_by = ${input.actor.id}, reset_id = ${input.id}
				WHERE ${input.useGrant === true} AND used_at IS NULL AND id = (
					SELECT g.id FROM ${grants} g JOIN current_period p USING (organization_id)
					WHERE g.used_at IS NULL AND g.expires_at > ${now}
					ORDER BY g.granted_at, g.id LIMIT 1
				)
				RETURNING id
			), previous AS (
				SELECT p.*, coalesce(t.included_credits, 0) AS included,
					coalesce(t.ai_credits, 0) AS ai, coalesce(t.code_run_credits, 0) AS code,
					coalesce(t.service_credits, 0) AS service,
					coalesce(t.top_up_credits, 0) AS top_up, coalesce(t.payg_credits, 0) AS payg,
					coalesce(t.payg_charge_micros, 0) AS payg_charge
				FROM current_period p LEFT JOIN ${totals} t
					ON t.organization_id = p.organization_id AND t.period_start = p.period_start
					AND t.subject_kind = 'organization' AND t.subject_key = 'organization'
				WHERE NOT ${input.useGrant === true} OR EXISTS (SELECT 1 FROM claimed)
			), portions AS (
				-- Clear the included share proportionally, assigning rounding leftovers
				-- to AI, tools, then services without exceeding each category's usage.
				SELECT *, coalesce(trunc(ai::numeric * included / nullif(ai + code + service, 0)), 0)::bigint AS ai_part,
					coalesce(trunc(code::numeric * included / nullif(ai + code + service, 0)), 0)::bigint AS code_part,
					coalesce(trunc(service::numeric * included / nullif(ai + code + service, 0)), 0)::bigint AS service_part
				FROM previous
			), remainder AS (
				SELECT *, included - ai_part - code_part - service_part AS extra FROM portions
			), cuts AS (
				SELECT *, ai_part + least(extra, ai - ai_part) AS ai_cut,
					code_part + least(greatest(extra - (ai - ai_part), 0), code - code_part) AS code_cut
				FROM remainder
			), reset AS (
				SELECT *, included - ai_cut - code_cut AS service_cut FROM cuts
			), audit_saved AS (
				INSERT INTO ${audit} (id, organization_id, actor_id, actor_type, action,
					resource_type, resource_id, metadata, timestamp)
				SELECT ${auditId}, r.organization_id, ${input.actor.id}, ${input.actor.type},
					'billing.credit_usage_reset', 'billing_organization_usage', r.organization_id,
					jsonb_build_object(
						'subjectKind', 'organization', 'periodStart', r.period_start,
						'previousUsedCredits', r.included, 'reason', ${input.reason ?? null}::text,
						'usageResetGrant', ${input.useGrant === true}::boolean,
						'cleared', jsonb_build_object(
							'usageResetThroughMs', r.cutoff,
							'includedCredits', r.included,
							'breakdown', jsonb_build_object('ai', r.ai_cut, 'toolRuns', r.code_cut, 'services', r.service_cut),
							'kept', jsonb_build_object('topUpCredits', r.top_up, 'paygCredits', r.payg, 'paygChargeMicros', r.payg_charge),
							'subjects', coalesce((
								SELECT jsonb_agg(jsonb_build_object('subjectKind', t.subject_kind, 'subjectKey', t.subject_key,
									'usedCredits', t.ai_credits + t.code_run_credits + t.service_credits)
									ORDER BY t.subject_kind, t.subject_key)
								FROM ${totals} t
								WHERE t.organization_id = r.organization_id AND t.period_start = r.period_start
									AND t.subject_kind IN ('tedi', 'member')
							), '[]'::jsonb)
						)
					), date_trunc('second', ${now}::timestamptz)
				FROM reset r
				ON CONFLICT DO NOTHING
				RETURNING organization_id, metadata
			), org_total AS (
				INSERT INTO ${totals} (organization_id, period_start, period_end, subject_kind, subject_key,
					included_credits, ai_credits, code_run_credits, service_credits, usage_reset_through_ms, updated_at)
				SELECT r.organization_id, r.period_start, r.period_end, 'organization', 'organization',
					0, r.ai - r.ai_cut, r.code - r.code_cut, r.service - r.service_cut, r.cutoff, ${now}
				FROM reset r JOIN audit_saved a USING (organization_id)
				ON CONFLICT (organization_id, period_start, subject_kind, subject_key) DO UPDATE SET
					included_credits = excluded.included_credits, ai_credits = excluded.ai_credits,
					code_run_credits = excluded.code_run_credits, service_credits = excluded.service_credits,
					usage_reset_through_ms = excluded.usage_reset_through_ms, updated_at = excluded.updated_at
				RETURNING organization_id, period_start
			), subject_totals AS (
				DELETE FROM ${totals} t USING org_total p
				WHERE t.organization_id = p.organization_id AND t.period_start = p.period_start
					AND t.subject_kind IN ('tedi', 'member')
			), org_notices AS (
				DELETE FROM ${billingCreditNotices} n USING org_total p
				WHERE n.organization_id = p.organization_id AND n.period_start = p.period_start
			), member_notices AS (
				DELETE FROM ${billingMemberCreditNotices} n USING org_total p
				WHERE n.organization_id = p.organization_id AND n.period_start = p.period_start
			)
			SELECT metadata -> 'cleared' AS cleared FROM audit_saved
		`),
	]);
	return rows[0]?.cleared ?? null;
}
