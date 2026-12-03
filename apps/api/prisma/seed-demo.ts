import { PrismaClient, type Prisma } from "@prisma/client";
import { classify } from "../src/infra/identity/classifier";
import { DEMO_DEVICES } from "./demo-network";

/**
 * A demonstration environment: a small invented network, for looking at
 * TRACE without pointing it at a real one, and for the browser tests.
 *
 * Nothing here describes a real installation. The addresses are from
 * 192.0.2.0/24, which is reserved for documentation (RFC 5737) and is
 * never routed, so nothing TRACE does to these devices can reach a real
 * machine.
 *
 * What each device "is" is not written here. Only what discovery would
 * have observed is — and the same classifier the product uses decides
 * the rest. If the demonstration shows a wrong conclusion, the classifier
 * is wrong, not this file.
 *
 * No device is signed in to and no credential is stored: this is the
 * state a network is in straight after it has been discovered — with
 * one addition. Which guests run on the hypervisor is something only its
 * own inventory can say, and nothing has signed in to it; so that the
 * topology has something to draw, the relation is recorded here as
 * *inferred*, and is drawn dashed, as anything not read from a system
 * that knows always is.
 *
 * Safe to run again: every write is an upsert keyed by (environment, name).
 */
const prisma = new PrismaClient();

async function main() {
  // Every environment belongs to an organization: the one first-run setup made, or — seeding before
  // anyone has signed up — a "Home" organization that the first account will own.
  const organization =
    (await prisma.organization.findFirst({ where: { members: { some: {} } }, orderBy: { createdAt: "asc" } })) ??
    (await prisma.organization.upsert({ where: { slug: "home" }, create: { name: "Home", slug: "home" }, update: {} }));

  const environment = await prisma.infraEnvironment.upsert({
    where: { slug: "demo-lab" },
    create: { slug: "demo-lab", name: "Demo Lab", description: "An invented network on documentation addresses. Nothing here is real.", organizationId: organization.id },
    update: {},
  });

  const ids = new Map<string, string>();
  const now = new Date();
  for (const demo of DEMO_DEVICES) {
    const classification = classify(demo.observed);
    const category = demo.setByPerson?.category ?? classification.category;
    const data = {
      category,
      ipAddresses: [demo.address],
      macAddresses: demo.observed.filter((o) => o.kind === "hardware-address").map((o) => o.value.toLowerCase()),
      managementProtocols: demo.protocols ?? [],
      onlineState: demo.online,
      lastContactAt: demo.online === "ONLINE" ? now : null,
      tags: ["demo"],
      discoverySource: "demonstration",
      classification: classification as unknown as Prisma.InputJsonValue,
      identifiedAt: now,
      confirmedFields: demo.setByPerson ? ["category"] : [],
      manufacturer: classification.manufacturer && classification.manufacturer.confidence >= 60 ? classification.manufacturer.value : null,
      model: classification.model && classification.model.confidence >= 60 ? classification.model.value : null,
      operatingSystem: classification.operatingSystem && classification.operatingSystem.confidence >= 60 ? classification.operatingSystem.value : null,
      parentDeviceId: demo.parent ? (ids.get(demo.parent) ?? null) : null,
    };
    const device = await prisma.infraDevice.upsert({
      where: { environmentId_name: { environmentId: environment.id, name: demo.name } },
      create: { environmentId: environment.id, name: demo.name, ...data },
      update: data,
    });
    ids.set(demo.name, device.id);
    for (const observation of demo.observed) {
      await prisma.infraDeviceEvidence.upsert({
        where: { deviceId_source_kind_value: { deviceId: device.id, source: observation.source, kind: observation.kind, value: observation.value } },
        create: { environmentId: environment.id, deviceId: device.id, source: observation.source, kind: observation.kind, value: observation.value, detail: observation.detail ?? null },
        update: { lastSeenAt: now, detail: observation.detail ?? null },
      });
    }
    console.log(`${demo.name.padEnd(16)} ${String(classification.confidence).padStart(3)}  ${classification.label}${demo.setByPerson ? `  (a person set: ${category})` : ""}`);
  }
  for (const demo of DEMO_DEVICES) {
    const from = demo.parent ? ids.get(demo.parent) : undefined;
    const to = ids.get(demo.name);
    if (!from || !to) continue;
    await prisma.infraRelationship.upsert({
      where: { fromDeviceId_toDeviceId_type: { fromDeviceId: from, toDeviceId: to, type: "HOSTS" } },
      create: { environmentId: environment.id, fromDeviceId: from, toDeviceId: to, type: "HOSTS", kind: "INFERRED", notes: "Demonstration data: not read from the hypervisor." },
      update: {},
    });
  }
  // What hangs off what, as a person would draw it on the map. Discovery does not establish these,
  // so they are recorded as drawn by hand — never as something TRACE observed.
  for (const demo of DEMO_DEVICES) {
    const from = demo.uplink ? ids.get(demo.uplink) : undefined;
    const to = ids.get(demo.name);
    if (!from || !to) continue;
    await prisma.infraRelationship.upsert({
      where: { fromDeviceId_toDeviceId_type: { fromDeviceId: from, toDeviceId: to, type: "CONNECTED_TO" } },
      create: { environmentId: environment.id, fromDeviceId: from, toDeviceId: to, type: "CONNECTED_TO", kind: "MANUAL", createdBy: "system:demo", notes: "Demonstration data: drawn by hand, as a person would." },
      update: {},
    });
  }
  console.log(`Demo Lab: ${DEMO_DEVICES.length} devices in organization "${organization.name}".`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
