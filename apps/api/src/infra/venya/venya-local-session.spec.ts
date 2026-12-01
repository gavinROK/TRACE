import { VenyaLocalSessionError, VenyaLocalSessionReader, type VenyaLocalEnvironment } from "./venya-local-session";

class TestReader extends VenyaLocalSessionReader {
  constructor(private readonly fake: VenyaLocalEnvironment) {
    super();
  }
  protected override environment(): VenyaLocalEnvironment {
    return this.fake;
  }
}

const environment = (files: Record<string, string>, overrides: Partial<VenyaLocalEnvironment> = {}): VenyaLocalEnvironment => ({
  env: {},
  platform: "darwin",
  homedir: "/Users/op",
  fileExists: (path) => path in files,
  readFile: (path) => {
    if (!(path in files)) throw new Error("ENOENT");
    return files[path];
  },
  ...overrides,
});

const MAC_CONFIG = "/Users/op/Library/Application Support/venya/config.json";
const session = JSON.stringify({ server_url: "https://venya-core-1/", access_token: "secret-token" });

describe("VenyaLocalSessionReader", () => {
  it("reads the venya CLI's session from the macOS config directory", () => {
    const result = new TestReader(environment({ [MAC_CONFIG]: session })).read();

    expect(result).toEqual({ serverUrl: "https://venya-core-1/", accessToken: "secret-token", configPath: MAC_CONFIG });
  });

  it("prefers VENYA_CONFIG, then the platform directory, then ~/.config (venya-mcp's location)", () => {
    const files = {
      "/custom/venya.json": JSON.stringify({ server_url: "https://custom", access_token: "a" }),
      [MAC_CONFIG]: JSON.stringify({ server_url: "https://mac", access_token: "b" }),
      "/Users/op/.config/venya/config.json": JSON.stringify({ server_url: "https://dotconfig", access_token: "c" }),
    };

    expect(new TestReader(environment(files, { env: { VENYA_CONFIG: "/custom/venya.json" } })).read().serverUrl).toBe("https://custom");
    expect(new TestReader(environment(files)).read().serverUrl).toBe("https://mac");
    expect(new TestReader(environment({ "/home/op/.config/venya/config.json": files["/Users/op/.config/venya/config.json"] }, { platform: "linux", homedir: "/home/op" })).read().serverUrl).toBe("https://dotconfig");
  });

  it("finds the venya CA from VENYA_CA_CERT, then the documented ~/.config/venya-ca.crt; an explicit path wins", () => {
    const withEnvCa = environment({ [MAC_CONFIG]: session, "/etc/venya/ca.crt": "pem" }, { env: { VENYA_CA_CERT: "/etc/venya/ca.crt" } });
    expect(new TestReader(withEnvCa).read().caCertPath).toBe("/etc/venya/ca.crt");

    const withDocumentedCa = environment({ [MAC_CONFIG]: session, "/Users/op/.config/venya-ca.crt": "pem" });
    expect(new TestReader(withDocumentedCa).read().caCertPath).toBe("/Users/op/.config/venya-ca.crt");

    const withExplicitCa = environment({ [MAC_CONFIG]: session, "/Users/op/.config/venya-ca.crt": "pem", "/explicit/ca.pem": "pem" });
    expect(new TestReader(withExplicitCa).read({ caCertPath: "/explicit/ca.pem" }).caCertPath).toBe("/explicit/ca.pem");
    expect(new TestReader(environment({ [MAC_CONFIG]: session })).read().caCertPath).toBeUndefined();
  });

  describe("resolveCaCert", () => {
    const files = { "/Users/op/certs/lab-ca.pem": "pem", "/Users/op/.config/venya-ca.crt": "pem" };

    it("expands ~/ to the home of the account TRACE runs as", () => {
      expect(new TestReader(environment(files)).resolveCaCert("~/certs/lab-ca.pem")).toBe("/Users/op/certs/lab-ca.pem");
      expect(new TestReader(environment(files)).resolveCaCert("  /Users/op/certs/lab-ca.pem  ")).toBe("/Users/op/certs/lab-ca.pem");
    });

    it("refuses an explicit path that isn't there, or isn't absolute — never silently falling back to a different CA", () => {
      expect(() => new TestReader(environment(files)).resolveCaCert("/Users/op/certs/typo.pem")).toThrow(/No CA certificate file was found/);
      expect(() => new TestReader(environment(files)).resolveCaCert("certs/lab-ca.pem")).toThrow(/absolute path/);
      expect(() => new TestReader(environment(files)).resolveCaCert("/Users/op/certs/lab-ca.pem\0.txt")).toThrow(VenyaLocalSessionError);
    });

    it("accepts only something that looks like a certificate file — not a pipe, a device, or an empty file", () => {
      const pipeLike = environment(files, { isCertificateFile: (path) => path !== "/Users/op/certs/lab-ca.pem" });

      expect(() => new TestReader(pipeLike).resolveCaCert("/Users/op/certs/lab-ca.pem")).toThrow(/No CA certificate file was found/);
      expect(new TestReader(pipeLike).resolveCaCert()).toBe("/Users/op/.config/venya-ca.crt");
    });

    it("trims a token the CLI saved with stray whitespace", () => {
      const padded = JSON.stringify({ server_url: "https://core", access_token: "  tok-abc\n" });
      expect(new TestReader(environment({ [MAC_CONFIG]: padded })).read().accessToken).toBe("tok-abc");
    });

    it("with nothing given, looks where venya's own tools look; finding nothing means system trust", () => {
      expect(new TestReader(environment(files)).resolveCaCert()).toBe("/Users/op/.config/venya-ca.crt");
      expect(new TestReader(environment(files)).resolveCaCert("   ")).toBe("/Users/op/.config/venya-ca.crt");
      expect(new TestReader(environment({})).resolveCaCert()).toBeUndefined();
    });
  });

  it("explains what to do when there is no CLI session — without ever echoing token material", () => {
    expect(() => new TestReader(environment({})).read()).toThrow(/venya login/);
    expect(() => new TestReader(environment({ [MAC_CONFIG]: "{not json" })).read()).toThrow(VenyaLocalSessionError);
    expect(() => new TestReader(environment({ [MAC_CONFIG]: JSON.stringify({ access_token: "secret-token" }) })).read()).toThrow(/server_url/);

    const loggedOut = () => new TestReader(environment({ [MAC_CONFIG]: JSON.stringify({ server_url: "https://core" }) })).read();
    expect(loggedOut).toThrow(/no active session/);

    try {
      new TestReader(environment({ [MAC_CONFIG]: JSON.stringify({ access_token: "secret-token" }) })).read();
    } catch (error) {
      expect((error as Error).message).not.toContain("secret-token");
    }
  });
});
