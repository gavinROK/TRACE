import { randomBytes } from "node:crypto";
import { expect, request, test, type Browser, type Page } from "@playwright/test";

/**
 * One walk through the application, as its first owner and then as
 * someone they invite. The steps depend on each other and run in order.
 *
 * Passwords are made up for the run and exist nowhere else.
 */
const API = "http://localhost:4210";
const OWNER = { email: "owner@example.test", password: `Demo-${randomBytes(12).toString("base64url")}` };
const VIEWER = { email: "viewer@example.test", password: `Demo-${randomBytes(12).toString("base64url")}` };
const SHOTS = "test-results/app";

test.describe.configure({ mode: "serial" });

let owner: Page;
let inviteLink = "";
const pageErrors: string[] = [];

async function open(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  return page;
}

/** A picture of the page as it is, without the framework's development badge. */
async function shot(page: Page, name: string) {
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  // Transitions are taken to their end, so a picture never catches a tab or a hover half-way.
  await page.screenshot({ path: `${SHOTS}/${name}.png`, animations: "disabled" });
}

const main = (page: Page) => page.getByRole("navigation", { name: "Main" });
// By the start of the name: "Attention" carries a count of what is waiting after it.
const go = (page: Page, name: string) => main(page).getByRole("button", { name: new RegExp(`^${name}`) }).click();
const row = (page: Page, device: string) => page.getByRole("row", { name: `Open ${device}` });
/** Device cards on the map, and the one for a device by name. */
const cards = (page: Page) => page.locator(".react-flow__node-infraDevice");
const card = (page: Page, device: string) => cards(page).filter({ has: page.getByText(device, { exact: true }) });

/** A request made by the page itself, with the page's own session — to see what the server says, not what the interface offers. */
async function asPage(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  return page.evaluate(
    async ([base, verb, route, payload]) => {
      const response = await fetch(`${base}${route}`, { method: verb as string, credentials: "include", headers: { "Content-Type": "application/json" }, body: payload ? JSON.stringify(payload) : undefined });
      return { status: response.status, json: await response.json().catch(() => null) };
    },
    [API, method, path, body] as const,
  );
}

test.beforeAll(async ({ browser }) => {
  owner = await open(browser);
});

test("first run creates the account that owns the installation", async () => {
  await owner.goto("/");
  await expect(owner.getByRole("heading", { name: "Set up TRACE" })).toBeVisible();
  await shot(owner, "01-first-run");
  await owner.getByLabel("Email").fill(OWNER.email);
  await owner.getByLabel(/^Password/).fill(OWNER.password);
  await owner.getByRole("button", { name: "Create account" }).click();
  await expect(main(owner)).toBeVisible();
  await expect(owner.getByRole("button", { name: /Environment: Demo Lab/ })).toContainText("Admin · 9 devices");
});

test("the overview says what is here and what needs someone", async () => {
  await expect(owner.getByRole("heading", { name: "Overview" })).toBeVisible();
  const summary = owner.getByLabel("Summary");
  await expect(summary).toContainText("Devices");
  await expect(summary).toContainText("9");
  await expect(summary).toContainText("0 of 9");
  await expect(owner.getByText("Needs attention")).toBeVisible();
  await shot(owner, "02-overview");
});

test("the infrastructure list says what each device is, and how sure TRACE is", async () => {
  await go(owner, "Infrastructure");
  await expect(owner.getByRole("table", { name: "Devices" }).getByRole("row")).toHaveCount(10);
  // A server that shares storage is a server; the appliance that says it is a NAS is a NAS.
  await expect(row(owner, "tank")).toContainText("Server (Ubuntu)");
  await expect(row(owner, "tank")).toContainText("Uncertain");
  await expect(row(owner, "diskstation")).toContainText("Synology NAS");
  await expect(row(owner, "diskstation")).not.toContainText(/Uncertain|Likely/);
  // What a person set is shown as theirs.
  await expect(row(owner, "core-switch")).toContainText("Switch");
  await expect(row(owner, "core-switch")).toContainText("Confirmed");
  // Nothing identifies it, and the list does not pretend otherwise.
  await expect(row(owner, "192.0.2.57")).toContainText("Unknown device");
  await shot(owner, "03-infrastructure");

  await owner.getByLabel("Search devices").fill("synology");
  await expect(owner.getByText("1 shown")).toBeVisible();
  await owner.getByLabel("Search devices").fill("");
});

test("a device opens beside the list, by keyboard, with the evidence behind what it is", async () => {
  await row(owner, "tank").focus();
  await owner.keyboard.press("Enter");
  await expect(owner.getByRole("heading", { name: "tank", exact: true })).toBeVisible();
  await expect(owner.getByText("Shares storage over SMB, NFS")).toBeVisible();
  await owner.getByRole("button", { name: /observations? on record/ }).click();
  await expect(owner.getByText("What was seen from outside can be imitated")).toBeVisible();
  await shot(owner, "04-device");

  await owner.getByRole("tab", { name: "Access" }).click();
  await expect(owner.getByText("Management routes")).toBeVisible();
  await shot(owner, "05-device-access");

  await owner.getByRole("tab", { name: "Storage" }).click();
  await expect(owner.getByText(/Storage is read from the device itself|Read from the device on request/)).toBeVisible();
  await owner.getByRole("button", { name: "Close device" }).click();
  await expect(owner.getByRole("heading", { name: "tank", exact: true })).toBeHidden();
});

test("attention, topology and activity each open", async () => {
  await go(owner, "Attention");
  await expect(owner.getByRole("heading", { name: "Attention" })).toBeVisible();
  // What a person said a device is shows as theirs here too, not as TRACE's own (empty) reading.
  await expect(owner.getByText("Switch (set by a person)")).toBeVisible();
  await shot(owner, "06-attention");

  await go(owner, "Topology");
  await expect(owner.getByRole("heading", { name: "Topology" })).toBeVisible();
  // One card per device. The boxes and headings around them are part of the picture, not devices.
  await expect(cards(owner)).toHaveCount(9);
  // Two guests on one hypervisor, marked as inferred because nothing read them from the hypervisor —
  // and five connections the demonstration draws by hand, as a person would.
  await expect(owner.locator(".react-flow__edge")).toHaveCount(7);
  await expect(owner.locator(".react-flow__edge-text").first()).toHaveText("hosts (inferred)");
  await expect(owner.getByText("9 of 9 devices · 7 connections (5 drawn by hand)")).toBeVisible();
  // Branches read left to right: the gateway, what hangs off it, what hangs off that.
  const left = async (name: string) => (await card(owner, name).boundingBox())!.x;
  expect(await left("gateway")).toBeLessThan(await left("core-switch"));
  expect(await left("core-switch")).toBeLessThan(await left("pve1"));
  expect(await left("pve1")).toBeLessThan(await left("web-1"));
  // The one device nobody connected to anything is in its network's box, not in a branch.
  await expect(owner.locator(".react-flow__node-mapGroup")).toHaveCount(1);
  await expect(owner.locator(".react-flow__node-mapGroup")).toContainText("1 device");
  await shot(owner, "07-topology");

  await go(owner, "Activity");
  await expect(owner.getByRole("heading", { name: "Activity" })).toBeVisible();
  await shot(owner, "08-activity");
});

test("the map is arranged by hand: a branch folds, a device stays where it is put, a connection is drawn and taken back", async () => {
  const [{ id }] = (await asPage(owner, "GET", "/infra/environments")).json as { id: string }[];
  const kept = async () => ((await asPage(owner, "GET", `/infra/environments/${id}/topology`)).json as { layout: { positions: Record<string, unknown> }; edges: { kind: string }[] });
  await go(owner, "Topology");

  // Folding a branch away hides everything under it, at every level; nothing about the network changes.
  await owner.getByRole("button", { name: "Hide what is under core-switch" }).click();
  await expect(cards(owner)).toHaveCount(3);
  await owner.getByRole("button", { name: "Show the 6 devices under core-switch" }).click();
  await expect(cards(owner)).toHaveCount(9);

  // A device dragged somewhere stays there: the place is kept by the server, not by this browser.
  expect((await kept()).layout.positions).toEqual({});
  const stray = (await card(owner, "192.0.2.57").boundingBox())!;
  await owner.mouse.move(stray.x + 60, stray.y + stray.height / 2);
  await owner.mouse.down();
  await owner.mouse.move(stray.x + 260, stray.y - 80, { steps: 12 });
  await owner.mouse.up();
  await expect(owner.getByRole("button", { name: "Tidy up" })).toBeVisible();
  await expect.poll(async () => Object.keys((await kept()).layout.positions).length).toBe(1);
  const moved = (await card(owner, "192.0.2.57").boundingBox())!;
  expect(moved.x).toBeGreaterThan(stray.x + 150);
  await owner.reload();
  await go(owner, "Topology");
  await expect(owner.getByRole("button", { name: "Tidy up" })).toBeVisible();

  // Dragging the dot on one device onto another says the second hangs off the first.
  await card(owner, "core-switch").hover();
  const dot = (await card(owner, "core-switch").locator(".react-flow__handle.source").boundingBox())!;
  const target = (await card(owner, "192.0.2.57").boundingBox())!;
  await owner.mouse.move(dot.x + dot.width / 2, dot.y + dot.height / 2);
  await owner.mouse.down();
  await owner.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 15 });
  await owner.mouse.up();
  await expect(owner.locator(".react-flow__edge")).toHaveCount(8);
  await expect(owner.getByText("9 of 9 devices · 8 connections (6 drawn by hand)")).toBeVisible();
  // Everything is in a branch now, so there is no box of unconnected devices.
  await expect(owner.locator(".react-flow__node-mapGroup")).toHaveCount(0);
  expect((await kept()).edges.filter((edge) => edge.kind === "MANUAL")).toHaveLength(6);
  await shot(owner, "07b-topology-arranged");

  // The same connection cannot be drawn twice, and the server says so whatever the interface does.
  const nodes = ((await asPage(owner, "GET", `/infra/environments/${id}/topology`)).json as { nodes: { id: string; name: string }[] }).nodes;
  const idOf = (name: string) => nodes.find((node) => node.name === name)!.id;
  expect((await asPage(owner, "POST", `/infra/environments/${id}/topology/links`, { fromDeviceId: idOf("192.0.2.57"), toDeviceId: idOf("core-switch") })).status).toBe(409);
  expect((await asPage(owner, "POST", `/infra/environments/${id}/topology/links`, { fromDeviceId: idOf("web-1"), toDeviceId: idOf("gateway") })).status).toBe(409);

  // A line says what it is and where it came from. One TRACE recorded is not anyone's to remove.
  await owner.locator(".react-flow__edge-textwrapper").first().click();
  const selected = owner.getByRole("region", { name: "Selected connection" });
  await expect(selected).toContainText("concluded by TRACE, not confirmed");
  await expect(selected.getByRole("button", { name: "Remove connection" })).toHaveCount(0);
  await selected.getByRole("button", { name: "Close" }).click();

  // What a person drew can be taken back, here without dragging or aiming at a line.
  await owner.getByRole("button", { name: "Connect devices" }).click();
  const dialog = owner.getByRole("dialog", { name: "Connect devices" });
  await expect(dialog.getByRole("list", { name: "Connections drawn by hand" }).getByRole("listitem")).toHaveCount(6);
  await dialog.getByRole("button", { name: "Remove the connection between core-switch and 192.0.2.57" }).click();
  await expect(dialog.getByRole("list", { name: "Connections drawn by hand" }).getByRole("listitem")).toHaveCount(5);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(owner.locator(".react-flow__edge")).toHaveCount(7);

  // Tidying up forgets where things were put, after asking.
  await owner.getByRole("button", { name: "Tidy up" }).click();
  await owner.getByRole("dialog", { name: "Tidy up the map?" }).getByRole("button", { name: "Tidy up" }).click();
  await expect(owner.getByRole("button", { name: "Tidy up" })).toHaveCount(0);
  expect((await kept()).layout.positions).toEqual({});
});

test("the owner invites someone to look, and nothing more", async () => {
  await go(owner, "Settings");
  await owner.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "People and access" }).click();
  await expect(owner.getByRole("table", { name: "People" })).toContainText(OWNER.email);
  await owner.getByRole("button", { name: "Invite someone" }).click();
  const dialog = owner.getByRole("dialog");
  await dialog.getByLabel("Email").fill(VIEWER.email);
  await dialog.getByLabel("Demo Lab").selectOption("VIEWER");
  await dialog.getByRole("button", { name: "Create invitation" }).click();
  inviteLink = await owner.getByLabel("Invitation link").inputValue();
  const link = new URL(inviteLink);
  expect(link.pathname).toBe("/invite");
  expect(link.search).toBe("");
  expect(link.hash.length).toBeGreaterThan(20);
  await owner.getByRole("button", { name: "Done" }).click();
  await expect(owner.getByText("Invitations not yet accepted")).toBeVisible();
  await shot(owner, "09-people");
});

test("the invited person chooses their own password and gets a read-only interface — enforced by the server", async ({ browser }) => {
  const viewer = await open(browser);
  await viewer.goto(inviteLink);
  await expect(viewer.getByRole("heading", { name: "Join Home" })).toBeVisible();
  // The token left the address bar as soon as it was read.
  expect(new URL(viewer.url()).hash).toBe("");
  await viewer.getByLabel(/^Password/).fill(VIEWER.password);
  await viewer.getByRole("button", { name: "Create my account" }).click();

  // Accepting signs them in. Signing out and back in shows the password they chose is the one that works.
  await expect(viewer.getByRole("button", { name: /Environment: Demo Lab/ })).toContainText("Viewer · 9 devices");
  // The page they came through is not kept with their password still in it.
  await expect(viewer.locator('input[type="password"]')).toHaveCount(0);
  await viewer.getByRole("button", { name: "Sign out" }).click();
  await expect(viewer.getByRole("heading", { name: "Sign in to TRACE" })).toBeVisible();
  await viewer.getByLabel("Email").fill(VIEWER.email);
  await viewer.getByLabel("Password").fill(VIEWER.password);
  await viewer.getByRole("button", { name: "Sign in" }).click();
  await expect(viewer.getByRole("button", { name: /Environment: Demo Lab/ })).toContainText("Viewer · 9 devices");

  // What the interface offers a viewer.
  await expect(main(viewer).getByRole("button", { name: "Terminal" })).toHaveCount(0);
  await go(viewer, "Infrastructure");
  await expect(row(viewer, "tank")).toBeVisible();
  await expect(viewer.getByRole("button", { name: "Add device" })).toHaveCount(0);
  await expect(viewer.getByRole("button", { name: "Discover" })).toHaveCount(0);
  // The map can be read and folded, not rearranged: nothing to drag, nothing to connect.
  await go(viewer, "Topology");
  await expect(cards(viewer)).toHaveCount(9);
  await expect(viewer.getByRole("button", { name: "Connect devices" })).toHaveCount(0);
  await expect(viewer.locator(".react-flow__node-infraDevice.draggable")).toHaveCount(0);
  await expect(viewer.locator(".react-flow__handle.source.connectable")).toHaveCount(0);
  await go(viewer, "Settings");
  await expect(viewer.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "People and access" })).toHaveCount(0);
  await shot(viewer, "10-viewer");

  // What the server allows a viewer, whatever the interface shows.
  const environments = (await asPage(viewer, "GET", "/infra/environments")).json as { id: string; organizationId: string }[];
  expect(environments).toHaveLength(1);
  const { id, organizationId } = environments[0];
  expect((await asPage(viewer, "GET", `/infra/environments/${id}/devices`)).status).toBe(200);
  expect((await asPage(viewer, "POST", `/infra/environments/${id}/devices`, { name: "intruder", category: "SERVER" })).status).toBe(403);
  expect((await asPage(viewer, "POST", `/infra/environments/${id}/discovery/scan`, {})).status).toBe(403);
  expect((await asPage(viewer, "GET", `/infra/environments/${id}/audit-log`)).status).toBe(403);
  const map = (await asPage(viewer, "GET", `/infra/environments/${id}/topology`)).json as { nodes: { id: string }[]; edges: { id: string; kind: string }[] };
  expect((await asPage(viewer, "POST", `/infra/environments/${id}/topology/links`, { fromDeviceId: map.nodes[0].id, toDeviceId: map.nodes[1].id })).status).toBe(403);
  expect((await asPage(viewer, "PATCH", `/infra/environments/${id}/topology/layout`, { positions: { [map.nodes[0].id]: { x: 1, y: 1 } } })).status).toBe(403);
  expect((await asPage(viewer, "DELETE", `/infra/environments/${id}/topology/links/${map.edges.find((edge) => edge.kind === "MANUAL")!.id}`)).status).toBe(403);
  expect((await asPage(viewer, "GET", `/infra/organizations/${organizationId}/members`)).status).toBe(403);
  expect((await asPage(viewer, "POST", `/infra/organizations/${organizationId}/invites`, { email: "friend@example.test", role: "OWNER" })).status).toBe(403);
  await viewer.context().close();
});

test("a program gets its own token, shown once, that can read and cannot change anything", async () => {
  await owner.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "API clients" }).click();
  await owner.getByRole("button", { name: "New client" }).click();
  const dialog = owner.getByRole("dialog");
  await dialog.getByLabel(/^Name/).fill("Browser test");
  await dialog.getByLabel("Demo Lab").check();
  await dialog.getByRole("button", { name: "Create client" }).click();
  const token = await owner.getByLabel("API client token").inputValue();
  expect(token).toMatch(/^trace_[A-Za-z0-9_-]{40,}$/);

  // The token is what a program would present: it reads, and is refused when it tries to change something.
  const program = await request.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
  const environments = await program.get("/infra/environments");
  expect(environments.status()).toBe(200);
  const [{ id }] = (await environments.json()) as { id: string }[];
  expect((await program.get(`/infra/environments/${id}/devices`)).status()).toBe(200);
  expect((await program.post(`/infra/environments/${id}/devices`, { data: { name: "intruder", category: "SERVER" } })).status()).toBe(403);
  await program.dispose();

  await owner.getByRole("button", { name: "I have copied it" }).click();
  await expect(owner.getByRole("dialog")).toHaveCount(0);
  await expect(owner.getByRole("table", { name: "API clients" })).toContainText("Browser test");
  expect(await owner.content()).not.toContain(token);
  await shot(owner, "11-api-clients");
});

test("signing out ends the session, and a wrong password says only that it did not match", async () => {
  await owner.getByRole("button", { name: "Sign out" }).click();
  await expect(owner.getByRole("heading", { name: "Sign in to TRACE" })).toBeVisible();
  expect((await asPage(owner, "GET", "/infra/environments")).status).toBe(401);

  // The form is usable from the keyboard alone, in the order it reads.
  await owner.getByLabel("Email").focus();
  await owner.keyboard.type(OWNER.email);
  await owner.keyboard.press("Tab");
  await owner.keyboard.type("not-the-password");
  await owner.keyboard.press("Enter");
  await expect(owner.getByRole("alert")).toBeVisible();
  await expect(owner.getByRole("alert")).not.toContainText(/no such|unknown user|not found/i);
  await shot(owner, "12-sign-in");
});

test("nothing in the page threw while all of that happened", () => {
  expect(pageErrors).toEqual([]);
});
