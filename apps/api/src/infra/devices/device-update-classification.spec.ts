import { AiActionClassification } from "@prisma/client";
import { ROUTING_FIELDS, classifyDeviceUpdate } from "./device-update-classification";

describe("classifyDeviceUpdate", () => {
  it("treats a cosmetic edit as administrative", () => {
    expect(classifyDeviceUpdate({ name: "new-name", category: "SERVER", tags: ["rack-2"] })).toBe(AiActionClassification.ADMINISTRATIVE);
    expect(classifyDeviceUpdate({})).toBe(AiActionClassification.ADMINISTRATIVE);
  });

  it.each(ROUTING_FIELDS.map((field) => [field]))("treats an edit to %s as destructive: it changes where commands and credentials go", (field) => {
    expect(classifyDeviceUpdate({ [field]: field === "managementPort" ? 2222 : ["x"] })).toBe(AiActionClassification.DESTRUCTIVE);
  });

  it("ignores a routing field that is present but undefined (an unset optional DTO property)", () => {
    expect(classifyDeviceUpdate({ name: "n", ipAddresses: undefined })).toBe(AiActionClassification.ADMINISTRATIVE);
  });
});
