import type { InferSchemaOutput, ProcedureContract } from "@orpc/server";
import type { workItemAdmissionProcedures } from "@tedix/api-contract/contracts/work-items-admission";

export type SpecificationUpdateInput =
	typeof workItemAdmissionProcedures.updateSpecification extends ProcedureContract<
		infer Input,
		infer _Output,
		infer _Errors
	>
		? InferSchemaOutput<Input>
		: never;
