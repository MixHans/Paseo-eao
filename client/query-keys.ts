import type { QueryClient } from "@tanstack/react-query";

export function queryKey(hostId: string, name: string) {
  return ["paseo-archive-cleaner", hostId, name] as const;
}

const generations = new Map<string, number>();
export function usageGeneration(hostId: string) {
  return generations.get(hostId) ?? 0;
}

// Invalidate in-flight manual merges as well as the ordinary Query cache.
export function invalidateUsage(cache: QueryClient, hostId: string) {
  generations.set(hostId, usageGeneration(hostId) + 1);
  void cache.resetQueries({ queryKey: queryKey(hostId, "sidebar-cli-usage") });
}
