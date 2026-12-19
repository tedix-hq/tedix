import {
	withCmsCoreStore,
	withCmsCoreStoreSteps,
	cmsQueryDb,
} from "./core-store";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import {
	abortCmsCaptureCronPause,
	assertCmsCaptureCronPause,
	claimCmsCaptureCronPause,
	confirmCmsCaptureCronPause,
	releaseCmsCaptureCronPause,
} from "@tedix/db/queries/cms-restore-fences/capture-cron-pauses";
import { captureCmsRecovery } from "./cms-recovery-capture";
import {
	isCmsRecoveryControl,
	type CmsRecoveryParams,
} from "./cms-recovery-manifest";
import {
	cmsRecoveryControlKey,
	putCmsRecoveryControl,
} from "./cms-recovery-storage";
import type { Env } from "./env";

export class CmsRecoveryWorkflow extends WorkflowEntrypoint<
	Env,
	CmsRecoveryParams
> {
	async run(event: WorkflowEvent<CmsRecoveryParams>, step: WorkflowStep) {
		step = withCmsCoreStoreSteps(this.env, step);
		return withCmsCoreStore(this.env, async () => {
			try {
				const pauseClaimed = await step.do("claim-capture-cron-pause", () =>
					claimCmsCaptureCronPause(cmsQueryDb(this.env), event.payload),
				);
				if (!pauseClaimed)
					throw new Error("CMS recovery scheduled-write pause unavailable");
				const pauseConfirmed = await step.do("confirm-capture-cron-pause", () =>
					confirmCmsCaptureCronPause(cmsQueryDb(this.env), event.payload),
				);
				if (!pauseConfirmed)
					throw new Error("CMS recovery scheduled-write pause unavailable");
				await captureCmsRecovery(this.env, step, event.payload, () =>
					assertCmsCaptureCronPause(cmsQueryDb(this.env), event.payload),
				);
				await step.do("assert-capture-pause-before-release", async () => {
					if (
						!(await assertCmsCaptureCronPause(
							cmsQueryDb(this.env),
							event.payload,
						))
					)
						throw new Error(
							"CMS recovery scheduled-write pause expired after publication",
						);
				});
				await step.do("release-capture-cron-pause", async () => {
					if (
						!(await releaseCmsCaptureCronPause(
							cmsQueryDb(this.env),
							event.payload,
						))
					)
						throw new Error(
							"CMS recovery scheduled-write pause release failed",
						);
				});
				await step.do("mark-capture-verified", async () => {
					const key = cmsRecoveryControlKey(
						event.payload.siteId,
						event.payload.captureId,
					);
					const stored = await this.env.RECOVERY_STORAGE.get(key);
					const control = stored ? await stored.json() : null;
					if (
						!isCmsRecoveryControl(control, event.payload) ||
						(control.state !== "running" && control.state !== "verified")
					)
						throw new Error("CMS recovery control changed before completion");
					if (control.state === "running")
						await putCmsRecoveryControl(this.env.RECOVERY_STORAGE, {
							...control,
							state: "verified",
						});
				});
				return { captureId: event.payload.captureId, status: "verified" };
			} catch (error) {
				try {
					await step.do("abort-failed-capture-cron-pause", () =>
						abortCmsCaptureCronPause(cmsQueryDb(this.env), event.payload),
					);
				} catch (cleanupError) {
					console.error(
						"[cms-runtime] failed capture pause cleanup failed",
						cleanupError,
					);
				}
				throw error;
			}
		});
	}
}
