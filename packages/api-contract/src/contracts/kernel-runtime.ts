import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import { kernelRuntimeConversationsContract } from "./kernel-runtime-conversations";
import { kernelRuntimeDelegationContract } from "./kernel-runtime-delegation";
import { kernelRuntimeRunsContract } from "./kernel-runtime-runs";
import { kernelRuntimeToolsContract } from "./kernel-runtime-tools";
import { kernelRuntimeWriteApprovalsContract } from "./kernel-runtime-write-approvals";

export const kernelRuntimeContract = oc
	.route({ tags: ["kernel-runtime"], prefix: "/kernel/runtime" })
	.errors(baseErrors)
	.router({
		...kernelRuntimeConversationsContract,
		...kernelRuntimeRunsContract,
		...kernelRuntimeDelegationContract,
		...kernelRuntimeToolsContract,
		...kernelRuntimeWriteApprovalsContract,
	});

export type KernelRuntimeContract = typeof kernelRuntimeContract;
