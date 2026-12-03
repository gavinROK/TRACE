# 0017 — The topology: branches from recorded relationships, connections a person may draw, and a layout that is kept

Status: **accepted** — built in 0.13.0.

## Context

The topology page grouped devices by address and by kind. That is an
inventory with boxes around it: it could not say that a server is
plugged into a switch, because TRACE does not know. Discovery finds
hosts; nothing yet reads LLDP, CDP, a switch's forwarding table or a
router's neighbours (debt D-31, D-48). The only relationships TRACE
records on its own are the ones a hypervisor reports about its guests.

People who run a network know how it is wired. They wanted a map that
reads as branches — the gateway, what hangs off it, what hangs off that
— and that they can arrange. Two things stood in the way of simply
drawing one:

1. **TRACE must not invent links.** "Probably connected to the gateway"
   drawn as a line is a claim the product cannot back. A map that looks
   complete and is partly made up is worse than one with gaps.
2. **Whatever is drawn is read by programs too.** An AI client reads
   the topology and reasons from it. A line with no provenance would be
   taken as fact.

## Decision

### 1. A relationship says where it came from, and there are three answers

`InfraRelationship.kind` gains a third value:

| Kind | Meaning | Who creates it | Who removes it |
|---|---|---|---|
| `VERIFIED` | Read from a system that knows (a hypervisor naming its guests) | TRACE, from that system | TRACE, when it is no longer reported |
| `INFERRED` | Concluded by TRACE; not confirmed | TRACE | TRACE |
| `MANUAL` | Drawn on the map by a person. TRACE did not observe it and does not vouch for it | A person | A person |

A `MANUAL` relationship records who drew it (`createdBy`). The three are
drawn differently everywhere — solid accent, dashed, solid neutral —
with a key on the page, and a clicked line says in words where it came
from. The API returns `kind` to every reader, programs included; it does
not return who drew a line (that is in the audit log, for people who may
read it).

### 2. Only a person draws or removes a connection

`POST …/topology/links` and `DELETE …/topology/links/:id` ask for
`device.manage` (an operator), and carry no `@AgentRoute` mark: a
program cannot call them at all, whatever capabilities it has, and is
not offered a proposal instead. So the rule "a line TRACE did not
observe is one a person drew" holds by construction. An AI that wants a
connection recorded has to tell a person.

A hand-drawn connection is always `CONNECTED_TO`, from the device nearer
the rest of the network to the one that reaches the network through it.
The caller supplies two device ids and nothing else. Refused: a device
connected to itself; two devices already related in either direction; a
connection that would put a device downstream of itself; a device from
another environment (answered "not found", like one that does not
exist). What TRACE recorded itself cannot be removed by hand (409).
Drawing and removing are written to the audit log.

### 3. The layout is a tree where there are relationships, and boxes where there are none

A device that something hangs off, or that hangs off something, is drawn
in a tree that reads left to right. A device has one place in it: where
several relationships point at it, what hosts it comes first, then what
it is connected to. The other relationships are still drawn as lines.
Branches can be folded away; folding is a way of looking and is not
stored.

Devices with no relationship stay grouped by address prefix and kind, as
before, under a heading that says they are not connected to anything
yet. The page never draws a line to tidy this up.

### 4. Where people put devices is kept, per environment

A person who may edit the inventory can drag a device anywhere. Places
are stored in one row per environment (`InfraTopologyLayout`, a map of
device id to x and y): the map is shared by everyone who can see the
environment, like the inventory it draws. `PATCH …/topology/layout`
merges places (`null` gives a device back to the automatic layout);
`DELETE` forgets them all. Places win over the computed layout; a device
that is removed takes its place with it.

Moving a card is **not** written to the audit log: it changes how the
map looks, not what is true about the network, and a log full of drags
would bury what matters. Resetting the whole layout is recorded.

### 5. There is a way to do all of it without dragging

"Connect devices" names two devices in a dialog and lists what has been
drawn by hand with a button to remove each. Dragging the dot on a card
is the quick way; it is never the only way.

## Consequences

- The map is as right as the people who drew it. TRACE says so on every
  such line; it does not check them. When discovery learns to read real
  links, an observed relationship and a hand-drawn one between the same
  two devices will have to be reconciled — prefer the observed one, and
  tell the person theirs was confirmed or contradicted. That is work for
  that change (D-48); nothing does it today.
- One layout per environment means two people arranging the same map at
  once see each other's moves on the next read; the last move of a given
  device wins. Per-person layouts were rejected (below).
- The tree is a view of "hangs off", not of every path. A device with
  two uplinks has one place and a second line.
- A program cannot improve the map. That is the point, and it is also a
  limit: an assistant that has worked out the wiring can only say so.

## Alternatives rejected

- **Inferring links** (same subnet → the gateway; lowest address → the
  router). Rejected outright: it is inventing topology.
- **Letting a program propose a link for approval.** Possible later; not
  now. A proposal queue for map edits adds a second approval path before
  the first (commands) has been validated live, and the value is small
  while a person can draw the line in two clicks.
- **A layout per person.** The map is documentation of the network; two
  people should be looking at the same picture. Folding, which is
  personal, is not stored at all.
- **Auditing every move.** See §4.
- **A graph-layout library** (ELK, dagre). The tree here is a few dozen
  lines, deterministic, and tested with a large inventory. A library is
  the right answer when there are real meshes to draw; there are none
  yet.

## How it is verified

- **Unit** — the service (kinds, refusals, merging, bounds, audit), the
  layout (branches, folding, one place per device, loops, 180 devices),
  the page (who is offered what; what is sent; what a refusal shows).
- **Integration, real PostgreSQL** — the migration applied as `migrate
  deploy` applies it; an operator draws, a viewer and a program are
  refused on every one of the four routes; ids from another environment
  and another organization; places merged across people; a removed
  device takes its connections and its place with it. The route-by-route
  access sweep covers the new routes for every kind of caller.
- **Real browser** (installed Chrome, real API, real PostgreSQL,
  demonstration network) — branches read left to right; a branch folds;
  a device dragged is kept by the server across a reload; a connection is
  drawn by dragging and removed from the dialog; a viewer cannot drag or
  connect and the server refuses them directly.
- **Containers** — the migration on an install with data, and the
  demonstration network with its hand-drawn connections.
- **Not verified** — a real network of more than a few dozen devices;
  two people arranging at once.
