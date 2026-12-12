import { implement } from "@orpc/server";
import { seoContract } from "@tedix/api-contract/contracts/seo";
import type { BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export const seoOs = implement(seoContract).$context<BaseContext>();
export const authedOs = seoOs.use(withAuth);
