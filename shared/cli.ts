import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const cliTargetSchema = z.enum(["codex", "antigravity"]);
export type CliTarget = z.infer<typeof cliTargetSchema>;

export const cliVersionItemSchema = z.object({
  target: cliTargetSchema,
  label: z.string(),
  commandPath: z.string(),
  currentVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
  hasUpdate: z.boolean().nullable(),
  supportsRemoteCheck: z.boolean(),
  note: z.string().optional(),
  error: z.string().optional(),
});
export type CliVersionItem = z.infer<typeof cliVersionItemSchema>;

export const checkCliVersions = defineRpc({
  name: "check-cli-versions",
  input: z.object({}),
  output: z.object({
    checkedAt: z.string(),
    items: z.array(cliVersionItemSchema),
  }),
});

export const cliUpdateJobSchema = z.object({
  jobId: z.string().min(1).max(128),
  target: cliTargetSchema,
  status: z.enum(["running", "succeeded", "failed"]),
  beforeVersion: z.string().nullable(),
  afterVersion: z.string().nullable(),
  output: z.string(),
  error: z.string().optional(),
});
export type CliUpdateJob = z.infer<typeof cliUpdateJobSchema>;

export const startCliUpdate = defineRpc({
  name: "start-cli-update",
  input: z.object({
    target: cliTargetSchema,
  }),
  output: cliUpdateJobSchema,
});

export const pollCliUpdate = defineRpc({
  name: "poll-cli-update",
  input: z.object({
    jobId: z.string().min(1).max(128),
  }),
  output: cliUpdateJobSchema,
});

export const cancelCliUpdate = defineRpc({
  name: "cancel-cli-update",
  input: z.object({
    jobId: z.string().min(1).max(128),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const cliAuthItemSchema = z.object({
  target: cliTargetSchema,
  label: z.string(),
  loggedIn: z.boolean(),
  detail: z.string(),
  error: z.string().optional(),
});
export type CliAuthItem = z.infer<typeof cliAuthItemSchema>;

export const getCliAuthStatus = defineRpc({
  name: "get-cli-auth-status",
  input: z.object({
    prepareCodexReset: z.boolean().optional(),
    hostId: z.string().min(1).max(256).optional(),
  }),
  output: z.object({
    hostId: z.string().optional(),
    codexHome: z.string().optional(),
    codexResetToken: z.string().optional(),
    items: z.array(cliAuthItemSchema),
    defaultWorkspaceId: z.string().nullable(),
  }),
});

export const cliLoginSessionSchema = z.object({
  sessionId: z.string().min(1).max(128),
  target: cliTargetSchema,
  mode: z.enum(["browser", "device-code", "auth-code"]),
  status: z.enum(["pending", "succeeded", "failed", "cancelled"]),
  url: z.string().nullable(),
  userCode: z.string().nullable(),
  output: z.string(),
  error: z.string().optional(),
});
export type CliLoginSession = z.infer<typeof cliLoginSessionSchema>;

export const startCliLogin = defineRpc({
  name: "start-cli-login",
  input: z.object({
    target: cliTargetSchema,
  }),
  output: cliLoginSessionSchema,
});

export const pollCliLogin = defineRpc({
  name: "poll-cli-login",
  input: z.object({
    sessionId: z.string().min(1).max(128),
  }),
  output: cliLoginSessionSchema,
});

export const submitCliLoginCode = defineRpc({
  name: "submit-cli-login-code",
  input: z.object({
    sessionId: z.string().min(1).max(128),
    code: z.string().min(1).max(4096),
    mode: z.enum(["raw", "url"]).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const cancelCliLogin = defineRpc({
  name: "cancel-cli-login",
  input: z.object({
    sessionId: z.string().min(1).max(128),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const logoutCli = defineRpc({
  name: "logout-cli",
  input: z.object({
    hostId: z.string().min(1).max(256).optional(),
    codexHome: z.string().min(1).max(32767).optional(),
    codexResetToken: z.string().min(1).max(128).optional(),
    target: cliTargetSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    output: z.string(),
    error: z.string().optional(),
  }),
});

export const openCleanBrowser = defineRpc({
  name: "open-clean-browser",
  input: z.object({
    url: z.string().max(4096).optional(),
    proxyUrl: z.string().max(2048).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    browserName: z.string().optional(),
    proxyUrl: z.string().optional(),
    fingerprintSummary: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const cliUsageBarSchema = z.object({
  label: z.string(),
  pct: z.number(),
  resetText: z.string().nullable().optional(),
});
export type CliUsageBar = z.infer<typeof cliUsageBarSchema>;

export const cliUsageRowSchema = z.object({
  target: cliTargetSchema,
  label: z.string(),
  status: z.enum(["available", "not_logged_in", "not_fetched", "error"]),
  summaryText: z.string(),
  primaryPct: z.number().nullable(),
  bars: z.array(cliUsageBarSchema).optional(),
  resetLines: z.array(z.string()).optional(),
  error: z.string().optional(),
});
export type CliUsageRow = z.infer<typeof cliUsageRowSchema>;

export const getCliUsage = defineRpc({
  name: "get-cli-usage",
  input: z.object({
    refresh: z.boolean().optional(),
    target: cliTargetSchema.optional(),
  }),
  output: z.object({
    fetchedAt: z.string().nullable(),
    rows: z.array(cliUsageRowSchema),
    error: z.string().optional(),
  }),
});
