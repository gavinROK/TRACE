"use client";

import { Activity, ChevronsUpDown, Inbox, LayoutDashboard, LogOut, Plus, Server, Settings, Sparkles, SquareTerminal, Waypoints, type LucideIcon } from "lucide-react";
import type { InfraEnvironment } from "@/lib/infra-types";
import { cn, Menu } from "@/components/ui";
import { useAccess } from "./access";

export type ShellView = "overview" | "attention" | "devices" | "topology" | "activity" | "settings";

/** The work: what the infrastructure is, what in it needs someone, and what was done. */
const NAV_ITEMS: { id: ShellView; label: string; icon: LucideIcon }[] = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "attention", label: "Attention", icon: Inbox },
  { id: "devices", label: "Infrastructure", icon: Server },
  { id: "topology", label: "Topology", icon: Waypoints },
  { id: "activity", label: "Activity", icon: Activity },
];

interface SidebarProps {
  activeView: ShellView;
  onSelectView: (view: ShellView) => void;
  environment: InfraEnvironment;
  environments: InfraEnvironment[];
  onSelectEnvironment: (id: string) => void;
  onNewEnvironment: () => void;
  onToggleTerminal: () => void;
  terminalOpen: boolean;
  onToggleAssistant: () => void;
  assistantOpen: boolean;
  onLogout: () => void;
  /** How many things are waiting on a person (devices that need something, approvals). */
  attentionCount?: number;
}

const ITEM = "flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-colors";
const IDLE = "text-muted hover:bg-raised hover:text-fg";
const ACTIVE = "bg-raised text-fg";

export function Sidebar({ activeView, onSelectView, environment, environments, onSelectEnvironment, onNewEnvironment, onToggleTerminal, terminalOpen, onToggleAssistant, assistantOpen, onLogout, attentionCount = 0 }: SidebarProps) {
  const { me, roleLabel, administersOrganization, can } = useAccess();
  return (
    <nav aria-label="Main" className="flex w-56 shrink-0 flex-col border-r border-line bg-panel">
      <div className="flex h-13 items-center gap-2 border-b border-line px-3">
        <span aria-hidden className="flex size-6 items-center justify-center rounded-md bg-accent text-xs font-bold text-on-accent">T</span>
        <Menu
          label="Environment"
          align="start"
          trigger={
            <button className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left hover:bg-raised" aria-label={`Environment: ${environment.name}. Switch environment`}>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-fg">{environment.name}</span>
                <span className="block truncate text-2xs text-faint">{roleLabel ? `${roleLabel} · ` : ""}{environment.deviceCount} device{environment.deviceCount === 1 ? "" : "s"}</span>
              </span>
              <ChevronsUpDown aria-hidden className="size-3.5 shrink-0 text-faint" />
            </button>
          }
          items={[
            ...environments.map((candidate) => ({ label: candidate.name, onSelect: () => onSelectEnvironment(candidate.id), disabled: candidate.id === environment.id })),
            ...(administersOrganization ? [{ label: "New environment…", onSelect: onNewEnvironment, icon: <Plus aria-hidden className="size-3.5" />, separated: true }] : []),
          ]}
        />
      </div>

      <ul className="flex-1 space-y-0.5 p-2">
        {NAV_ITEMS.map((item) => (
          <li key={item.id}>
            <button onClick={() => onSelectView(item.id)} aria-current={activeView === item.id ? "page" : undefined} className={cn(ITEM, activeView === item.id ? ACTIVE : IDLE)}>
              <item.icon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
              <span className="flex-1">{item.label}</span>
              {item.id === "attention" && attentionCount > 0 && (
                <span aria-label={`${attentionCount} waiting`} className="tabular rounded-sm bg-accent px-1.5 text-2xs leading-4 font-semibold text-on-accent">
                  {attentionCount}
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>

      {/* Tools that open beside the work rather than replacing it. */}
      <ul className="space-y-0.5 border-t border-line p-2">
        {can("command.execute") && (
          <li>
            <button onClick={onToggleTerminal} aria-pressed={terminalOpen} className={cn(ITEM, terminalOpen ? ACTIVE : IDLE)}>
              <SquareTerminal aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
              Terminal
            </button>
          </li>
        )}
        <li>
          <button onClick={onToggleAssistant} aria-pressed={assistantOpen} className={cn(ITEM, assistantOpen ? ACTIVE : IDLE)}>
            <Sparkles aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
            Assistant
          </button>
        </li>
        <li>
          <button onClick={() => onSelectView("settings")} aria-current={activeView === "settings" ? "page" : undefined} className={cn(ITEM, activeView === "settings" ? ACTIVE : IDLE)}>
            <Settings aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
            Settings
          </button>
        </li>
      </ul>

      <div className="flex items-center gap-2 border-t border-line px-3 py-2.5">
        <span className="min-w-0 flex-1 truncate text-xs text-muted" title={me?.email ?? undefined}>{me?.email ?? "Signed in"}</span>
        <button onClick={onLogout} aria-label="Sign out" title="Sign out" className="flex size-7 items-center justify-center rounded-md text-faint hover:bg-raised hover:text-fg">
          <LogOut aria-hidden className="size-3.5" />
        </button>
      </div>
    </nav>
  );
}
