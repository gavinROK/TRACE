import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "./ApprovalCard";

type Props = Parameters<typeof ApprovalCard>[0];

const target = (over: Record<string, unknown> = {}) => ({ deviceId: "d1", deviceName: "web-1", protocol: "SSH", provider: "DIRECT" as const, destination: "10.0.0.5", port: 2222, credentialId: "c1", credentialScope: "device" as const, context: null, ...over });
const binding = (targets: ReturnType<typeof target>[]) => ({ version: 1 as const, kind: "command" as const, digest: "x", timeoutMs: 30_000, targets }) as unknown as Props["binding"];
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();

function card(props: Partial<Props> = {}) {
  return render(
    <ApprovalCard
      toolName="execute_command"
      toolInput={{ deviceName: "web-1", command: "uptime" }}
      classification="ADMINISTRATIVE"
      onApprove={async () => undefined}
      onReject={async () => undefined}
      {...props}
    />,
  );
}

describe("ApprovalCard", () => {
  it("shows where the request goes and whose credential is presented before anything is approved", () => {
    const { container } = card({
      binding: binding([target(), target({ deviceId: "d2", deviceName: "exec-1", protocol: "VENYA_AGENT", provider: "VENYA", destination: "exec-1", port: null, credentialScope: "environment" })]),
      expiresAt: soon(14 * 60_000 + 5_000),
    });
    expect(container).toHaveTextContent("web-1 → ssh://10.0.0.5:2222 · this device's own credential");
    expect(container).toHaveTextContent("exec-1 → venya://exec-1 · a credential shared by the whole environment");
    expect(container).toHaveTextContent("time limit 30s");
    expect(container).toHaveTextContent("Lapses in 15 min");
    expect(screen.getByRole("button", { name: "Approve & run" })).toBeEnabled();
  });

  it("cannot be approved once it has expired, and can still be rejected", () => {
    card({ binding: binding([target()]), expiresAt: soon(-1000) });
    expect(screen.getByText(/expired before it was approved/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve & run" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled();
  });

  it("shows the reason when the server refuses to run what was approved", async () => {
    const refusal = '"web-1" changed after this action was proposed (the port). The approval was for the earlier target, so nothing was run — propose the action again.';
    card({ binding: binding([target()]), expiresAt: soon(60_000), onApprove: async () => ({ status: "executed", isError: true, output: { error: refusal } }) as never });
    await userEvent.click(screen.getByRole("button", { name: "Approve & run" }));
    expect(await screen.findByText(/changed after this action was proposed \(the port\)/)).toBeInTheDocument();
  });

  it("shows the message when approving fails outright, and lets the person try again", async () => {
    const onApprove = vi.fn(async () => {
      throw new Error("This action expired before it was approved, so nothing was run.");
    });
    card({ onApprove });
    await userEvent.click(screen.getByRole("button", { name: "Approve & run" }));
    expect(await screen.findByText(/expired before it was approved, so nothing was run/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve & run" })).toBeEnabled();
  });

  it("reports an approved action that did not complete as exactly that", () => {
    card({ resolved: { status: "executed", isError: true, output: { error: "No SSH credential enrolled" } } });
    expect(screen.getByText(/Approved, but it did not complete: No SSH credential enrolled/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve & run" })).not.toBeInTheDocument();
  });

  it("reports an action that ran", () => {
    card({ resolved: { status: "executed", isError: false } });
    expect(screen.getByText(/Executed successfully/)).toBeInTheDocument();
  });
});
