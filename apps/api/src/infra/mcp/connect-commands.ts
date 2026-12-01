/**
 * The one command a person runs to connect an MCP client, as templates.
 *
 * They are served by the API so that the interface, the documentation
 * and the deployment test all use the same text. `{URL}` is this
 * installation's API address as the outside world reaches it, `{CODE}`
 * a setup code, `{CLIENT}` which client to add it to, and `{CA}` the
 * installation's own certificate authority (PEM) when it has one.
 *
 * Neither turns certificate verification off. Where the installation
 * has its own authority, the certificate travels inside the command —
 * it came from the page the person is already signed in to — and every
 * connection the command makes is verified against it.
 *
 * Each downloads the installer to a file and then runs it, rather than
 * piping a download into a shell: a download that fails half-way runs
 * nothing.
 *
 * What is substituted must not contain a single quote; the interface
 * refuses an address that does (see `isSafeForCommand`).
 */
const FAILED = 'echo "trace: the installer could not be downloaded from';

export const CONNECT_COMMANDS = {
  /** The server's certificate is signed by a publicly trusted authority (or this is plain http on this machine). */
  publicTls:
    `sh -c 'set -e; d=$(mktemp -d); trap "rm -rf \\"$d\\"" EXIT; ` +
    `curl -fsS -o "$d/install.sh" "$1/infra/mcp/install.sh" || { ${FAILED} $1 — is TRACE reachable from this computer?" >&2; exit 1; }; ` +
    `sh "$d/install.sh" --url "$1" --code "$2" --client "$3"' trace '{URL}' '{CODE}' '{CLIENT}'`,
  /** The installation has its own certificate authority: it is written to a file and every connection is verified against it. */
  localCa:
    `sh -c 'set -e; d=$(mktemp -d); trap "rm -rf \\"$d\\"" EXIT; printf "%s\\n" "$1" > "$d/ca.crt"; ` +
    `curl -fsS --cacert "$d/ca.crt" -o "$d/install.sh" "$2/infra/mcp/install.sh" || { ${FAILED} $2 — is TRACE reachable from this computer?" >&2; exit 1; }; ` +
    `sh "$d/install.sh" --url "$2" --cacert "$d/ca.crt" --code "$3" --client "$4"' trace '{CA}' '{URL}' '{CODE}' '{CLIENT}'`,
} as const;

/** Whether a value can be placed inside the single quotes of the commands above. */
export function isSafeForCommand(value: string): boolean {
  return !/['\\\u0000-\u0008\u000b-\u001f]/.test(value);
}
