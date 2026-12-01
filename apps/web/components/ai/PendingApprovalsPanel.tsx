"use client";

import { useCallback, useEffect, useState } from "react";
import { aiApi } from "@/lib/ai-api";
import type { AiPendingActionRecord } from "@/lib/ai-types";
import { ApprovalCard, describeOutcomeError } from "./ApprovalCard";

interface PendingApprovalsPanelProps {
  environmentId: string;
  /** Called after a decision, so whatever counts what is waiting can recount. */
  onChanged?: () => void;
}

/**
 * The one approval queue for every agent-proposed action regardless of
 * which AI surface proposed it — the native chat assistant's own tool
 * calls (which also show inline in the chat panel) and, as of TRACE
 * v0.4, an external MCP client's calls (trace_execute_command,
 * trace_execute_group_command, trace_perform_action), which have no
 * chat conversation to show a card inside. Reuses ApprovalCard and the
 * exact same approve/reject endpoints the chat panel uses — no second
 * approval UI or backend path.
 */
export function PendingApprovalsPanel({ environmentId, onChanged }: PendingApprovalsPanelProps) {
  const [pending, setPending] = useState<AiPendingActionRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    aiApi
      .listAllPendingActions(environmentId)
      .then(setPending)
      .catch((err) => setError(err instanceof Error ? err.message : "Failed to load pending approvals"));
  }, [environmentId]);

  useEffect(() => {
    load();
    const interval = setInterval(load, 15_000);
    return () => clearInterval(interval);
  }, [load]);

  // A refusal has to outlive the card it came from: once an approval is
  // spent (the target moved, it expired) the action leaves the queue,
  // and the reason must not vanish with it.
  async function handleApprove(id: string, toolName: string) {
    try {
      const outcome = await aiApi.approve(environmentId, id);
      onChanged?.();
      if (outcome.isError) setNotice(`${toolName} was approved but did not complete: ${describeOutcomeError(outcome.output) ?? "see the audit log"}`);
      else setNotice(null);
    } catch (err) {
      setNotice(`${toolName} was not run: ${err instanceof Error ? err.message : "the request failed"}`);
    } finally {
      load();
    }
  }

  async function handleReject(id: string) {
    await aiApi.reject(environmentId, id);
    onChanged?.();
    load();
  }

  if (error) return <p className="text-xs text-danger">{error}</p>;
  if (!pending) return <p className="text-xs text-faint">Loading…</p>;
  const noticeBanner = notice && (
    <p role="status" className="whitespace-pre-wrap rounded-md border border-danger-line bg-danger-soft p-2 text-2xs text-danger">
      {notice}
    </p>
  );
  if (pending.length === 0) {
    return (
      <div className="space-y-2">
        {noticeBanner}
        <p className="text-xs text-faint">Nothing waiting on approval right now.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {noticeBanner}
      {pending.map((action) => (
        <div key={action.id}>
          <p className="mb-1 text-2xs text-faint">Requested {new Date(action.createdAt).toLocaleString()}</p>
          <ApprovalCard
            toolName={action.toolName}
            toolInput={action.toolInput}
            classification={action.classification}
            binding={action.binding}
            expiresAt={action.expiresAt}
            onApprove={() => handleApprove(action.id, action.toolName)}
            onReject={() => handleReject(action.id)}
          />
        </div>
      ))}
    </div>
  );
}
