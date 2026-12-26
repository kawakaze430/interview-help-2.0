import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import type { Prisma } from "@/generated/prisma/client";

export interface StudioContext {
  tx: Prisma.TransactionClient;
  tenantId: string;
  actorId: string;
  feature: string;
  operation: string;
  degraded: boolean;
  failure?: boolean;
  meteredId?: string;
}

// Route and repository modules may be bundled separately by Next.js.
const state = globalThis as typeof globalThis & { studioContext?: AsyncLocalStorage<StudioContext> };
export const studioContext = state.studioContext ??= new AsyncLocalStorage<StudioContext>();
