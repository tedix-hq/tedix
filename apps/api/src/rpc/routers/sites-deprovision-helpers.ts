import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import {
	getCmsDeprovisionOperationForOrganization,
	updateCmsDeprovisionOperation,
} from "@tedix/db/queries/cms-deprovision-operations";
import { auditActor } from "../audit-helpers";
import type { BaseContext } from "../context";

type DeprovisionReceipt = NonNullable<
	Awaited<ReturnType<typeof getCmsDeprovisionOperationForOrganization>>
>;

export async function auditCmsSiteOperation(
	context: BaseContext,
	site: { id: string; organizationId: string; slug: string },
	action:
		| "cms_site.deprovision_requested"
		| "cms_site.deleted_data_recovered"
		| "cms_site.storage_read",
) {
	const { actorId, actorType } = auditActor(context);
	await insertAuditEvent(context.db, {
		// Deprovision reuses a single durable operation. Recovery and storage
		// reads execute on each call and need separate audit rows.
		...(action === "cms_site.deprovision_requested"
			? { id: `${action}:${site.id}`, ignoreDuplicates: true }
			: {}),
		organizationId: site.organizationId,
		actorId,
		actorType,
		action,
		resourceType: "cms_site",
		resourceId: site.id,
		metadata: { slug: site.slug },
	});
}

export function deprovisionStatus(receipt: DeprovisionReceipt) {
	return {
		operationId: receipt.id,
		siteId: receipt.id,
		slug: receipt.slug,
		status: receipt.status,
		stage: receipt.stage,
		deleted: receipt.deleted,
		errors: receipt.errors,
	};
}

export async function ensureCmsDeprovisionWorkflow(
	context: BaseContext,
	receipt: DeprovisionReceipt,
	allowRestart: boolean,
) {
	if (receipt.status === "succeeded") return receipt;
	let instance: Awaited<
		ReturnType<CloudflareEnv["CMS_DEPROVISION_WORKFLOW"]["get"]>
	> | null = null;
	try {
		instance = await context.env.CMS_DEPROVISION_WORKFLOW.get(receipt.id);
	} catch {
		// A receipt may be committed just before dispatch. Its deterministic
		// Workflow ID lets the next request safely complete that dispatch.
	}
	if (instance) {
		const native = await instance.status();
		if (native.status === "errored" || native.status === "terminated") {
			if (allowRestart) {
				await updateCmsDeprovisionOperation(context.db, {
					siteId: receipt.id,
					organizationId: receipt.organizationId,
					status: "queued",
					stage: "Retrying cleanup",
					errors: [],
				});
				await instance.restart();
			} else if (receipt.status !== "failed") {
				await updateCmsDeprovisionOperation(context.db, {
					siteId: receipt.id,
					organizationId: receipt.organizationId,
					status: "failed",
					stage: "Cleanup needs attention",
					errors: ["Cleanup stopped before a final receipt was recorded"],
				});
			}
		} else if (
			native.status === "complete" &&
			receipt.status === "failed" &&
			allowRestart
		) {
			await updateCmsDeprovisionOperation(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
				status: "queued",
				stage: "Retrying cleanup",
				errors: [],
			});
			await instance.restart();
		} else if (native.status === "complete") {
			await updateCmsDeprovisionOperation(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
				status: "failed",
				stage: "Cleanup needs attention",
				errors: ["Cleanup finished without a success receipt"],
			});
		}
		return (
			(await getCmsDeprovisionOperationForOrganization(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
			})) ?? receipt
		);
	}
	if (
		receipt.status === "queued" ||
		(receipt.status === "failed" && allowRestart)
	) {
		if (receipt.status === "failed") {
			await updateCmsDeprovisionOperation(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
				status: "queued",
				stage: "Retrying cleanup",
				errors: [],
			});
		}
		try {
			await context.env.CMS_DEPROVISION_WORKFLOW.create({
				id: receipt.id,
				params: { siteId: receipt.id, organizationId: receipt.organizationId },
			});
		} catch (error) {
			// A competing request may have created the same deterministic instance.
			try {
				await context.env.CMS_DEPROVISION_WORKFLOW.get(receipt.id);
			} catch {
				throw error;
			}
		}
	} else if (receipt.status === "running") {
		return (
			(await updateCmsDeprovisionOperation(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
				status: "failed",
				stage: "Cleanup needs attention",
				errors: ["Cleanup workflow is no longer available"],
			})) ?? receipt
		);
	}
	return (
		(await getCmsDeprovisionOperationForOrganization(context.db, {
			siteId: receipt.id,
			organizationId: receipt.organizationId,
		})) ?? receipt
	);
}
