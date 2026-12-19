import {
	archiveEvalResultBodyProcedure,
	getEvalSummaryForVersionProcedure,
	listEvalResultsProcedure,
	listEvalRunsProcedure,
	recordEvalResultProcedure,
	recordEvalRunProcedure,
} from "./harness-eval-procedures";
import { harnessOs } from "./harness-implementer";
import {
	archiveTraceBundleBodyProcedure,
	deleteKernelTraceBundleProcedure,
	listKernelTraceBundlesProcedure,
	listTraceBundlesProcedure,
	moveTraceBundleBodiesProcedure,
	readKernelTraceBundleFileProcedure,
	recordTraceBundleProcedure,
} from "./harness-trace-procedures";
import {
	compareHarnessVersionsProcedure,
	ensureActiveHarnessVersionProcedure,
	getActiveHarnessVersionProcedure,
	listHarnessVersionsProcedure,
	promoteHarnessVersionProcedure,
} from "./harness-versions";

export const harnessContractRouter = harnessOs.router({
	archiveEvalResultBody: archiveEvalResultBodyProcedure,
	archiveTraceBundleBody: archiveTraceBundleBodyProcedure,
	moveTraceBundleBodies: moveTraceBundleBodiesProcedure,
	readKernelTraceBundleFile: readKernelTraceBundleFileProcedure,
	deleteKernelTraceBundle: deleteKernelTraceBundleProcedure,
	ensureActiveHarnessVersion: ensureActiveHarnessVersionProcedure,
	getActiveHarnessVersion: getActiveHarnessVersionProcedure,
	listHarnessVersions: listHarnessVersionsProcedure,
	compareHarnessVersions: compareHarnessVersionsProcedure,
	recordTraceBundle: recordTraceBundleProcedure,
	listTraceBundles: listTraceBundlesProcedure,
	listKernelTraceBundles: listKernelTraceBundlesProcedure,
	recordEvalResult: recordEvalResultProcedure,
	listEvalResults: listEvalResultsProcedure,
	getEvalSummaryForVersion: getEvalSummaryForVersionProcedure,
	recordEvalRun: recordEvalRunProcedure,
	listEvalRuns: listEvalRunsProcedure,
	promoteHarnessVersion: promoteHarnessVersionProcedure,
});
