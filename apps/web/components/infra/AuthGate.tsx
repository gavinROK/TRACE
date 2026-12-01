"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { Me } from "@/lib/infra-types";
import { Banner, Button, Field, Input, Loading } from "@/components/ui";

type AuthState = "loading" | "needsSetup" | "needsLogin" | "authenticated" | "error";

/**
 * Stands in front of the application: first-run setup when there is no
 * account, sign-in when there is no session, the application otherwise.
 * What the signed-in person may do is not decided here — the server
 * decides that on every request.
 */
export function AuthGate({ children }: { children: (me: Me, onLogout: () => void) => ReactNode }) {
  const [state, setState] = useState<AuthState>("loading");
  const [me, setMe] = useState<Me | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const checkAuth = useCallback(async () => {
    try {
      const status = await infraApi.authStatus();
      if (status.needsSetup) {
        setState("needsSetup");
        return;
      }
      setMe(await infraApi.me());
      setState("authenticated");
    } catch (error) {
      if (error instanceof InfraApiError && error.status === 401) {
        setState("needsLogin");
      } else {
        setErrorMessage(error instanceof Error ? error.message : "Could not reach TRACE API");
        setState("error");
      }
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the first read of who is signed in; it sets state when the answer arrives
    void checkAuth();
  }, [checkAuth]);

  async function handleLogout() {
    await infraApi.logout().catch(() => undefined);
    setMe(null);
    setState("needsLogin");
  }

  if (state === "loading") return <Centered><Loading label="Connecting to TRACE…" /></Centered>;

  if (state === "error") {
    return (
      <Centered>
        <div className="w-full max-w-sm">
          <Banner tone="danger" title="TRACE's server is not answering">
            <p>{errorMessage}</p>
            <p className="mt-1 text-faint">Nothing was lost. Check that the API is running, then try again.</p>
          </Banner>
          <Button className="mt-3" onClick={() => { setState("loading"); void checkAuth(); }}>Try again</Button>
        </div>
      </Centered>
    );
  }

  if (state === "needsSetup") {
    return (
      <Centered>
        <CredentialForm
          title="Set up TRACE"
          subtitle="This creates the first account. It owns this installation and can invite other people later."
          submitLabel="Create account"
          newPassword
          onSubmit={async (email, password) => {
            await infraApi.setup(email, password);
            await checkAuth();
          }}
        />
      </Centered>
    );
  }

  if (state === "needsLogin" || !me) {
    return (
      <Centered>
        <CredentialForm
          title="Sign in to TRACE"
          submitLabel="Sign in"
          onSubmit={async (email, password) => {
            await infraApi.login(email, password);
            await checkAuth();
          }}
        />
      </Centered>
    );
  }

  return <>{children(me, handleLogout)}</>;
}

export function Centered({ children }: { children: ReactNode }) {
  return <main className="flex min-h-screen items-center justify-center bg-canvas p-6 text-fg">{children}</main>;
}

/** The mark and the name, above a form that stands alone on a page. */
export function Wordmark() {
  return (
    <div className="mb-6 flex items-center gap-2">
      <span aria-hidden className="flex size-6 items-center justify-center rounded-md bg-accent text-xs font-bold text-on-accent">T</span>
      <span className="text-sm font-semibold tracking-wide text-fg">TRACE</span>
    </div>
  );
}

export function CredentialForm({
  title,
  subtitle,
  submitLabel,
  onSubmit,
  newPassword = false,
  fixedEmail,
}: {
  title: string;
  subtitle?: string;
  submitLabel: string;
  onSubmit: (email: string, password: string) => Promise<void>;
  /** The person is choosing a password rather than entering one they have. */
  newPassword?: boolean;
  /** The address is already decided (an invitation) and is shown, not asked. */
  fixedEmail?: string;
}) {
  const [email, setEmail] = useState(fixedEmail ?? "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(email, password);
      // Accepted: the form has no further use for it.
      setPassword("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="w-full max-w-sm" aria-labelledby="credential-form-title">
      <Wordmark />
      <h1 id="credential-form-title" className="text-lg font-semibold text-fg">{title}</h1>
      {subtitle && <p className="mt-1 text-xs text-faint">{subtitle}</p>}
      <div className="mt-5 space-y-3">
        <Field label="Email">
          {(control) => <Input {...control} type="email" required autoFocus={!fixedEmail} autoComplete="username" readOnly={Boolean(fixedEmail)} value={email} onChange={(e) => setEmail(e.target.value)} />}
        </Field>
        <Field label="Password" hint={newPassword ? "At least 8 characters. A long phrase is better than a clever word." : undefined}>
          {(control) => <Input {...control} type="password" required minLength={8} autoFocus={Boolean(fixedEmail)} autoComplete={newPassword ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
      </div>
      {error && <Banner tone="danger" className="mt-4">{error}</Banner>}
      <Button type="submit" variant="primary" busy={submitting} className="mt-5 w-full">{submitLabel}</Button>
    </form>
  );
}
