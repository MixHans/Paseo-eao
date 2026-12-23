import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const workspace = z.object({ hostId: z.string().min(1), workspaceId: z.string().min(1) });
const success = z.object({ ok: z.literal(true) });

// Only for comparing the sidebar snapshot with the daemon's directory.
// Never send this key to the file manager or use it as a filesystem path.
function windowsDirectoryKey(value: string) {
  const path = value.replace(/\\/g, "/")
    .replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
  if (!/^(?:[a-z]:\/|\/\/[^./?][^/]*\/[^/])/i.test(path)) return;
  return path.toLowerCase().replace(/\/+/g, "/").replace(/\/$/, "");
}

export function sameWorkspaceDirectory(current: string, expected: string, allowWindows = true) {
  if (!current || !expected) return false;
  if (current === expected) return true;
  if (!allowWindows) return false;
  const key = windowsDirectoryKey(current);
  return key !== undefined && key === windowsDirectoryKey(expected);
}

export const openWorkspaceFolder = defineRpc({
  name: "open-workspace-folder",
  // An older launcher must reject a validation-only request, never open a window.
  input: z.union([
    z.object({ hostId: workspace.shape.hostId, validateWorkspaceId: workspace.shape.workspaceId,
      expectedDirectory: z.string().min(1) }).strict(),
    workspace.strict(),
  ]),
  output: success.extend({ verifiedDirectory: z.string().min(1).optional() }),
});

const readEvent = z.object({
  expectedStatus: z.enum(["needs_input", "failed", "running", "waiting", "attention", "done"]),
  expectedStatusEnteredAt: z.string().nullable(),
  expectedLastUserMessageAt: z.string().nullable().optional(),
});

export const setWorkspaceReadState = defineRpc({
  name: "set-workspace-read-state",
  input: workspace.extend({
    unread: z.boolean(),
    ...readEvent.partial().shape,
  }),
  // A second click may precede the workspace subscription's update.
  output: success.extend({ changed: readEvent.optional() }),
});

const keys = z.array(z.string());
const rowItems = z.object({
  branch: z.boolean().default(false),
  project: z.boolean().default(false),
  host: z.boolean().default(true),
  changeRequest: z.boolean().default(true),
  services: z.boolean().default(true),
  waitingCount: z.boolean().default(true),
  heartbeats: z.boolean().default(true),
});

// Keep the original ids and version. Reading a v1 document fills only missing
// fields, including a partially stored set of row preferences.
export const sidebarDeviceSettings = defineSettings({
  id: "mobile-project-pinned-sidebar",
  scope: "device",
  version: 1,
  schema: z.object({
    collapsedProjectKeys: keys.default([]),
    collapsedSections: keys.default([]),
    selectedProjectKeys: keys.default([]),
    selectedHostIds: keys.default([]),
    groupMode: z.enum(["project", "status", "none"]).default("project"),
    // Start this view in the requested manual mode, using creation time until the first drop.
    workspaceSort: z.enum(["manual", "created", "lastPrompt", "status", "statusChange"]).default("manual"),
    titleSource: z.enum(["title", "branch"]).default("title"),
    rowItems: rowItems.default(rowItems.parse({})),
    checksDisplay: z.enum(["iconAndText", "icon", "none"]).default("iconAndText"),
    trailing: z.enum(["timestamp", "diff", "none"]).default("timestamp"),
    showBackground: z.boolean().default(false),
    // Match overrides to the status transition, so a later turn is never marked read by an old click.
    unread: z.record(z.string(), z.string()).default({}),
    read: z.record(z.string(), z.string()).default({}),
  }),
});
export type SidebarDevice = z.infer<typeof sidebarDeviceSettings.schema>;

export const sidebarHostSettings = defineSettings({
  id: "project-pinned-sidebar-order",
  scope: "host",
  version: 1,
  schema: z.object({
    projectOrder: keys.default([]),
    workspaceOrderByProject: z.record(z.string(), keys).default({}),
    pinnedOrderByProject: z.record(z.string(), keys).default({}),
  }),
});
export type SidebarHost = z.infer<typeof sidebarHostSettings.schema>;
