import type { Metadata } from "next";
import { InviteAccept } from "@/components/infra/InviteAccept";

export const metadata: Metadata = { title: "Join — TRACE", referrer: "no-referrer" };

/**
 * Where an invitation link lands. The link carries its token after a
 * "#", which a browser never sends to a server: this page is the same
 * for every invitation, and the token is read in the browser only.
 */
export default function InvitePage() {
  return <InviteAccept />;
}
