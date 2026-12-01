import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { fakeApi, reply } from "@/test/api";
import { ME } from "@/test/render";
import { AccessProvider, useAccess } from "./access";

function Probe() {
  const { can, role, loaded } = useAccess();
  return <p>{loaded ? `${role ?? "no role"}: ${can("command.execute") ? "may run commands" : "may not run commands"}` : "reading"}</p>;
}
const tree = (
  <AccessProvider environmentId="env1" organizationId="org1" me={ME}>
    <Probe />
  </AccessProvider>
);

describe("AccessProvider", () => {
  it("offers nothing until the server has said what the person may do", () => {
    fakeApi({ "GET /infra/environments/env1/access/mine": { role: "ADMIN", roleLabel: "Admin", permissions: ["command.execute"], roles: [] } });
    render(tree);
    expect(screen.getByText("reading")).toBeInTheDocument();
  });

  it("offers what the server says the role carries", async () => {
    fakeApi({ "GET /infra/environments/env1/access/mine": { role: "OPERATOR", roleLabel: "Operator", permissions: ["environment.read", "command.execute"], roles: [] } });
    render(tree);
    expect(await screen.findByText("OPERATOR: may run commands")).toBeInTheDocument();
  });

  it("offers nothing when the answer cannot be read — it does not assume the person may do everything", async () => {
    fakeApi({ "GET /infra/environments/env1/access/mine": reply(500, { message: "boom" }) });
    render(tree);
    expect(await screen.findByText("no role: may not run commands")).toBeInTheDocument();
  });

  it("offers nothing to someone the environment is not shared with", async () => {
    fakeApi({ "GET /infra/environments/env1/access/mine": reply(404, { message: "Environment not found" }) });
    render(tree);
    expect(await screen.findByText("no role: may not run commands")).toBeInTheDocument();
  });
});
