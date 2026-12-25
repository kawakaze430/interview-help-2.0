import { verifySession } from "@/lib/auth/session";

import { WorkspacePanel } from "./workspace-panel";

export const metadata = {
  title: "Production Workbench — Interview Help 2.0",
};

export default async function ProdStudioPage() {
  await verifySession();
  return <WorkspacePanel />;
}
