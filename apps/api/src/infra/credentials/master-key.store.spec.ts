import { MasterKeyStore } from "./master-key.store";

const execFileMock = jest.fn();
jest.mock("node:child_process", () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

describe("MasterKeyStore", () => {
  const originalEnv = process.env.TRACE_MASTER_KEY;
  const originalPlatform = process.platform;

  afterEach(() => {
    process.env.TRACE_MASTER_KEY = originalEnv;
    Object.defineProperty(process, "platform", { value: originalPlatform });
    execFileMock.mockReset();
  });

  it("uses TRACE_MASTER_KEY when set, without touching the Keychain", async () => {
    process.env.TRACE_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");

    const store = new MasterKeyStore();
    const key = await store.getKey();

    expect(key).toHaveLength(32);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("rejects a TRACE_MASTER_KEY override that is not 32 bytes", async () => {
    process.env.TRACE_MASTER_KEY = Buffer.alloc(16, 1).toString("base64");

    const store = new MasterKeyStore();

    await expect(store.getKey()).rejects.toThrow(/32 bytes/);
  });

  it("reads an existing key from the Keychain on macOS", async () => {
    delete process.env.TRACE_MASTER_KEY;
    Object.defineProperty(process, "platform", { value: "darwin" });
    const existingKey = Buffer.alloc(32, 9).toString("base64");
    execFileMock.mockImplementation((_cmd: string, _args: string[], callback: (err: Error | null, result?: { stdout: string; stderr: string }) => void) => {
      callback(null, { stdout: `${existingKey}\n`, stderr: "" });
    });

    const store = new MasterKeyStore();
    const key = await store.getKey();

    expect(key.toString("base64")).toBe(existingKey);
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0][1]).toContain("find-generic-password");
  });

  it("generates and stores a new key when none exists yet", async () => {
    delete process.env.TRACE_MASTER_KEY;
    Object.defineProperty(process, "platform", { value: "darwin" });
    execFileMock.mockImplementation(
      (_cmd: string, args: string[], callback: (err: Error | null, result?: { stdout: string; stderr: string }) => void) => {
        if (args.includes("find-generic-password")) {
          callback(new Error("not found"));
        } else {
          callback(null, { stdout: "", stderr: "" });
        }
      },
    );

    const store = new MasterKeyStore();
    const key = await store.getKey();

    expect(key).toHaveLength(32);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(execFileMock.mock.calls[1][1]).toContain("add-generic-password");
  });

  it("throws on a non-macOS platform with no override set", async () => {
    delete process.env.TRACE_MASTER_KEY;
    Object.defineProperty(process, "platform", { value: "linux" });

    const store = new MasterKeyStore();

    await expect(store.getKey()).rejects.toThrow(/TRACE_MASTER_KEY/);
  });

  describe("TRACE_MASTER_KEY_FILE — the key as a secret file (containers, servers)", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs") as typeof import("node:fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const os = require("node:os") as typeof import("node:os");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require("node:path") as typeof import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-key-"));
    const keyText = Buffer.alloc(32, 9).toString("base64");
    const write = (name: string, content: string, mode: number) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, content);
      fs.chmodSync(file, mode);
      return file;
    };

    afterEach(() => {
      delete process.env.TRACE_MASTER_KEY_FILE;
    });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("loads the key from a private file, in preference to the env override, without touching the Keychain", async () => {
      process.env.TRACE_MASTER_KEY_FILE = write("good", `${keyText}\n`, 0o600);
      process.env.TRACE_MASTER_KEY = Buffer.alloc(32, 1).toString("base64");

      const key = await new MasterKeyStore().getKey();

      expect(key.equals(Buffer.alloc(32, 9))).toBe(true);
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it.each([
      ["readable by everyone", 0o644, /readable by everyone/],
      ["writable by group", 0o660, /writable by group or others/],
      ["writable by others", 0o602, /writable by group or others/],
    ])("refuses a key file that is %s", async (_what, mode, message) => {
      process.env.TRACE_MASTER_KEY_FILE = write(`loose-${mode}`, keyText, mode);
      await expect(new MasterKeyStore().getKey()).rejects.toThrow(message);
    });

    it("refuses a symlink, a directory, a missing file, an empty file, and anything that is not base64 or not 32 bytes", async () => {
      const real = write("real", keyText, 0o600);
      fs.symlinkSync(real, path.join(dir, "link"));
      for (const [file, message] of [
        [path.join(dir, "link"), /regular file/],
        [dir, /regular file/],
        [path.join(dir, "missing"), /does not exist/],
        [write("empty", "", 0o600), /does not look like a key file/],
        [write("garbage", "not base64 !!", 0o600), /must contain base64/],
        [write("short", Buffer.alloc(16).toString("base64"), 0o600), /exactly 32 bytes/],
      ] as const) {
        process.env.TRACE_MASTER_KEY_FILE = file;
        await expect(new MasterKeyStore().getKey()).rejects.toThrow(message);
      }
    });

    it("never puts the key in an error message", async () => {
      process.env.TRACE_MASTER_KEY_FILE = write("leaky", keyText, 0o644);
      await expect(new MasterKeyStore().getKey()).rejects.not.toThrow(new RegExp(keyText.slice(0, 12)));
    });
  });
});
