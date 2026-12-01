"use client";

import { useEffect, useState } from "react";
import { infraApi } from "@/lib/infra-api";
import type { InfraEnvironment, Me } from "@/lib/infra-types";
import { AuthGate, Centered, Wordmark } from "@/components/infra/AuthGate";
import { Banner, Button, Field, Input, Loading, TooltipProvider } from "@/components/ui";
import { Workspace } from "./Workspace";

export function TraceShell() {
  return (
    <TooltipProvider>
      <AuthGate>{(me, onLogout) => <EnvironmentPicker me={me} onLogout={onLogout} />}</AuthGate>
    </TooltipProvider>
  );
}

function EnvironmentPicker({ me, onLogout }: { me: Me; onLogout: () => void }) {
  const [environments, setEnvironments] = useState<InfraEnvironment[] | null>(null);
  const [environmentId, setEnvironmentId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const administers = Boolean(me.organizations?.some((organization) => organization.role === "OWNER" || organization.role === "ADMIN")) || me.organizations === undefined;

  useEffect(() => {
    void infraApi
      .listEnvironments()
      .then((envs) => {
        setEnvironments(envs);
        if (envs.length > 0) setEnvironmentId(envs[0].id);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Failed to load environments"));
  }, []);

  async function handleCreate(name: string, slug: string) {
    const created = await infraApi.createEnvironment(name, slug);
    setEnvironments((prev) => [...(prev ?? []), { ...created, deviceCount: created.deviceCount ?? 0 }]);
    setEnvironmentId(created.id);
  }

  if (error) {
    return (
      <Centered>
        <Banner tone="danger" title="The environments could not be loaded" className="max-w-sm">{error}</Banner>
      </Centered>
    );
  }
  if (environments === null) return <Centered><Loading /></Centered>;

  if (environments.length === 0) {
    return (
      <Centered>
        <div className="w-full max-w-sm">
          <Wordmark />
          {administers ? (
            <>
              <h1 className="text-lg font-semibold text-fg">Name your first environment</h1>
              <p className="mt-1 text-xs text-faint">An environment is one set of infrastructure you look after — a homelab, an office, a site. You can add more later.</p>
              <div className="mt-5">
                <EnvironmentForm onCreate={handleCreate} submitLabel="Create environment" />
              </div>
            </>
          ) : (
            <>
              <h1 className="text-lg font-semibold text-fg">Nothing has been shared with you yet</h1>
              <p className="mt-1 text-xs text-faint">You are signed in as {me.email}, but no environment has been opened to you. An owner or admin of your organization can give you access.</p>
            </>
          )}
          <Button variant="ghost" size="sm" className="mt-6" onClick={onLogout}>Sign out</Button>
        </div>
      </Centered>
    );
  }

  const environment = environments.find((e) => e.id === environmentId) ?? environments[0];

  return <Workspace key={environment.id} me={me} onLogout={onLogout} environment={environment} environments={environments} onSelectEnvironment={setEnvironmentId} onEnvironmentCreated={handleCreate} />;
}

export function EnvironmentForm({ onCreate, onCancel, submitLabel = "Create" }: { onCreate: (name: string, slug: string) => Promise<void>; onCancel?: () => void; submitLabel?: string }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await onCreate(name.trim(), slug);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create environment");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <Field label="Name" hint={slug ? `Its short name will be “${slug}”.` : "For example: Homelab, Office, Site A."} error={error}>
        {(control) => <Input {...control} required autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Homelab" />}
      </Field>
      <div className="flex justify-end gap-2">
        {onCancel && <Button onClick={onCancel}>Cancel</Button>}
        <Button type="submit" variant="primary" busy={submitting} disabled={!slug}>{submitLabel}</Button>
      </div>
    </form>
  );
}
