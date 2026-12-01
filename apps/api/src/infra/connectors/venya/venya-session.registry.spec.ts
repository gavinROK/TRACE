import { VenyaClient, VenyaSessionExpiredError, type VenyaClientOptions } from "./venya-client";
import { VenyaSessionRegistry, type VenyaConnection } from "./venya-session.registry";

/** A stand-in client whose token the test can rotate, with the hooks the
 * registry handed it exposed so a test can play venya's part. */
interface FakeClient {
  token: string;
  options: VenyaClientOptions;
  getAccessToken(): string;
  adoptToken: jest.Mock;
  /** venya renewed the session: new token, old one dead. */
  rotate(next: string): void;
}

class TestRegistry extends VenyaSessionRegistry {
  created: FakeClient[] = [];
  delays = [0, 0, 0];
  protected override createClient(options: VenyaClientOptions): VenyaClient {
    const fake: FakeClient = {
      token: options.accessToken,
      options,
      getAccessToken: () => fake.token,
      adoptToken: jest.fn((token: string) => {
        fake.token = token;
      }),
      rotate: (next: string) => {
        fake.token = next;
        options.onTokenRotated?.(next, "previous");
      },
    };
    this.created.push(fake);
    return fake as unknown as VenyaClient;
  }
  protected override retryDelaysMs(): number[] {
    return this.delays;
  }
}

const stored = (accessToken: string, credentialId = "cred-1"): VenyaConnection => ({ serverUrl: "https://core", accessToken, credentialId });
const unstored = (accessToken: string, overrides: Partial<VenyaConnection> = {}): VenyaConnection => ({ serverUrl: "https://core", accessToken, ...overrides });

describe("VenyaSessionRegistry", () => {
  const credentials = { updatePayloadField: jest.fn(), readPayloadField: jest.fn() };
  let registry: TestRegistry;

  beforeEach(() => {
    jest.resetAllMocks();
    credentials.updatePayloadField.mockResolvedValue(true);
    registry = new TestRegistry(credentials as never);
  });

  describe("a stored session is its credential row", () => {
    it("hands every caller the same client for the same row", () => {
      expect(registry.clientFor(stored("tok1"))).toBe(registry.clientFor(stored("tok1")));
      expect(registry.created).toHaveLength(1);
    });

    it("keeps different rows apart, even with the same token", () => {
      expect(registry.clientFor(stored("tok1", "cred-1"))).not.toBe(registry.clientFor(stored("tok1", "cred-2")));
    });

    it("after a renewal, writes the client's current token into that row — by row id", async () => {
      registry.clientFor(stored("tok1"));
      registry.created[0].rotate("tok2");
      await registry.flush();

      expect(credentials.updatePayloadField).toHaveBeenCalledTimes(1);
      expect(credentials.updatePayloadField).toHaveBeenCalledWith("cred-1", "accessToken", "tok2");
    });

    it("serves a caller still holding the superseded token, and one holding the new one, from the same live client", async () => {
      const client = registry.clientFor(stored("tok1"));
      registry.created[0].rotate("tok2");
      await registry.flush();

      expect(registry.clientFor(stored("tok1"))).toBe(client);
      expect(registry.clientFor(stored("tok2"))).toBe(client);
      expect(registry.created[0].adoptToken).not.toHaveBeenCalled();
    });

    it("writes only the latest token when renewals pile up", async () => {
      registry.clientFor(stored("tok1"));
      registry.created[0].rotate("tok2");
      registry.created[0].rotate("tok3");
      await registry.flush();

      expect(credentials.updatePayloadField.mock.calls.map((call) => call[2])).toEqual(["tok3"]);
    });
  });

  describe("a write that fails does not strand the row", () => {
    it("retries, and the retry writes whatever the token is by then", async () => {
      credentials.updatePayloadField.mockRejectedValueOnce(new Error("db down")).mockResolvedValue(true);
      registry.clientFor(stored("tok1"));
      registry.created[0].rotate("tok2");
      await registry.flush();

      expect(credentials.updatePayloadField).toHaveBeenCalledTimes(2);
      expect(credentials.updatePayloadField).toHaveBeenLastCalledWith("cred-1", "accessToken", "tok2");
    });

    it("if every attempt fails, the very next use of the session repairs the row — no restart, no later rotation needed", async () => {
      credentials.updatePayloadField.mockRejectedValue(new Error("db down"));
      const client = registry.clientFor(stored("tok1"));
      registry.created[0].rotate("tok2");
      await registry.flush();
      expect(credentials.updatePayloadField).toHaveBeenCalledTimes(3);

      credentials.updatePayloadField.mockReset().mockResolvedValue(true);
      // The caller reads the (stale) row and asks for the session again.
      expect(registry.clientFor(stored("tok1"))).toBe(client);
      await registry.flush();

      expect(credentials.updatePayloadField).toHaveBeenCalledWith("cred-1", "accessToken", "tok2");
    });

    it("three renewals after a failed write, the stale row still maps to the live session — it is never mistaken for an expired one", async () => {
      credentials.updatePayloadField.mockRejectedValue(new Error("db down"));
      const client = registry.clientFor(stored("tok1"));
      for (const next of ["tok2", "tok3", "tok4", "tok5"]) registry.created[0].rotate(next);
      await registry.flush();

      expect(registry.clientFor(stored("tok1"))).toBe(client);
      expect(registry.created).toHaveLength(1);
    });

    it("stops and lets go of the session when its row no longer exists (venya was disconnected)", async () => {
      credentials.updatePayloadField.mockResolvedValue(false);
      const client = registry.clientFor(stored("tok1"));
      registry.created[0].rotate("tok2");
      await registry.flush();

      expect(credentials.updatePayloadField).toHaveBeenCalledTimes(1);
      expect(registry.clientFor(stored("tok2"))).not.toBe(client);
    });

    it("never puts a token in the log line about a failed write", async () => {
      const logged: string[] = [];
      const spy = jest.spyOn((registry as unknown as { logger: { error: (message: string) => void } }).logger, "error").mockImplementation((message: string) => {
        logged.push(message);
      });
      credentials.updatePayloadField.mockRejectedValue(new Error("db down"));
      registry.clientFor(stored("secret-token-1"));
      registry.created[0].rotate("secret-token-2");
      await registry.flush();

      expect(logged).toHaveLength(1);
      expect(logged[0]).not.toMatch(/secret-token/);
      spy.mockRestore();
    });
  });

  describe("another holder of the same stored session (a second TRACE process)", () => {
    it("follows a token in the row that this process never issued", () => {
      registry.clientFor(stored("tok1"));

      registry.clientFor(stored("renewed-by-the-other-process"));

      expect(registry.created).toHaveLength(1);
      expect(registry.created[0].adoptToken).toHaveBeenCalledWith("renewed-by-the-other-process");
    });

    it("before a session is declared over, offers the client a newer token from the row — but never one it already held", async () => {
      registry.clientFor(stored("tok1"));
      registry.created[0].rotate("tok2");
      await registry.flush();
      const recover = registry.created[0].options.recoverToken as (dead: string) => Promise<string | undefined>;

      credentials.readPayloadField.mockResolvedValue("tok1"); // stale: this process held it
      expect(await recover("tok2")).toBeUndefined();

      credentials.readPayloadField.mockResolvedValue("tok9"); // someone else renewed
      expect(await recover("tok2")).toBe("tok9");
      expect(credentials.readPayloadField).toHaveBeenCalledWith("cred-1", "accessToken");
    });
  });

  describe("a session that is not stored yet (being verified during connect)", () => {
    it("is identified by core, CA and token — the same core is one session however its URL is spelled", () => {
      const a = registry.clientFor(unstored("tok1", { serverUrl: "https://Core.lan:443/" }));

      expect(registry.clientFor(unstored("tok1", { serverUrl: "https://core.lan" }))).toBe(a);
      expect(registry.clientFor(unstored("tok1", { serverUrl: "https://other.lan" }))).not.toBe(a);
      expect(registry.clientFor(unstored("other-token", { serverUrl: "https://core.lan" }))).not.toBe(a);
    });

    it("builds a new client when the CA path changes — the first one's transport is bound to the CA it was built with", () => {
      const wrongCa = registry.clientFor(unstored("tok1", { caCertPath: "/wrong/ca.pem" }));
      const rightCa = registry.clientFor(unstored("tok1", { caCertPath: "/right/ca.pem" }));

      expect(rightCa).not.toBe(wrongCa);
      expect(registry.created.map((client) => client.options.caCertPath)).toEqual(["/wrong/ca.pem", "/right/ca.pem"]);
    });

    it("writes nothing while unstored, then becomes the row's session — and brings the row up to date if venya renewed it in between", async () => {
      const connection = unstored("tok1");
      const client = registry.clientFor(connection);
      registry.created[0].rotate("tok2"); // renewed while the row was being written with tok1
      await registry.flush();
      expect(credentials.updatePayloadField).not.toHaveBeenCalled();

      registry.bind(connection, "cred-7", "tok1");
      await registry.flush();

      expect(credentials.updatePayloadField).toHaveBeenCalledWith("cred-7", "accessToken", "tok2");
      expect(registry.clientFor(stored("tok2", "cred-7"))).toBe(client);
      expect(registry.clientFor(stored("tok1", "cred-7"))).toBe(client);
    });

    it("needs no write when nothing changed between verifying and storing", async () => {
      const connection = unstored("tok1");
      registry.clientFor(connection);
      registry.bind(connection, "cred-7", "tok1");
      await registry.flush();

      expect(credentials.updatePayloadField).not.toHaveBeenCalled();
    });

    it("keeps abandoned attempts bounded without ever evicting a stored session", () => {
      const kept = registry.clientFor(stored("tok1"));
      const first = registry.clientFor(unstored("attempt-0"));
      for (let i = 1; i <= 40; i++) registry.clientFor(unstored(`attempt-${i}`));

      expect(registry.clientFor(stored("tok1"))).toBe(kept);
      expect(registry.clientFor(unstored("attempt-0"))).not.toBe(first); // evicted, rebuilt
    });
  });

  describe("expiry and disconnect", () => {
    it("remembers an ended session and refuses every token it ever held, without building a client", () => {
      registry.clientFor(stored("tok1"));
      registry.created[0].rotate("tok2");
      registry.created[0].options.onSessionExpired?.();

      expect(() => registry.clientFor(stored("tok2"))).toThrow(VenyaSessionExpiredError);
      expect(() => registry.clientFor(stored("tok1"))).toThrow(VenyaSessionExpiredError);
      expect(registry.created).toHaveLength(1);
    });

    it("accepts a token it has never seen for that row — a person re-authenticated, or another process renewed", () => {
      registry.clientFor(stored("tok1"));
      registry.created[0].options.onSessionExpired?.();

      expect(() => registry.clientFor(stored("fresh-token"))).not.toThrow();
      expect(registry.created).toHaveLength(2);
    });

    it("forgets a session on disconnect without marking its token dead", () => {
      const client = registry.clientFor(stored("tok1"));
      registry.forget({ credentialId: "cred-1" });

      const again = registry.clientFor(stored("tok1"));
      expect(again).not.toBe(client);
    });

    it("waits for pending writes on shutdown", async () => {
      let release: (value: boolean) => void = () => undefined;
      credentials.updatePayloadField.mockImplementation(() => new Promise<boolean>((resolve) => (release = resolve)));
      registry.clientFor(stored("tok1"));
      registry.created[0].rotate("tok2");

      let finished = false;
      const stopping = registry.onModuleDestroy().then(() => {
        finished = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(finished).toBe(false);
      release(true);
      await stopping;
      expect(finished).toBe(true);
    });
  });
});
