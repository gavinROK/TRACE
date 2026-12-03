"use client";

import { useCallback, useEffect, useState } from "react";
import { aiApi } from "@/lib/ai-api";
import { infraApi } from "@/lib/infra-api";
import type { InfraDeviceSummary, InfraEnvironment, InfraTopologySnapshot, Me, SapPending } from "@/lib/infra-types";
import { AiChatPanel } from "@/components/ai/AiChatPanel";
import { Dialog, Loading } from "@/components/ui";
import { AccessProvider, useAccess } from "./access";
import { ActivityView } from "./ActivityView";
import { AttentionView } from "./AttentionView";
import { BottomTerminal } from "./BottomTerminal";
import { DeviceRightPanel } from "./DeviceRightPanel";
import { DevicesView } from "./DevicesView";
import { DiscoveryModal } from "./DiscoveryModal";
import { OverviewView } from "./OverviewView";
import { SettingsView } from "./SettingsView";
import { Sidebar, type ShellView } from "./Sidebar";
import { TopologyView } from "./TopologyView";
import { EnvironmentForm } from "./TraceShell";

interface WorkspaceProps {
  me: Me;
  onLogout: () => void;
  environment: InfraEnvironment;
  environments: InfraEnvironment[];
  onSelectEnvironment: (id: string) => void;
  onEnvironmentCreated: (name: string, slug: string) => Promise<void>;
}

export function Workspace(props: WorkspaceProps) {
  return (
    <AccessProvider environmentId={props.environment.id} organizationId={props.environment.organizationId ?? props.me.organizations?.[0]?.id ?? null} me={props.me}>
      <WorkspaceFrame {...props} />
    </AccessProvider>
  );
}

/**
 * The frame everything lives in: navigation on the left, the view in
 * the middle, the device that is open on the right, and two tools that
 * open beside the work rather than replacing it — the terminal along
 * the bottom and the assistant at the far right.
 */
function WorkspaceFrame({ me, onLogout, environment, environments, onSelectEnvironment, onEnvironmentCreated }: WorkspaceProps) {
  const { can } = useAccess();
  const [activeView, setActiveView] = useState<ShellView>("overview");
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [terminalCollapsed, setTerminalCollapsed] = useState(true);
  const [terminalTarget, setTerminalTarget] = useState<string | undefined>(undefined);
  const [aiCollapsed, setAiCollapsed] = useState(true);
  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const [devices, setDevices] = useState<InfraDeviceSummary[]>([]);
  const [snapshot, setSnapshot] = useState<InfraTopologySnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showCreateEnv, setShowCreateEnv] = useState(false);
  const [pending, setPending] = useState<SapPending | null>(null);
  const [approvalsWaiting, setApprovalsWaiting] = useState(0);

  const refresh = useCallback(() => {
    // What is waiting on a person. Counted separately so that an answer the caller may not have
    // (a viewer cannot read what awaits approval) never blanks the rest of the screen.
    infraApi.pendingSteps(environment.id).then(setPending).catch(() => setPending(null));
    aiApi.listAllPendingActions(environment.id).then((list) => setApprovalsWaiting(list.length)).catch(() => setApprovalsWaiting(0));
    return Promise.all([infraApi.listDevices(environment.id), infraApi.getTopology(environment.id)])
      .then(([deviceList, topology]) => {
        setDevices(deviceList);
        setSnapshot(topology);
        setLoadError(null);
      })
      .catch((error: unknown) => setLoadError(error instanceof Error ? error.message : "This environment could not be loaded."));
  }, [environment.id]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  function openTerminalFor(deviceName: string) {
    setTerminalTarget(deviceName);
    setTerminalCollapsed(false);
  }
  const openDevice = (id: string) => setSelectedDeviceId(id);

  return (
    <div className="flex h-screen bg-canvas text-fg">
      <Sidebar
        activeView={activeView}
        onSelectView={setActiveView}
        environment={{ ...environment, deviceCount: devices.length || environment.deviceCount }}
        environments={environments}
        onSelectEnvironment={onSelectEnvironment}
        onNewEnvironment={() => setShowCreateEnv(true)}
        onToggleTerminal={() => setTerminalCollapsed((value) => !value)}
        terminalOpen={!terminalCollapsed}
        onToggleAssistant={() => setAiCollapsed((value) => !value)}
        assistantOpen={!aiCollapsed}
        onLogout={onLogout}
        attentionCount={(pending?.pending.length ?? 0) + approvalsWaiting}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1">
          <main className="relative min-w-0 flex-1 overflow-hidden" aria-label={activeView}>
            {loadError ? (
              <div className="p-6 text-xs text-danger" role="alert">{loadError}</div>
            ) : !snapshot ? (
              <Loading />
            ) : (
              <>
                {activeView === "overview" && (
                  <OverviewView
                    environment={environment}
                    summary={snapshot.summary}
                    devices={devices}
                    pending={pending}
                    approvalsWaiting={approvalsWaiting}
                    onOpenDiscovery={() => setDiscoveryOpen(true)}
                    onSelectDevice={openDevice}
                    onNavigate={setActiveView}
                  />
                )}
                {activeView === "attention" && (
                  <AttentionView environmentId={environment.id} pending={pending} selectedId={selectedDeviceId} onSelectDevice={openDevice} onOpenDiscovery={() => setDiscoveryOpen(true)} onChanged={refresh} />
                )}
                {activeView === "devices" && (
                  <DevicesView environmentId={environment.id} devices={devices} selectedId={selectedDeviceId} onSelect={openDevice} onChanged={refresh} onOpenDiscovery={() => setDiscoveryOpen(true)} />
                )}
                {activeView === "topology" && <TopologyView environmentId={environment.id} snapshot={snapshot} selectedId={selectedDeviceId} onSelect={openDevice} onChanged={refresh} />}
                {activeView === "activity" && <ActivityView environmentId={environment.id} devices={devices} onSelectDevice={openDevice} />}
                {activeView === "settings" && <SettingsView me={me} environment={environment} environments={environments} onLogout={onLogout} onInventoryChanged={refresh} />}
              </>
            )}
          </main>

          {selectedDeviceId && (
            <DeviceRightPanel key={selectedDeviceId} environmentId={environment.id} deviceId={selectedDeviceId} onClose={() => setSelectedDeviceId(null)} onOpenConsole={openTerminalFor} onChanged={refresh} />
          )}

          <AiChatPanel
            environmentId={environment.id}
            selectedDeviceId={selectedDeviceId}
            selectedDeviceName={devices.find((d) => d.id === selectedDeviceId)?.name ?? null}
            collapsed={aiCollapsed}
            onToggleCollapsed={() => setAiCollapsed((v) => !v)}
            onOpenSettings={() => {
              setAiCollapsed(true);
              setActiveView("settings");
            }}
          />
        </div>

        {can("command.execute") && (
          <BottomTerminal key={terminalTarget} environmentId={environment.id} devices={devices} collapsed={terminalCollapsed} onToggleCollapsed={() => setTerminalCollapsed((v) => !v)} initialDeviceName={terminalTarget} />
        )}
      </div>

      {discoveryOpen && <DiscoveryModal environmentId={environment.id} onClose={() => setDiscoveryOpen(false)} onImported={refresh} />}

      <Dialog open={showCreateEnv} onClose={() => setShowCreateEnv(false)} title="New environment" description="A separate set of infrastructure, with its own devices, credentials and access." size="sm">
        <EnvironmentForm
          onCancel={() => setShowCreateEnv(false)}
          onCreate={async (name, slug) => {
            await onEnvironmentCreated(name, slug);
            setShowCreateEnv(false);
          }}
        />
      </Dialog>
    </div>
  );
}
