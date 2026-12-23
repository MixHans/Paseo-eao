import type { PaseoWorkspace } from "@getpaseo/client";
import type { RpcInput } from "@getpaseo/plugin";
import type { setWorkspaceReadState } from "../shared/sidebar";
import { createLeanHostClient, type DaemonClientCore } from "@getpaseo/client/node/lean";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { homedir } from "node:os";
import { join } from "node:path";

// A sidebar can list multiple hosts, while an RPC runs on one installation.
export async function currentHost({ paseo }: PluginHandlerContext, expectedHostId?: string) {
  const { self } = await paseo.hosts.list();
  if (!self.serverId || (expectedHostId !== undefined && self.serverId !== expectedHostId)) {
    throw new Error("该工作区不属于当前主机。");
  }
  return self.serverId;
}

async function fetchActiveWorkspace(client: DaemonClientCore, workspaceId: string) {
  return requireActiveWorkspace(await client.fetchWorkspace(workspaceId), workspaceId);
}

export function requireActiveWorkspace(workspace: PaseoWorkspace | null, workspaceId: string) {
  if (!workspace || workspace.id !== workspaceId || workspace.archivingAt != null || workspace.internal) {
    throw new Error("工作区已不可用。");
  }
  return workspace;
}

export async function applyWorkspaceReadState(
  client: DaemonClientCore,
  { workspaceId, unread, expectedStatus, expectedStatusEnteredAt, expectedLastUserMessageAt }: RpcInput<typeof setWorkspaceReadState>,
  signal?: AbortSignal,
) {
  const workspace = await fetchActiveWorkspace(client, workspaceId);
  if (signal) assertActive(signal);
  const { status, statusEnteredAt } = workspace;
  if (expectedLastUserMessageAt !== undefined &&
      (workspace.lastUserMessageAt ?? null) !== expectedLastUserMessageAt) {
    throw new Error("工作区已有新消息，请重新查看。");
  }
  if (expectedStatus !== undefined && status !== expectedStatus) {
    if (status === (unread ? "attention" : "done")) return;
    throw new Error("工作区状态已改变。");
  }
  if (expectedStatusEnteredAt !== undefined && (statusEnteredAt ?? null) !== expectedStatusEnteredAt) {
    throw new Error("工作区状态已更新。");
  }
  if (unread && status === "done") {
    if (!client.getLastServerInfoMessage()?.features?.workspaceMarkUnread) {
      throw new Error("当前主机不支持标记为未读。");
    }
    await client.markWorkspaceUnread(workspaceId);
  } else if (!unread && (status === "attention" || status === "failed")) {
    await client.clearWorkspaceAttention(workspaceId);
  } else if (status !== (unread ? "attention" : "done")) {
    throw new Error("工作区状态已改变。");
  } else return;
  // Only chain a subsequent action to this specific transition. Never
  // authorize clearing an unrelated attention event using an old click.
  const fresh = await fetchActiveWorkspace(client, workspaceId);
  if (fresh.status !== (unread ? "attention" : "done") ||
      fresh.lastUserMessageAt !== workspace.lastUserMessageAt) {
    throw new Error("主机返回的工作区状态已变化，请重新查看。");
  }
  return {
    expectedStatus: fresh.status, expectedStatusEnteredAt: fresh.statusEnteredAt ?? null,
    expectedLastUserMessageAt: fresh.lastUserMessageAt ?? null,
  };
}

export function paseoHome() {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

async function probeEndpoint(serverId: string, signal: AbortSignal): Promise<string> {
  const status = await execCommand(process.env.PASEO_CLI || "paseo", [
    "--home", paseoHome(), "daemon", "status", "--json",
  ], { timeout: 8_000, maxBuffer: 256 * 1024, signal, shell: false });
  const host = JSON.parse(status.stdout);
  const endpoint = host.ownerEndpoint || host.listen;
  if (host.connectedDaemon !== "reachable" || host.serverId !== serverId ||
      typeof endpoint !== "string" || !endpoint.trim()) {
    throw new Error("命令行与当前 Paseo 主机不一致或主机不可用。");
  }
  return endpoint;
}

export function assertActive(signal: AbortSignal) {
  if (signal.aborted) throw new Error("插件已停用。");
}

export function assertHost(client: DaemonClientCore, serverId: string) {
  if (!serverId || client.getConnectionState().status !== "connected" ||
      client.getLastServerInfoMessage()?.serverId !== serverId) {
    throw new Error("主机连接已断开或主机身份已改变。");
  }
}

type Slot = {
  serverId: string;
  endpoint: string;
  client: DaemonClientCore;
  ready: Promise<void>;
  users: number;
  idle?: ReturnType<typeof setTimeout>;
  release?: () => void;
};

// Each plugin process belongs to one installation. Keep identity checks on
// checkout even when both endpoint discovery and the socket are still warm.
export class HostPool {
  private readonly abort = new AbortController();
  private readonly endpoints = new Map<string, { expires: number; pending: Promise<string> }>();
  private readonly slots = new Map<string, Slot>();
  private readonly closing = new Set<Promise<void>>();
  private readonly active = new Set<Promise<unknown>>();
  private readonly probe: typeof probeEndpoint;
  private readonly create: typeof createLeanHostClient;

  constructor(probe = probeEndpoint, create = createLeanHostClient) {
    this.probe = probe;
    this.create = create;
  }

  private evict(key: string, slot: Slot, disconnected = false) {
    if (this.slots.get(key) !== slot) return;
    this.slots.delete(key);
    if (disconnected) this.endpoints.delete(slot.serverId);
    clearTimeout(slot.idle);
    slot.release?.();
    const closing = slot.client.close().catch(() => {});
    this.closing.add(closing);
    void closing.finally(() => this.closing.delete(closing));
  }

  private async endpoint(serverId: string) {
    assertActive(this.abort.signal);
    const cached = this.endpoints.get(serverId);
    if (cached && cached.expires > Date.now()) return cached.pending;
    const entry = { expires: Date.now() + 60_000, pending: this.probe(serverId, this.abort.signal) };
    this.endpoints.set(serverId, entry);
    try {
      const endpoint = await entry.pending;
      for (const [key, slot] of this.slots) {
        if (slot.serverId === serverId && slot.endpoint !== endpoint) this.evict(key, slot);
      }
      return endpoint;
    } catch (error) {
      if (this.endpoints.get(serverId) === entry) this.endpoints.delete(serverId);
      throw error;
    }
  }

  async run<T>(serverId: string, run: (client: DaemonClientCore) => Promise<T>, projectless = true): Promise<T> {
    if (!serverId) throw new Error("缺少主机身份。");
    const endpoint = await this.endpoint(serverId);
    assertActive(this.abort.signal);
    const key = JSON.stringify([serverId, endpoint, projectless]);
    let slot = this.slots.get(key);
    if (!slot) {
      const client = this.create(endpoint, {
        clientId: projectless ? "archive-cleaner-history" : "archive-cleaner-workspaces",
        clientType: "cli", connectTimeoutMs: 6_000, reconnect: { enabled: false },
        capabilities: { projectless_workspaces: projectless, all_providers: true },
      });
      const next: Slot = { serverId, endpoint, client, users: 0, ready: client.connect() };
      this.slots.set(key, next);
      const removeStatus = client.subscribeRawMessages(message => {
        if (message.type === "status" && client.getConnectionState().status === "connected" &&
            client.getLastServerInfoMessage()?.serverId !== serverId) this.evict(key, next, true);
      });
      const removeConnection = client.subscribeConnectionStatus(state => {
        if (state.status === "disconnected" || state.status === "disposed") this.evict(key, next, true);
      });
      next.release = () => { removeStatus(); removeConnection(); };
      if (this.slots.get(key) !== next) next.release();
      slot = next;
    }
    ++slot.users;
    clearTimeout(slot.idle);
    try {
      try {
        await slot.ready;
        assertActive(this.abort.signal);
        if (this.slots.get(key) !== slot) throw new Error("主机连接已失效。");
        assertHost(slot.client, serverId);
      } catch (error) {
        this.evict(key, slot, true);
        throw error;
      }
      const task = run(slot.client);
      this.active.add(task);
      try { return await task; }
      finally { this.active.delete(task); }
    } finally {
      if (--slot.users === 0 && this.slots.get(key) === slot) {
        const current = slot;
        current.idle = setTimeout(() => this.evict(key, current), 45_000);
        current.idle.unref();
      }
    }
  }

  async dispose() {
    this.abort.abort();
    for (const [key, slot] of this.slots) this.evict(key, slot);
    const probes = [...this.endpoints.values()].map(entry => entry.pending);
    this.endpoints.clear();
    await Promise.allSettled([...this.closing, ...this.active, ...probes]);
  }
}

export const hostPool = new HostPool();

export async function withHostClient<T>(
  context: PluginHandlerContext,
  run: (client: DaemonClientCore) => Promise<T>,
  expectedHostId?: string,
  projectless = true,
): Promise<T> {
  return hostPool.run(await currentHost(context, expectedHostId), run, projectless);
}
