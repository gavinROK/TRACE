import { SetMetadata } from "@nestjs/common";
import type { PlanLimitKey } from "./plan.service";

export const COUNTS_KEY = "trace:plan-counts";

/**
 * Marks a route that creates something a plan counts. Before the route
 * runs — and after authorization has allowed it — the plan is asked
 * whether there is room for one more (PlanLimitInterceptor).
 */
export const Counts = (key: PlanLimitKey) => SetMetadata(COUNTS_KEY, key);
