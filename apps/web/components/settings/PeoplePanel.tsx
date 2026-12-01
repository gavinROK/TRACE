"use client";

import { Copy, UserPlus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { EnvironmentRole, InfraEnvironment, InviteView, Me, MemberView, OrganizationRole } from "@/lib/infra-types";
import { Badge, Banner, Button, Dialog, Field, Input, Loading, Menu, Section, Select, Table, Td, Th, Tr } from "@/components/ui";

const ORG_ROLE: Record<OrganizationRole, { label: string; says: string }> = {
  OWNER: { label: "Owner", says: "Administers every environment, and decides who the owners and admins are." },
  ADMIN: { label: "Admin", says: "Administers every environment and invites people. Cannot change an owner." },
  MEMBER: { label: "Member", says: "Has only the access each environment gives them." },
};
const ENV_ROLE: Record<EnvironmentRole, { label: string; says: string }> = {
  VIEWER: { label: "Viewer", says: "Sees devices, topology and status. Runs nothing, and does not read the record." },
  OPERATOR: { label: "Operator", says: "Runs commands and checks, edits the inventory, reads the record, approves proposals." },
  ADMIN: { label: "Admin", says: "Also decides what is trusted: credentials, host identities, integrations, access." },
};

/**
 * Who belongs to the organization and what each person may do in each
 * environment. The rules that matter — there is always an owner, only
 * an owner changes an owner, nobody changes themselves — are the
 * server's; this shows what it answers.
 */
export function PeoplePanel({ organizationId, environments, me }: { organizationId: string; environments: InfraEnvironment[]; me: Me }) {
  const [members, setMembers] = useState<MemberView[] | null>(null);
  const [invites, setInvites] = useState<InviteView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const mine = environments.filter((environment) => !environment.organizationId || environment.organizationId === organizationId);

  const load = useCallback(() => {
    return Promise.all([infraApi.listMembers(organizationId), infraApi.listInvites(organizationId)])
      .then(([memberList, inviteList]) => {
        setMembers(memberList);
        setInvites(inviteList);
      })
      .catch((err: unknown) => setError(err instanceof InfraApiError ? err.message : "The members could not be read."));
  }, [organizationId]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
      await load();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "That could not be done.");
    }
  };

  return (
    <div className="space-y-8">
      <Section
        title="People"
        description="Everyone who can sign in to this organization, and what they may do in each environment."
        actions={<Button variant="primary" size="sm" icon={<UserPlus className="size-3.5" aria-hidden />} onClick={() => setInviting(true)}>Invite someone</Button>}
      >
        {error && <Banner tone="danger">{error}</Banner>}
        {members === null ? (
          <Loading className="py-8" />
        ) : (
          <div className="overflow-hidden rounded-lg border border-line">
            <Table label="People">
              <thead>
                <tr>
                  <Th>Person</Th>
                  <Th>In the organization</Th>
                  {mine.map((environment) => <Th key={environment.id}>{environment.name}</Th>)}
                  <Th className="w-10"><span className="sr-only">Actions</span></Th>
                </tr>
              </thead>
              <tbody>
                {members.map((member) => {
                  const self = me.actor === `user:${member.userId}`;
                  return (
                    <Tr key={member.userId}>
                      <Td className="font-medium text-fg">{member.email}{self && <span className="ml-2 font-normal text-faint">you</span>}</Td>
                      <Td><Badge tone={member.role === "MEMBER" ? "neutral" : "accent"} title={ORG_ROLE[member.role].says}>{ORG_ROLE[member.role].label}</Badge></Td>
                      {mine.map((environment) => {
                        const access = member.environments.find((candidate) => candidate.environmentId === environment.id);
                        if (member.role !== "MEMBER") return <Td key={environment.id} className="text-faint">Admin <span className="text-2xs">(as {ORG_ROLE[member.role].label.toLowerCase()})</span></Td>;
                        return (
                          <Td key={environment.id}>
                            <Select
                              aria-label={`${member.email} in ${environment.name}`}
                              value={access?.role ?? "NONE"}
                              className="h-7 w-32 text-xs"
                              onChange={(event) => {
                                const role = event.target.value as EnvironmentRole | "NONE";
                                void act(() => (role === "NONE" ? infraApi.removeEnvironmentRole(environment.id, member.userId) : infraApi.setEnvironmentRole(environment.id, member.userId, role)));
                              }}
                            >
                              <option value="NONE">No access</option>
                              {(Object.keys(ENV_ROLE) as EnvironmentRole[]).map((role) => <option key={role} value={role}>{ENV_ROLE[role].label}</option>)}
                            </Select>
                          </Td>
                        );
                      })}
                      <Td>
                        {!self && (
                          <Menu
                            label={`Actions for ${member.email}`}
                            trigger={<button aria-label={`Actions for ${member.email}`} className="flex size-6 items-center justify-center rounded-sm text-faint hover:bg-raised hover:text-fg">⋯</button>}
                            items={[
                              ...(Object.keys(ORG_ROLE) as OrganizationRole[]).filter((role) => role !== member.role).map((role) => ({ label: `Make ${ORG_ROLE[role].label.toLowerCase()}`, onSelect: () => void act(() => infraApi.changeMemberRole(organizationId, member.userId, role)) })),
                              { label: "Remove from organization", danger: true, separated: true, onSelect: () => void act(() => infraApi.removeMember(organizationId, member.userId)) },
                            ]}
                          />
                        )}
                      </Td>
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
          </div>
        )}
        <dl className="grid gap-x-8 gap-y-1 text-xs sm:grid-cols-2">
          {(Object.keys(ENV_ROLE) as EnvironmentRole[]).map((role) => (
            <div key={role} className="flex gap-2"><dt className="w-16 shrink-0 text-muted">{ENV_ROLE[role].label}</dt><dd className="text-faint">{ENV_ROLE[role].says}</dd></div>
          ))}
        </dl>
      </Section>

      {invites.length > 0 && (
        <Section title="Invitations not yet accepted" description="Each link works once. Only the person who was given it can use it.">
          <ul className="divide-y divide-line rounded-lg border border-line">
            {invites.map((invite) => (
              <li key={invite.id} className="flex items-center gap-3 px-3 py-2 text-xs">
                <span className="min-w-0 flex-1 truncate text-fg">{invite.email}</span>
                <Badge>{ORG_ROLE[invite.role].label}</Badge>
                <span className="text-faint">expires {new Date(invite.expiresAt).toLocaleDateString()}</span>
                <Button size="sm" variant="ghost" onClick={() => void act(() => infraApi.revokeInvite(organizationId, invite.id))}>Withdraw</Button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <InviteDialog open={inviting} organizationId={organizationId} environments={mine} onClose={() => setInviting(false)} onDone={load} />
    </div>
  );
}

function InviteDialog({ open, organizationId, environments, onClose, onDone }: { open: boolean; organizationId: string; environments: InfraEnvironment[]; onClose: () => void; onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrganizationRole>("MEMBER");
  const [grants, setGrants] = useState<Record<string, EnvironmentRole | "NONE">>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [added, setAdded] = useState(false);
  const [copied, setCopied] = useState(false);

  function close() {
    setEmail("");
    setRole("MEMBER");
    setGrants({});
    setLink(null);
    setAdded(false);
    setCopied(false);
    setError(null);
    onClose();
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await infraApi.invite(organizationId, {
        email: email.trim(),
        role,
        grants: role === "MEMBER" ? Object.entries(grants).flatMap(([environmentId, granted]) => (granted === "NONE" ? [] : [{ environmentId, role: granted }])) : undefined,
      });
      if (result.added) setAdded(true);
      // After a "#": a browser keeps that part to itself, so the token is not sent to any server or written to its log.
      else setLink(`${window.location.origin}/invite#${result.token}`);
      onDone();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "The invitation could not be made.");
    } finally {
      setBusy(false);
    }
  }

  if (link || added) {
    return (
      <Dialog open={open} onClose={close} title={added ? "Added" : "Send them this link"} size="md" footer={<Button variant="primary" onClick={close}>Done</Button>}>
        {added ? (
          <p className="text-xs text-muted">{email} already had an account here and now belongs to this organization.</p>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-muted">Give this link to {email} yourself — TRACE does not send mail. They choose their own password when they open it. It works once and expires in seven days.</p>
            <div className="flex gap-2">
              <Input readOnly value={link ?? ""} aria-label="Invitation link" className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
              <Button icon={<Copy className="size-3.5" aria-hidden />} onClick={() => void navigator.clipboard?.writeText(link ?? "").then(() => setCopied(true))}>{copied ? "Copied" : "Copy"}</Button>
            </div>
            <Banner tone="warn">This link is shown only now. Anyone who has it can take the invitation, so send it somewhere only they will see it.</Banner>
          </div>
        )}
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onClose={close} title="Invite someone" description="They get a link, and choose their own password. Nobody sets a password for someone else." size="md">
      <form onSubmit={handleSubmit} className="space-y-4">
        <Field label="Email">{(control) => <Input {...control} type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" />}</Field>
        <Field label="In the organization" hint={ORG_ROLE[role].says}>
          {(control) => (
            <Select {...control} value={role} onChange={(e) => setRole(e.target.value as OrganizationRole)}>
              {(Object.keys(ORG_ROLE) as OrganizationRole[]).reverse().map((candidate) => <option key={candidate} value={candidate}>{ORG_ROLE[candidate].label}</option>)}
            </Select>
          )}
        </Field>
        {role === "MEMBER" && environments.length > 0 && (
          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-muted">Access to environments</legend>
            {environments.map((environment) => (
              <div key={environment.id} className="flex items-center gap-3">
                <label htmlFor={`grant-${environment.id}`} className="min-w-0 flex-1 truncate text-xs text-fg">{environment.name}</label>
                <Select id={`grant-${environment.id}`} value={grants[environment.id] ?? "NONE"} onChange={(e) => setGrants((previous) => ({ ...previous, [environment.id]: e.target.value as EnvironmentRole | "NONE" }))} className="w-36">
                  <option value="NONE">No access</option>
                  {(Object.keys(ENV_ROLE) as EnvironmentRole[]).map((candidate) => <option key={candidate} value={candidate}>{ENV_ROLE[candidate].label}</option>)}
                </Select>
              </div>
            ))}
            <p className="text-xs text-faint">Give the least that lets them do their work. It can be changed at any time.</p>
          </fieldset>
        )}
        {error && <Banner tone="danger">{error}</Banner>}
        <div className="flex justify-end gap-2">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy} disabled={!email.trim()}>Create invitation</Button>
        </div>
      </form>
    </Dialog>
  );
}
