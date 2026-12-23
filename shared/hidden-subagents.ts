import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(512);
const item = z.object({
  id,
  workspaceId: id.nullable(),
  title: z.string().nullable(),
  status: z.enum(["initializing", "running", "idle", "closed", "error"]),
  provider: z.string(),
  model: z.string().nullable(),
  createdAt: z.string(),
  pendingPermissionsCount: z.number().int().nonnegative(),
});
export type HiddenSubagentItem = z.infer<typeof item>;

export const hiddenSubagentsChanged = defineSubscription({
  name: "hidden-subagents-changed",
  input: z.object({ hostId: id, agentId: id }),
  event: z.object({ items: z.array(item) }),
});
