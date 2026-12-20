import { implement } from "@orpc/server";
import { projectsContract } from "@tedix/api-contract/contracts/projects";
import { listFactoryHealth } from "@tedix/db/queries/factories/health";
import { ProjectPurposeError } from "@tedix/db/queries/projects/purpose";
import { factoryApprovalContext } from "../../services/factory-approval";
import { FactoryBuildError } from "../../services/factory-build-error";
import { buildFactory } from "../../services/factory-builder";
import { requireOrgIdOrInput } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { controlFactory, factoryStore } from "./project-factory-helpers";

const factoriesOs = implement(projectsContract)
	.$context<BaseContext>()
	.use(withAuth);

export const createFactoryProcedure = factoriesOs.createFactory
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context, input.organizationId);
		try {
			const executor = await factoryApprovalContext(
				context,
				"projects.create_factory",
				input,
			);
			return await buildFactory(factoryStore(executor, orgId), input);
		} catch (error) {
			if (error instanceof FactoryBuildError) {
				throw createError(
					error.code === "CONFLICT"
						? ErrorCodes.CONFLICT
						: ErrorCodes.BAD_REQUEST,
					error.message,
				);
			}
			if (error instanceof ProjectPurposeError) {
				throw createError(ErrorCodes.CONFLICT, error.message);
			}
			throw error;
		}
	});

export const inspectFactoryHealthProcedure = factoriesOs.inspectFactoryHealth
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context, input.organizationId);
		const now = new Date();
		const all = await listFactoryHealth(context.db, {
			orgId,
			now,
			runLimit: input.runs,
			artifactBucket: context.env.SKILL_ARTIFACTS,
		});
		const wanted = input.factory?.trim();
		const data = wanted
			? all.filter((entry) => entry.slug === wanted || entry.skillId === wanted)
			: all;
		if (wanted && data.length === 0) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				`No factory "${wanted}": it is neither a factory slug nor a scheduled skill id. An archived lane is not listed; omit the slug to list every factory.`,
			);
		}
		return { data, checkedAt: now.toISOString() };
	});

export const pauseFactoryProcedure = factoriesOs.pauseFactory
	.use(AUTHZ.tedisWrite)
	.handler(({ context, input }) => controlFactory(context, input, "paused"));
export const resumeFactoryProcedure = factoriesOs.resumeFactory
	.use(AUTHZ.tedisWrite)
	.handler(({ context, input }) => controlFactory(context, input, "resumed"));
export const archiveFactoryProcedure = factoriesOs.archiveFactory
	.use(AUTHZ.tedisWrite)
	.handler(({ context, input }) => controlFactory(context, input, "archived"));
