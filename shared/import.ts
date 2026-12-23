import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const target = z.object({
  providerId: z.string().min(1).max(512),
  sourceQuery: z.string().max(4096).optional(),
  discoveryToken: z.string().min(1).max(128),
  handle: z.string().min(1).max(4096),
  cwd: z.string().min(1).max(32768),
  workspaceId: z.string().min(1).nullable(),
});
const candidate = target.extend({
  providerLabel: z.string(),
  title: z.string(),
  updatedAt: z.string(),
});
const project = z.object({
  id: z.string(),
  title: z.string(),
  directory: z.string().nullable(),
  sessions: z.array(candidate),
});
export type ImportCandidate = z.infer<typeof candidate>;
export type ImportProject = z.infer<typeof project>;

export const listImportable = defineRpc({
  name: "list-importable",
  input: z.object({ limit: z.number().int().min(1).max(200), query: z.string().max(4096).optional(), refresh: z.boolean().optional() }),
  output: z.object({ groups: z.array(project), hasMore: z.boolean(), errors: z.array(z.string()) }),
});

export const importSession = defineRpc({
  name: "import-session",
  input: target.extend({ hostId: z.string().min(1).max(512) }),
  output: z.object({ agentId: z.string().nullable(), error: z.string().optional(), unknown: z.boolean().optional() }),
});
