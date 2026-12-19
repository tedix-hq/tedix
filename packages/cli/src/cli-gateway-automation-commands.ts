import { runFactoryCommand } from "./factory";
import { runFlowCommand } from "./flow";
import type { TedixHomeClient } from "./home-client";
import { runObserverCommand } from "./repository-observer";
import type { CliOptions } from "./shared";
import { runSkillCommand } from "./skill";
import type { ColorMode } from "./terminal";
import { runWorkflowCommand } from "./workflow";

export async function runGatewayFlow(
	client: TedixHomeClient,
	options: CliOptions,
	color: ColorMode,
	workspace: string,
) {
	process.exitCode = await runFlowCommand(options.prompt?.trim() ?? "", {
		client,
		color,
		json: options.json,
		workspace,
		flow: {
			...(options.flowFile ? { file: options.flowFile } : {}),
			...(options.flowSkill ? { skill: options.flowSkill } : {}),
			...(options.flowWatch ? { watch: options.flowWatch } : {}),
			...(options.workAs ? { as: options.workAs } : {}),
			...(options.flowParam ? { param: options.flowParam } : {}),
			...(options.flowParams ? { params: options.flowParams } : {}),
			...(options.flowTitle ? { title: options.flowTitle } : {}),
			...(options.workReason ? { reason: options.workReason } : {}),
			...(options.limit ? { limit: options.limit } : {}),
		},
	});
}

export async function runGatewaySkill(
	client: TedixHomeClient,
	options: CliOptions,
	color: ColorMode,
	workspace: string,
) {
	process.exitCode = await runSkillCommand(options.prompt?.trim() ?? "", {
		client,
		color,
		json: options.json,
		workspace,
		saveDir: options.skillSaveDir,
		...(options.limit ? { limit: options.limit } : {}),
		flow: {
			...(options.flowFile !== undefined ? { file: options.flowFile } : {}),
			...(options.flowFiles ? { files: options.flowFiles } : {}),
			...(options.flowWatch ? { watch: options.flowWatch } : {}),
			...(options.workAs ? { as: options.workAs } : {}),
			...(options.flowParam ? { param: options.flowParam } : {}),
			...(options.flowParams ? { params: options.flowParams } : {}),
			...(options.workReason ? { reason: options.workReason } : {}),
		},
	});
}

export async function runGatewayFactory(
	client: TedixHomeClient,
	options: CliOptions,
	color: ColorMode,
) {
	process.exitCode = await runFactoryCommand(options.prompt?.trim() ?? "", {
		client,
		color,
		json: options.json,
		factory: {
			goal: options.factoryGoal,
			owner: options.factoryOwner,
			cadence: options.factoryCadence,
			everyHours: options.factoryEveryHours,
			output: options.factoryOutput,
			outputKind: options.factoryOutputKind,
			template: options.factoryTemplate,
			slug: options.factorySlug,
			name: options.factoryName,
			maxProposals: options.factoryMaxProposals,
			workspaceId: options.factoryWorkspaceId,
			project: options.workProject,
			dryRun: options.factoryDryRun,
			runs: options.limit,
		},
	});
}

export async function runGatewayObserver(
	client: TedixHomeClient,
	options: CliOptions,
	color: ColorMode,
) {
	process.exitCode = await runObserverCommand(options.positionals ?? [], {
		client,
		color,
		json: options.json,
		project: options.workProject,
		paths: options.workPaths,
	});
}

export async function runGatewayWorkflow(
	client: TedixHomeClient,
	options: CliOptions,
	color: ColorMode,
) {
	process.exitCode = await runWorkflowCommand(options.prompt?.trim() ?? "", {
		client,
		color,
		json: options.json,
		...(options.limit ? { limit: options.limit } : {}),
	});
}
