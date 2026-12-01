"use client";

import { useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { Me } from "@/lib/infra-types";
import { Banner, Button, Fact, Field, Input, Section } from "@/components/ui";

const ORG_ROLE: Record<string, string> = { OWNER: "Owner", ADMIN: "Admin", MEMBER: "Member" };

/** Yours: who you are signed in as, what you belong to, your password. */
export function AccountPanel({ me, onLogout }: { me: Me; onLogout: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setChanged(false);
    try {
      await infraApi.changePassword(current, next);
      setCurrent("");
      setNext("");
      setChanged(true);
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "The password could not be changed.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="max-w-xl space-y-8">
      <Section title="Account">
        <dl>
          <Fact label="Signed in as">{me.email ?? me.actor}</Fact>
          {me.organizations?.map((organization) => (
            <Fact key={organization.id} label="Organization">{organization.name} <span className="text-faint">· {ORG_ROLE[organization.role] ?? organization.role}</span></Fact>
          ))}
        </dl>
        <Button onClick={onLogout}>Sign out</Button>
      </Section>

      <Section title="Password" description="Changing it signs you out everywhere else. This session stays.">
        <form onSubmit={handleSubmit} className="space-y-3">
          <Field label="Current password">{(control) => <Input {...control} type="password" required autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />}</Field>
          <Field label="New password" hint="At least 8 characters. A long phrase is better than a clever word.">
            {(control) => <Input {...control} type="password" required minLength={8} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />}
          </Field>
          {error && <Banner tone="danger">{error}</Banner>}
          {changed && <Banner tone="ok" title="Password changed">Your other sessions were signed out.</Banner>}
          <Button type="submit" busy={saving} disabled={!current || next.length < 8}>Change password</Button>
        </form>
      </Section>
    </div>
  );
}
