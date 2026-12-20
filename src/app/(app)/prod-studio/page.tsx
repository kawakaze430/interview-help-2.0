import { verifySession } from "@/lib/auth/session";

import { ProdStudioClient } from "./prod-studio-client";

export const metadata = {
  title: "Production Workbench — Interview Help 2.0",
};

export default async function ProdStudioPage() {
  await verifySession();
  return <ProdStudioClient />;
}
