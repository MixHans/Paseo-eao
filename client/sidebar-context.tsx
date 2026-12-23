import type { PluginTheme, WorkspaceIndicator } from "@getpaseo/plugin";
import type { ProjectRef, WorkspaceRef } from "@getpaseo/plugin/client";
import { createContext, useContext } from "react";
import type { Anchor } from "./sidebar-menu";
import type { useNativeDragHost } from "./sidebar-native-drag";
import type { SidebarSettings } from "./sidebar-settings";
import type { Palette } from "./sidebar-status";

export type Hit = { pressed: boolean; hovered?: boolean; focused?: boolean };
export type Target = {
  reference: WorkspaceRef;
  indicator: WorkspaceIndicator;
  stamp: string;
  status: WorkspaceIndicator;
  statusEnteredAt: string | null;
  lastPromptAt: string | null;
  label: string;
  title: string;
  isPinned: boolean;
  branch: string | null;
  directory: string;
};
export type Menu = Target & Anchor;
export type SidebarUI = {
  settings: SidebarSettings;
  select: (target: Target) => void;
  visit: (target: Target) => void;
  theme: PluginTheme;
  palette: Palette;
  touch: boolean;
  openProject: (project: ProjectRef) => void;
  openMenu: (target: Menu) => void;
  archive: (target: Target) => void;
  copy: (value: string) => void;
  finishEdit: (text?: string) => boolean;
  canPreview: () => boolean;
};
export const UI = createContext<SidebarUI | null>(null);
export const useUI = () => useContext(UI)!;

export const Interaction = createContext<{
  selection: ReadonlyMap<string, Target> | null;
  editing?: string;
  menuKey?: string;
}>({ selection: null });
export const DragMode = createContext<{
  dragEnabled: boolean;
  dragHost: ReturnType<typeof useNativeDragHost>;
}>({ dragEnabled: false, dragHost: null });
