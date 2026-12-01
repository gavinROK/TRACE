"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import { Banner, Button, Loading } from "@/components/ui";
import { Centered, CredentialForm, Wordmark } from "./AuthGate";

type State =
  | { step: "reading" }
  | { step: "invalid"; message: string }
  | { step: "ready"; token: string; email: string; organization: string; role: string }
  // Used. Nothing of the invitation is held any more.
  | { step: "done" };

const ROLE: Record<string, string> = { OWNER: "an owner", ADMIN: "an admin", MEMBER: "a member" };

/**
 * Accepting an invitation: the person sees who invited them to what,
 * and chooses their own password. The token came after the "#" in the
 * link; it is taken out of the address bar at once, sent only in a
 * request body, and kept nowhere.
 */
export function InviteAccept() {
  const router = useRouter();
  const [state, setState] = useState<State>({ step: "reading" });

  // The token is read once and held here: an effect can run twice (React does so on purpose in development),
  // and by the second run the address bar no longer has it.
  const taken = useRef<string | null>(null);

  useEffect(() => {
    if (taken.current === null) {
      taken.current = window.location.hash.replace(/^#/, "").trim();
      // Out of the address bar and the history before anything else happens.
      if (taken.current) window.history.replaceState(null, "", window.location.pathname);
    }
    const token = taken.current;
    if (!token) {
      setState({ step: "invalid", message: "This address has no invitation in it. Open the link exactly as it was given to you." });
      return;
    }
    let current = true;
    infraApi
      .describeInvite(token)
      .then((invite) => current && setState({ step: "ready", token, ...invite }))
      .catch((error: unknown) => current && setState({ step: "invalid", message: error instanceof InfraApiError ? error.message : "TRACE could not be reached. Try the link again in a moment." }));
    return () => {
      current = false;
    };
  }, []);

  if (state.step === "reading") return <Centered><Loading label="Opening your invitation…" /></Centered>;

  if (state.step === "done") return <Centered><Loading label="Signing you in…" /></Centered>;
  if (state.step === "invalid") {
    return (
      <Centered>
        <div className="w-full max-w-sm">
          <Wordmark />
          <h1 className="text-lg font-semibold text-fg">This invitation cannot be used</h1>
          <Banner tone="warn" className="mt-4">{state.message}</Banner>
          <Button className="mt-4" onClick={() => router.push("/")}>Go to sign in</Button>
        </div>
      </Centered>
    );
  }

  return (
    <Centered>
      <CredentialForm
        title={`Join ${state.organization}`}
        subtitle={`You were invited as ${ROLE[state.role] ?? "a member"}. Choose a password — nobody else sets or sees it.`}
        submitLabel="Create my account"
        newPassword
        fixedEmail={state.email}
        onSubmit={async (_email, password) => {
          await infraApi.acceptInvite(state.token, password);
          // A page can be kept in memory after it is left. Once the invitation is used, nothing of it —
          // not the token, not the form with the password in it — is left there to keep.
          taken.current = "";
          setState({ step: "done" });
          router.replace("/");
        }}
      />
    </Centered>
  );
}
