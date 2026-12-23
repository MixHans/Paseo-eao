import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const archiveInstant = z.iso.datetime({ offset: true }).refine(value => Date.parse(value) > 0);
const archiveKey = z.object({ id: z.string().min(1).max(512), archivedAt: z.string().min(1).max(64) });
const archiveRow = archiveKey.extend({ title: z.string() });
const itemNotice = z.object({ id: z.string(), message: z.string() });

export const listArchived = defineRpc({
  name: "list-archived",
  input: z.object({}),
  output: z.object({ sessions: z.array(archiveRow) }),
});

export const deleteArchived = defineRpc({
  name: "delete-archived",
  input: z.object({
    hostId: z.string().min(1).max(512),
    sessions: z.array(archiveKey.extend({ archivedAt: archiveInstant })).length(1),
  }),
  output: z.object({
    deletedIds: z.array(z.string()),
    skipped: z.array(itemNotice),
    failed: z.array(itemNotice),
    unknown: z.array(itemNotice),
    warnings: z.array(itemNotice),
  }),
});
