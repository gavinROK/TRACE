"use client";

import { useEffect, useState } from "react";
import type { AccessBindingView, AiActionClassification, ExecutionBindingView } from "@/lib/ai-types";

const CLASSIFICATION_STYLE: Record<AiActionClassification, { label: string; badge: string }> = {
  READ_ONLY: { label: "Read-only", badge: "bg-raised text-muted" },
  ADMINISTRATIVE: { label: "Administrative — requires approval", badge: "bg-warn-soft text-warn" },
  DESTRUCTIVE: { label: "Destructive — requires elevated confirmation", badge: "bg-danger-soft text-danger" },
};

export interface ApprovalOutcome {
  status: string;
  output?: unknown;
  isError?: boolean;
}

interface ApprovalCardProps {
  toolName: string;
  toolInput: Record<string, unknown>;
  classification: AiActionClassification;
  /** What approving would act on, resolved when the action was proposed. */
  binding?: ExecutionBindingView | null;
  /** After this the action can no longer be approved. */
  expiresAt?: string | null;
  resolved?: { status: "executed" | "rejected"; output?: unknown; isError?: boolean };
  onApprove: () => Promise<ApprovalOutcome | void>;
  onReject: () => Promise<unknown>;
}

/** The error text out of a tool result, when it has one. */
export function describeOutcomeError(output: unknown): string | undefined {
  if (typeof output === "string") return output;
  if (output && typeof output === "object" && typeof (output as { error?: unknown }).error === "string") {
    return (output as { error: string }).error;
  }
  return undefined;
}

function describeTarget(target: AccessBindingView): string {
  const scheme = target.provider === "VENYA" ? "venya" : target.protocol.toLowerCase().replace(/_/g, "-");
  return `${scheme}://${target.destination}${target.port ? `:${target.port}` : ""}`;
}

/**
 * PRODUCT_SPEC v0.3 section 5: administrative/destructive tool calls
 * must be explicitly approved, and "the AI must never be able to
 * approve its own pending actions." This card is the only UI that can
 * call the approve/reject endpoints — the model's own chat text never
 * triggers either, it can only narrate what it's waiting on.
 *
 * It shows what the approval is for, not only what was asked: each
 * device, where the request would actually go, and whose credential
 * would be presented there. That is what TRACE holds the action to —
 * if any of it has changed by the time it is approved, it is refused.
 */
export function ApprovalCard({ toolName, toolInput, classification, binding, expiresAt, resolved, onApprove, onReject }: ApprovalCardProps) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const style = CLASSIFICATION_STYLE[classification];

  useEffect(() => {
    if (!expiresAt || resolved) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [expiresAt, resolved]);

  const expiry = expiresAt ? new Date(expiresAt).getTime() : undefined;
  const expired = expiry !== undefined && expiry <= now;
  const minutesLeft = expiry !== undefined ? Math.max(0, Math.ceil((expiry - now) / 60_000)) : undefined;

  async function handle(kind: "approve" | "reject") {
    setBusy(kind);
    setFailure(null);
    try {
      const outcome = await (kind === "approve" ? onApprove() : onReject());
      if (kind === "approve" && outcome && typeof outcome === "object" && (outcome as ApprovalOutcome).isError) {
        setFailure(describeOutcomeError((outcome as ApprovalOutcome).output) ?? "The action did not complete.");
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "The request failed.");
    } finally {
      setBusy(null);
    }
  }

  const resolvedError = resolved?.isError ? describeOutcomeError(resolved.output) : undefined;

  return (
    <div className={`rounded-md border p-3 text-xs ${classification === "DESTRUCTIVE" ? "border-danger-line bg-danger-soft" : "border-warn-line bg-warn-soft"}`}>
      <div className="flex items-center justify-between">
        <span className={`rounded px-1.5 py-0.5 text-2xs font-medium ${style.badge}`}>{style.label}</span>
        {!resolved && minutesLeft !== undefined && (
          <span className={`text-2xs ${expired ? "text-danger" : "text-faint"}`}>{expired ? "Expired" : `Lapses in ${minutesLeft} min`}</span>
        )}
      </div>
      <p className="mt-2 break-all font-mono text-2xs text-muted">
        {toolName}({Object.entries(toolInput).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ")})
      </p>

      {binding && binding.targets.length > 0 && (
        <ul className="mt-2 space-y-0.5 border-l border-line-strong pl-2 text-2xs text-muted">
          {binding.targets.map((target) => (
            <li key={target.deviceId}>
              <span className="text-muted">{target.deviceName}</span> → <span className="font-mono">{describeTarget(target)}</span>
              {" · "}
              {target.credentialScope === "environment" ? (
                <span className="text-warn">a credential shared by the whole environment</span>
              ) : (
                <span>this device&apos;s own credential</span>
              )}
              {target.hostIdentity && <span> · host identity on record</span>}
            </li>
          ))}
          {binding.kind === "command" && binding.timeoutMs !== undefined && <li>time limit {Math.round(binding.timeoutMs / 1000)}s</li>}
        </ul>
      )}

      {resolved ? (
        <p className={`mt-2 text-2xs ${resolved.status === "rejected" ? "text-faint" : resolved.isError ? "text-danger" : "text-ok"}`}>
          {resolved.status === "rejected"
            ? "Rejected — not executed."
            : resolved.isError
              ? `Approved, but it did not complete${resolvedError ? `: ${resolvedError}` : ". See the assistant's response above."}`
              : "Executed successfully."}
        </p>
      ) : (
        <>
          {expired && <p className="mt-2 text-2xs text-danger">This proposal expired before it was approved. Nothing was run — ask for it to be proposed again.</p>}
          {failure && <p className="mt-2 whitespace-pre-wrap text-2xs text-danger">{failure}</p>}
          <div className="mt-2 flex gap-2">
            <button
              onClick={() => handle("approve")}
              disabled={busy !== null || expired}
              className="rounded-md bg-accent px-3 py-1 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
            >
              {busy === "approve" ? "Running…" : "Approve & run"}
            </button>
            <button
              onClick={() => handle("reject")}
              disabled={busy !== null}
              className="rounded-md border border-line-strong px-3 py-1 text-xs text-muted hover:text-fg disabled:opacity-50"
            >
              Reject
            </button>
          </div>
        </>
      )}
    </div>
  );
}
