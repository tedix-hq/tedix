import { evalGateForCertification } from "@tedix/api-contract/schemas/harness-promotion";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getEvalSummaryForVersion } from "@tedix/db/queries/harness-version/eval-readers";
import {
	recordEvalResult,
	recordEvalRun,
} from "@tedix/db/queries/harness-version/evaluations";
import { archiveHarnessEvalResultBody } from "../../services/harness-eval-archive";
import {
	listEvalResults,
	listEvalRuns,
} from "../../services/harness-persistence";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { requireTediAccess } from "../tedi-access";
import {
	HARNESS_TEDI_ACCESS,
	requireHarnessVersionAccess,
} from "./harness-access";
import {
	stampHarnessEvalRecorder,
	updateHarnessVersionAfterEvalRun,
} from "./harness-eval";
import { authed, platformAdmin } from "./harness-implementer";

export const archiveEvalResultBodyProcedure =
	platformAdmin.archiveEvalResultBody.handler(async ({ context, input }) => {
		if (!isPlatformPrincipal(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Platform admin authority required",
			);
		}
		const receipt = await archiveHarnessEvalResultBody(
			context.db,
			context.env.TEDI_R2_BUCKET,
			input,
		);
		const actor = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "harness.eval_result.archived",
			resourceType: "harness_eval_result",
			resourceId: receipt.resultId,
			metadata: {
				...actor.actorMetadata,
				tediId: input.tediId,
				sha256: receipt.sha256,
				bytes: receipt.bytes,
			},
		});
		return receipt;
	});

export const recordEvalResultProcedure = authed.recordEvalResult
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const { tedi } = await requireHarnessVersionAccess(
			context,
			input.tediId,
			input.harnessVersionId,
		);
		const result = {
			...input,
			orgId: tedi.organizationId,
			createdAt: input.createdAt || new Date().toISOString(),
		};
		if (!(await recordEvalResult(context.db, result))) {
			throw createError(ErrorCodes.FORBIDDEN, "Eval result ownership conflict");
		}
		return { result };
	});

export const listEvalResultsProcedure = authed.listEvalResults
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(
			context,
			input.tediId,
			HARNESS_TEDI_ACCESS,
		);
		const results = await listEvalResults(
			context.env.TEDI_R2_BUCKET,
			context.db,
			{
				...input,
				organizationId: tedi.organizationId,
			},
		);
		return { results };
	});

export const getEvalSummaryForVersionProcedure = authed.getEvalSummaryForVersion
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		await requireHarnessVersionAccess(
			context,
			input.tediId,
			input.harnessVersionId,
		);
		const summary = await getEvalSummaryForVersion(
			context.db,
			input.harnessVersionId,
		);
		const gate = evalGateForCertification(summary);
		return { summary, gate };
	});

export const recordEvalRunProcedure = authed.recordEvalRun
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const { tedi } = await requireHarnessVersionAccess(
			context,
			input.tediId,
			input.harnessVersionId,
		);
		const run = {
			...input,
			orgId: tedi.organizationId,
			metadata: stampHarnessEvalRecorder(context, input.metadata),
			createdAt: input.createdAt || new Date().toISOString(),
		};
		if (!(await recordEvalRun(context.db, run))) {
			throw createError(ErrorCodes.FORBIDDEN, "Eval run ownership conflict");
		}

		await updateHarnessVersionAfterEvalRun(context.db, run);
		return { run };
	});

export const listEvalRunsProcedure = authed.listEvalRuns
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		await requireTediAccess(context, input.tediId, HARNESS_TEDI_ACCESS);
		const runs = await listEvalRuns(context.db, {
			tediId: input.tediId,
			harnessVersionId: input.harnessVersionId,
			limit: input.limit,
		});
		return { runs };
	});
