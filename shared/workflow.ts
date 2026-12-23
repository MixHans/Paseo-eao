import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(512);
const target = z.object({ hostId: id, workspaceId: id, agentId: id });
const notice = z.object({ id, message: z.string() });

export const workflowSettingsSchema = z.object({
  autoOpenSubagentTab: z.boolean(),
  autoCleanArchivedEnabled: z.boolean(),
  autoCleanArchivedDays: z.number().int().min(1).max(365),
  expiredArchivedCount: z.number().int().min(0),
  expiredCountStatus: z.enum(["ok", "error"]).optional(),
  lastAutoCleanAt: z.string().nullable(),
  lastAutoCleanSummary: z.string().nullable(),
});
export type WorkflowSettings = z.infer<typeof workflowSettingsSchema>;

export const getWorkflowSettings = defineRpc({
  name: "get-workflow-settings",
  input: z.object({ refresh: z.boolean().optional() }),
  output: workflowSettingsSchema,
});

export const updateWorkflowSettings = defineRpc({
  name: "update-workflow-settings",
  input: z.object({
    hostId: id,
    autoOpenSubagentTab: z.boolean().optional(),
    autoCleanArchivedEnabled: z.boolean().optional(),
    autoCleanArchivedDays: z.number().int().min(1).max(365).optional(),
  }),
  output: workflowSettingsSchema,
});

export const agentRelationSchema = z.object({
  agentId: id,
  title: z.string(),
  status: z.string(),
  hasParent: z.boolean(),
  parentAgentId: id.nullable(),
  parentServerId: id.nullable(),
  childCount: z.number().int().min(0),
  childTitles: z.array(z.string()),
  isRunning: z.boolean(),
  relationStamp: z.string().min(1).max(128),
});
export type AgentRelation = z.infer<typeof agentRelationSchema>;

export const inspectAgentRelation = defineRpc({
  name: "inspect-agent-relation",
  input: target,
  output: agentRelationSchema,
});

export const archiveAgentSafely = defineRpc({
  name: "archive-agent-safely",
  input: target.extend({
    allowRunning: z.boolean().optional(),
    relationStamp: agentRelationSchema.shape.relationStamp.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    needsReconfirm: z.boolean().optional(),
    relation: agentRelationSchema.optional(),
    unknown: z.boolean().optional(),
  }),
});

export const unarchivedCandidateSchema = z.object({
  id,
  workspaceId: id.nullable(),
  title: z.string(),
  status: z.string(),
  updatedAt: z.string(),
  hasParent: z.boolean(),
  hasChildren: z.boolean(),
});
export type UnarchivedCandidate = z.infer<typeof unarchivedCandidateSchema>;

export const listUnarchivedCandidates = defineRpc({
  name: "list-unarchived-candidates",
  input: z.object({}),
  output: z.object({
    candidates: z.array(unarchivedCandidateSchema),
    workspaceIds: z.array(id),
  }),
});

export const batchArchiveAgents = defineRpc({
  name: "batch-archive-agents",
  input: z.object({
    hostId: id,
    targets: z.array(z.object({ id, workspaceId: id.nullable() })).min(1).max(20),
  }),
  output: z.object({
    archivedIds: z.array(id),
    skipped: z.array(notice),
    failed: z.array(notice),
    unknown: z.array(notice),
  }),
});

export const subagentCreated = defineSubscription({
  name: "subagent-created",
  input: z.object({}),
  event: target.extend({
    parentAgentId: id,
    parentServerId: id.nullable(),
    title: z.string().nullable(),
  }),
});
