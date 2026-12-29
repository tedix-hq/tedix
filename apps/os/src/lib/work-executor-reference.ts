import {
	localWorkExecutorReference,
	workExecutorReference,
	type WorkExecutor,
} from "@tedix/api-contract/schemas/work-execution";
import { isDesktopTry, isLocalSession, localAiMode } from "./local-inference";

/** Whether Tedi can do a task here: in the Cloud, or in the app on this Mac. */
export const tediDoesTasks = () => !isLocalSession() || isDesktopTry();

/** Who does a task. On this Mac the app runs Tedi, as it runs a coding app. */
export const executorReference = (executor: WorkExecutor) =>
	executor === "tedi" && isLocalSession()
		? localWorkExecutorReference("tedi")
		: workExecutorReference(executor);

/** What a task for Tedi on this Mac still needs. */
export const localTediGap = () =>
	isLocalSession() && !localAiMode()
		? "Tedi needs a model first. Choose one in Options, at the top of this window."
		: undefined;
