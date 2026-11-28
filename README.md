# d1-follow

Keep a Cloudflare Worker's Durable Objects beside its D1 database's primary as
the primary moves, without a redeploy.

## What it is

A TypeScript library for a Worker that does its D1 work from Durable Objects. It
keeps those objects in the same Cloudflare colo as the database's primary, and
follows the primary when it moves:

- **Observers** that learn the object's own colo and the primary's colo as a
  side effect of the object's ordinary D1 queries.
- **A router** for stateless objects: forward a request once to an object beside
  the primary, and tell the caller to go there next time.
- **A lane** for singleton objects: admit work only while a D1 record names this
  object, and hand the record to an object beside the primary inside the
  object's own lock.
- **A creator**: a separate cron-driven Worker that keeps a trusted object of
  each class waiting in each colo Cloudflare places objects in, so nothing has
  to be created at the moment the primary moves. It comes with its own D1
  schema, a ledger of every act, and a shadow mode for each class, lane and
  router.
- **A census** that reconciles every stored object with the creator's records.

Decisions are pure functions of observations, records and an injected clock.
Your app supplies its own RPCs, its D1 handles and its `fetch`. Frozen queries
bind through the D1-free contract entry of d1-typed-query.

**The primary's colo comes from a field Cloudflare does not document.** A D1
result's `meta` carries `served_by_primary`, which is documented, and
`served_by_colo`, which Cloudflare returns but does not document (the documented
fields name only the region:
[D1 result](https://developers.cloudflare.com/d1/worker-api/return-object/)). If
`served_by_colo` is missing or malformed, the package learns nothing: there is
no observation, every object serves where it is, no request is forwarded and no
lane hands off. The creator still probes and keeps its slots, but makes no
attempts at the primary's colo, because it does not know where that is. Your app
keeps working; it just stops following the primary.

**Status: 0.x, partly built.** Section [Status](#status) lists what exists and
what is still design. 0.x releases make no compatibility promise to earlier 0.x
releases;
[CONTRIBUTING.md](https://github.com/curlewlabs-com/d1-follow/blob/main/CONTRIBUTING.md#stability-before-10)
says what may change.

## Why it exists

A Worker that makes several D1 round trips for each unit of work can run that
work in a Durable Object placed in the primary's colo, one hop from the
database. That arrangement decays on its own:

- Cloudflare documents relocation of existing Durable Objects as planned
  ([data location](https://developers.cloudflare.com/durable-objects/reference/data-location/)),
  and objects and D1 primaries have been seen to change colo with no deploy and
  no code change.
- No caller can move an existing object: `get()` reaches it wherever it is, and
  a new object is created close to where its first `get()` is made (same page).

So an object placed beside the primary stays behind when the primary leaves, and
from then on every unit of work pays several cross-colo round trips where it
paid none. Cloudflare's placement documentation covers each product on its own;
this package keeps the two together.

## How to use it

### Install

Each [GitHub release](https://github.com/curlewlabs-com/d1-follow/releases) has
a package tarball and a README for that version. Pass the tarball's download URL
to `bun add`. The lockfile records the tarball's integrity, and each release is
immutable.

This guide describes the source checkout. For local development, run
`bun pm pack` in the checkout. From your app, run `bun add` with the tarball's
absolute path, using the checkout directory and the filename printed by Bun.

The package ships TypeScript source. Use a bundler or test runner that compiles
TypeScript, such as Wrangler or `@cloudflare/vitest-plugin`.

The package has two schemas, exported as files:

- `@curlewlabs-com/d1-follow/schema/lane.sql`: the lane tables. Apply them to
  **your app's** database, through your own migrations, even if you use no lane:
  the creator reads them on every pass, for the lane holders it must never
  release.
- `@curlewlabs-com/d1-follow/schema/creator.sql`: the creator's database. Every
  statement is idempotent (`IF NOT EXISTS`, `INSERT OR IGNORE`), so the
  creator's deploy can apply it whole every time (for example
  `wrangler d1 execute <creator-db> --remote --file node_modules/@curlewlabs-com/d1-follow/schema/creator.sql`).

### What to import, and from which entry

The package has two entries:

- `@curlewlabs-com/d1-follow`, the main entry, for your objects, your creator
  Worker and your operator tooling: the observers, the router, the lane, the
  creator's pass and its configuration, the reads of the creator's database (the
  registry, the spares, the modes, the release queue, the placement claim, the
  standby lookup, and the audit's `readRegistrySnapshot` and
  `readLedgerHistory`), `setMode`, `ledgerStatement` and the census.
- `@curlewlabs-com/d1-follow/testing`, for your tests only: the creator's schema
  as text (`CREATOR_SCHEMA_SQL`, equal to `schema/creator.sql`), the writes that
  seed the creator's database with slots, spares and pending releases
  (`registerSlot`, `registerSpare`, `stampSpareVerified`, `promoteSpare`,
  `unregisterSpare`, `beginRelease`, `recordReleased`), and the release
  statements `CREATOR_SQL.readReleaseDue` and `CREATOR_SQL.stampReleaseTried`
  for measuring release costs on your database engine. The creator pass owns
  these writes at runtime.

`src/index.ts` and `src/testing.ts` list each entry's names.

Use `trustedAt(row, nowMs, verifiedMaxAgeMs)` when routing or handing off to a
slot or spare. It trusts a nonnegative Unix millisecond stamp inside your
configured window and at or before the reader's clock. `trustedUntilMs` gives
the exclusive end of that verification window and throws if the deadline exceeds
the exact integer range. For standby dispatch, use `readTrustedStandby`'s
`expiresAtMs`, which also accounts for the spare's release hold and the
verification of a hinted base.

### Observe, in every object

Keep one `SelfColoCache` and one `PrimaryObserver` per isolate, in memory. Never
persist them: an isolate cannot change colo, and a stored colo goes stale
silently when Cloudflare moves the object.

```ts
import {
  currentObservation,
  placementOf,
  PrimaryObserver,
  readTraceColo,
  SelfColoCache,
} from "@curlewlabs-com/d1-follow";

const selfColo = new SelfColoCache();
const primary = new PrimaryObserver();

// After every D1 call, hand over its metas, a batch's included.
const result = await env.DB.prepare(sql)
  .bind(...args)
  .all();
primary.note([result.meta], Date.now);

// Before deciding anything:
const reading = await selfColo.resolve(() => readTraceColo(fetch));
const self = reading.kind === "colo" ? reading.colo : null;
const placement = placementOf(
  currentObservation(self, primary.latest(), Date.now()),
);
// placement.kind is "unobserved", "beside" or "apart".
```

### Route a stateless object

Before any of the request's own D1 work, call `routeRequest` with the placement,
the object's own name, the request's hop count, and a lookup of trusted slots
(`trustedAt`) from the object's cached copy of the registry. Use `readSlots`
against the creator's database and `registryReadDue` to decide when to read it
again. Before forwarding, check the forwarding subject's mode from `readModes`
using its lane code and check `forwardCoolingDown`. A `forward` decision in
`act` outside the cooldown means calling that slot with a hop count of one and
returning its answer. Otherwise, serve the request here. A failed forward fails
its request because the slot may have run it.

For a request served here, pass the same lookup to `hintAfter` and evaluate
`trustedAt` when selecting the routing hint. For a forwarded answer, the slot's
name is the routing hint. Check the forwarding mode and cooldown again when
selecting a routing hint. If either check fails at that point, omit the routing
hint from the answer.

### Hold a singleton lane

In the first query of each unit of work, read the lane's row from `follow_lane`
on the primary, uncached. In either mode, call `admit(record, selfName)`:
`work`, `redirect` (refuse and name the holder) or `seed` (insert the default
holder with `INSERT OR IGNORE` and decide again). After each unit of work, still
inside the object's lock, advance the run with `nextLaneRun`. `handoffColo`
names the colo to hand off to once the run reaches `LANE_HANDOFF_THRESHOLD`, and
`readSlotsIn` finds a target slot there. Before swapping the record, require the
lane's mode from `readModes` to be `act`. Make the last check of the target on
the creator database's primary, uncached, and check the returned slot with
`trustedAt`. Follow the release-settle bound in
[The creator](#the-creator-making-and-keeping-slots). The app owns the record
swap ([Status](#status)).

### Run the creator

Deploy a second Worker beside your app, on an hourly cron, with its own D1
database (`schema/creator.sql`), bindings to your app's Durable Object classes
and a binding to your app's database. Each cron calls `runCreatorPass` with a
`CreatorConfig`: your classes (each with its own code, name form, and the
observe, place, mark-in-place and release calls your objects expose), the region
hint to start from, and the bounds that size the pass's cost. Start in shadow
and use the creation forecast to decide when to switch a class to act with
`setMode`. [Operating it](#operating-it) describes what to check.

The place, mark-in-place and release calls each receive a `deadlineMs`, and each
must refuse once the object's own clock reads past it, before it touches
storage. The deadline ends inside the creator's pass lease. A call that arrives
later belongs to a pass that may no longer hold the lease, and acting on it
could undo the work of the pass that does. Placement and release also enforce
the [placement guard](#guard-placement-and-release) at the object.

The design below says what each of those calls must do. The test that a feature
belongs in this package is whether it stays useful with your app swapped for
another.

## Status

Built:

- the observers in the [Glossary](#glossary);
- the lane's admission decision and its run toward a handoff (`admit`,
  `nextLaneRun`, `handoffColo`, and `readSlotsIn` for the target slot);
- the schemas and store statements in
  [Where the state lives](#where-the-state-lives);
- the creator's pass (`runCreatorPass`), including spares in the primary's colo;
- the [standby lookup](#discover-a-standby-after-a-missed-accept) for a caller
  whose serving object has not accepted;
- the [census](#census) (`takeCensus`);
- the stateless router's decisions (`routeRequest`, `hintAfter`).

Still design:

- the lane's swap of its record to the new holder, and the operator's handoff
  call;
- the app's selection and execution of a standby request, and its audit of the
  standby's registration at the time it served.

The rest of this README is the design, built parts and unbuilt alike.

## The idea

- **Ask the object, not the database.** A caller addresses the object it last
  learned of, or the default its deployment was built with. That object does D1
  work anyway, and the result of a query the primary served says so
  (`served_by_primary`), so the object learns where the primary is as a side
  effect. A caller that asked D1 first would pay the long round trip this exists
  to avoid, or reach a replica, which cannot say where the primary is.
- **Keep an object waiting in each colo Cloudflare places objects in.** A slot
  is an object of your class that landed in one of those colos, holding a
  placement marker so it does not cease when idle, and verified by its own
  answer, never by its name. A separate creator learns the colos from where its
  own creations land, makes the slots through a region hint and keeps them, so
  none is created at the moment of need.
- **A stateless object forwards once and teaches its caller.** An object that
  finds itself away from the primary hands the request to the slot beside it,
  and the answer tells the caller where to go next time.
- **A singleton changes hands only inside its own lock.** An object that must be
  the only one acting, such as a serialization lane, is named by one D1 record.
  It admits work only while the record names it, and it hands the record to the
  slot beside the primary while it holds its own lock, so the old holder's last
  unit of work and the new holder's first cannot overlap.

## Glossary

Each word here names one thing, and the code, its log lines and this README use
it for that thing alone.

- **Observation**: an object's own colo, from a fresh `/cdn-cgi/trace` read
  cached per isolate, and the primary's colo, from a D1 result whose
  `served_by_primary` is true. The colo comes from the result's `served_by_colo`
  field, which Cloudflare returns but does not document - the documented fields
  name only the region
  ([D1 result](https://developers.cloudflare.com/d1/worker-api/return-object/)).
  Without it there is no observation, and every object serves where it is. A
  replica's result is no observation of the primary, and an observation older
  than ten minutes counts as none.
- **Observe**: ask where something is without changing it. The observers
  (`SelfColoCache`, `PrimaryObserver`) make an observation from reads the object
  already makes. The app's observe call (`CreatorClass.observe`) asks an object
  where it answers from and which marker it holds; a name that carries a region
  hint and does not exist yet is born by the call, which is how every creation
  is made. A pass's observe step (`observeSlots`, `observeSpares`) makes that
  call on each registered slot and spare.
- **Slot**: an object of a class that holds its placement marker in a colo,
  listed in the registry (`follow_slot`) with when it last answered from there.
  A class has one slot in a colo, its base slot; "slot" alone means that one.
- **Spare**: a further slot of a class beside its base slot in the primary's
  colo, listed in `follow_spare`. Each class keeps the number its configuration
  says (`CreatorClass.spares`).
- **Verified**: an answer from the registered colo qualifies a slot for a
  verification refresh. A spare also needs that colo's placement marker.
  `verifiedAtMs` is the persisted stamp. A write, including a move, can retain a
  higher stamp from an earlier write, so it can be ahead of the reader's clock.
- **Trusted**: whether a reader may use a slot or spare now. `trustedAt` checks
  its stored `verifiedAtMs` against the app's verified window and the reader's
  clock. The registry reads (`readSlots`, `readSlotsIn`) return the rows and
  stamps, so the app calls `trustedAt` before it forwards or hands off. The
  standby lookup also accounts for the release bound
  ([Discover a standby](#discover-a-standby-after-a-missed-accept)).
- **Candidate colo**: a colo the creator keeps a slot of each class in: one a
  creation of its own has landed in, or one a slot was registered in. The
  creator starts knowing none, and a colo stays a candidate once added.
- **Learned**: a candidate colo is learned when a creation lands in it while it
  is no candidate (a pass's `learnedColos`). A colo added because a slot was
  registered there is added, not learned.
- **Gap**: what a class lacks: no slot of the class in a candidate colo or the
  primary's colo, or, with its slot in the primary's colo, fewer spares there
  than it keeps. A pass's report lists each colo where a class has no trusted
  slot (`gaps`), and each class with fewer trusted spares in the primary's colo
  than it keeps (`spareGaps`).
- **Pass**: one run of the creator (`runCreatorPass`), once each cron period,
  under the pass lease.
- **Creation**: one object the creator brings into being. It takes the class's
  next name, writes the creation's intent, and makes the observe call on the
  name with a region hint. It ends as a slot, a spare, or a spent name. Every
  probe and every attempt is a creation.
- **Probe**: a creation through a region hint, made to learn where the region
  hint lands ([Pacing the probes](#pacing-the-probes) says when a class makes
  one).
- **Attempt**: a creation for a gap in the primary's colo, through the region
  hint for the primary's region, beyond the class's probes
  ([Pacing the attempts](#pacing-the-attempts)). A creation whose answer was
  lost is an open intent, and the bound on a class's pass is its budget. The
  release queue's `attempted_at_ms` column keeps its stored name, under
  [Schema changes](#schema-changes): it says when the release was last tried.
- **Budget**: how many names a class's pass takes on beyond its probes
  (`CreatorConfig.budgetPerClassPerPass`). Resolving open intents and attempts
  share it, and the class's releases are held to the same number. A pass's cost
  is sized from it.
- **Intent**: the ledger row a pass writes before a call that can fail midway, a
  creation or a release, naming the object, so the act leaves a record whatever
  becomes of its answer. Its outcome is the row that records how it ended.
- **Open intent**: a creation's intent with no outcome, left by an answer lost
  on the way back. A later pass resolves it by observing the name
  (`readOpenIntents`); a class with one it cannot resolve makes no creation that
  pass.
- **Round**: a pass in which a region hint has no wait standing. A class in act
  with no unresolved intent probes through it.
- **Wait**: a region hint's time until its next round (`follow_hint_wait`),
  under the cap `CreatorConfig.maxBackoffMs`
  ([Pacing the probes](#pacing-the-probes)).
- **Backoff**: a class's wait before its next attempts at the gap in the
  primary's colo (`follow_backoff`), which doubles up to the cap
  ([Pacing the attempts](#pacing-the-attempts)).
- **Shadow** and **act**: the two modes of a class, a lane, and a stateless
  class's forwarding ([Modes](#modes)). Act makes every call that acts on an
  object or on traffic; shadow makes none.
- **Region hint**: the `locationHint` a creation supplies to request a region
  such as `enam`. Cloudflare may place it outside that region. The creator uses
  the colo the object reports.
  [Cloudflare location hints](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint).
  [where.durableobjects.live](https://where.durableobjects.live/) creates
  objects this way and tracks which colos each region hint lands in. Creating
  through a region hint needs no code already running in the target colo. Every
  hint the package's API names is one, except `hintAfter`'s:
  `CreatorClass.observe`'s `hint` and `nameOf`'s `regionHint`,
  `CreatorConfig.regionHint`, `PrimaryPlacement.regionHint`, `D1_REGION_HINTS`,
  and a pass's `regionHints`, `regionHintsAdded` and `regionHintsProbed`.
- **Launch point**: code already running in a colo that can create an object
  there, such as an anchor object whose own fresh observation matches the colo.
  It is the manual fallback for a colo the region hint does not reach.
- **Routing hint**: the object name an answer tells its caller to use next time:
  the slot beside the primary, which the caller caches and addresses directly.
  `hintAfter` gives the one for a request served here, and a forward can answer
  with the slot's name as one. The app applies the mode and cooldown checks
  before sending either routing hint. The standby lookup's `calledName` may be
  one a caller cached.
- **Lane record**: the row naming a singleton's current holder, with a sequence
  number every change compares and swaps, and a change log the same write
  appends to.

## Stateless objects: route, forward once, hint

The caller addresses the name in its isolate's cache, or the deployment's
default, and sends the request with a hop count of zero. It stores any routing
hint the answer carries, and drops its cached name when a call fails, so the
next request falls back to the default.

The object decides before any D1 work, so a forward can never repeat a write it
already made:

- **Forward**: when its observation is fresh, the primary is in another colo,
  the lookup finds a trusted slot of its class there, the hop count is zero, and
  forwarding is in act and outside the cooldown, it hands the request to that
  slot with a hop count of one and returns the slot's answer. Use the slot's
  name as the routing hint if forwarding is still in act and outside the
  cooldown when selecting the hint.
- **Serve**: otherwise it serves the request here before any forward is sent. If
  the request's own D1 results put the primary in another colo, forwarding is in
  act, and `forwardCoolingDown` is false, `hintAfter` uses the same lookup as
  forwarding, with `trustedAt` evaluated when selecting the routing hint. If the
  lookup finds no trusted slot, the answer carries no routing hint and the
  object reports the gap.
- **Never twice**: a request whose hop count is one is served where it lands,
  even by a slot that finds itself away from the primary too, so no request
  bounces between objects.
- **A failed forward fails its request**, since the slot may have run it, and
  holds the object back for `ROUTE_FORWARD_COOLDOWN_MS`, during which it serves
  and hints nothing toward that slot. The object then tries the slot again, so a
  slot that stays dead costs what each object has in flight once per cooldown
  until the registry drops it, instead of failing everything sent its way that
  whole time.

Nothing here decides "the primary has moved". Each request goes where the latest
fresh observation says, so a primary that moves back and forth costs forwards
and cache updates, not a relocation.

## Singleton lanes: admit, redirect, hand off under the lock

The caller addresses its cached name, or the deployment default. On a redirect
it caches the named holder and calls it once; a second redirect in the same call
is logged and dropped, and the next call starts again.

The object, holding its own serialization lock, reads the lane record from the
primary in its first D1 query, uncached:

- **The record names it**: it does the work.
- **It names another object**: it refuses without doing any work and answers
  with a redirect to that holder.
- **There is no record**: it inserts one naming the deployment default with
  `INSERT OR IGNORE`, reads it back, and goes on as above.

After each unit of work, still holding the lock, the holder counts consecutive
observations that put the primary in the same other colo. It swaps the record
only when the lane is in act, the count reaches the threshold, and the lookup
finds a trusted slot of its class in that colo. The handoff's last check of its
target reads the primary, uncached, as required by the release-settle bound in
[The creator](#the-creator-making-and-keeping-slots). The threshold is five by
default, about five minutes for a lane that works once a minute. Its next caller
is redirected. Admission and redirects run in either mode. The threshold is also
the lane's rate limit: a new holder has to see the primary elsewhere that many
times before it hands off again, so a lane changes hands at most once per
threshold. The swap happens while the old holder holds its lock with nothing
else in flight, and the new holder admits work only after reading the swapped
record, so the two never overlap. A change of holder from outside, such as an
operator's, goes through the holder's own handoff call for the same reason.

## The creator: making and keeping slots

The slots are a standing substrate that the router and the lanes assume: a
trusted object of each class in each candidate colo. Moving is cheap because
nothing has to be created at the moment of need. The creator keeps that true,
with no operator step.

The creator is a separate Worker that the app deploys beside itself in each
environment. It runs on a cron trigger and has its own D1 database. It binds the
app's object classes, through Durable Object bindings that name the app's
Worker, and the app's database, which it reads only for where its primary is and
for its lane records. It serves no route.

Each pass, once an hour, runs under a lease in the creator's database, so
invocations that overlap never fill the same gap twice:

- **Locate the primary.** It reads where the app database's primary is, from the
  meta of a read that names no table and carries no session, so the primary
  serves it. A primary in a region none of the creator's region hints names adds
  the region hint for that region, read from the result's `served_by_region`;
  the region hint stays from then on, since the primary may return there. A
  failed read costs the pass only what it would have done for the primary's gap.
- **Observe.** It asks each registered slot where it is, through the app's
  observe call, which only observes and never changes storage, and records the
  answer. A slot that answers from its colo refreshes its verification stamp.
  One that answers from another colo is kept there, in act mode, when that colo
  is a candidate where its class has no slot: the app's mark-in-place call has
  it mark itself where it is, and its registry row moves, recorded as out of the
  old colo and seeded in the new. Otherwise, or when the object does not take
  the mark, it leaves the registry at once; one that does not answer leaves once
  its last answer from its colo is older than the verified window, since a
  single missed answer is not a move.
- **Probe.** A class in act with no unresolved intent makes a creation through
  each region hint in its round and through every region hint while it has a gap
  ([Pacing the probes](#pacing-the-probes)), intent before act. It takes the
  class's next name number, then writes a creation intent under the exact name
  that number makes; a creation whose intent cannot be written does not run, and
  its number stays taken. Then it addresses the name with the region hint and
  asks the new object where it is. An object that landed in a colo where its
  class has no slot becomes a slot. In the primary's colo a probe can also
  become a spare beside an existing slot when the class is short of spares. When
  keeping either one, the creator has it write its placement marker, then
  registers it with the intent's outcome in one batch. A batch that fails may
  have committed with its reply lost, so the object keeps its marker and the
  pass counts it as registered until the pass ends; the next pass finds it
  registered, or resolves its open intent. Any other object holds no storage, so
  it ceases on its own, and the outcome records its name as spent. An intent
  left without an outcome, by an answer lost on the way back, is resolved on a
  later pass by observing the name. A pass that cannot resolve a class's open
  intent makes no creation for that class, probes included, so an outage cannot
  grow the open intents past what one pass opens, its probes and attempts; its
  learning and refilling wait with it. The pass whose creations first fail still
  makes the rest of them.
- **Fill the gap beside the primary.** When a class that acts has no slot in the
  primary's colo, or fewer spares there than it keeps, the pass spends the rest
  of the class's budget there on attempts through the region hint for the
  primary's region, until the colo holds its slot and its spares. A primary
  whose region names no region hint gets none of these attempts: the probes are
  all that reach its colo. Each class's budget bounds those attempts. A class
  whose attempts there fill nothing backs off between attempts, so a colo the
  region hint seldom reaches costs a few attempts a day
  ([Pacing the attempts](#pacing-the-attempts)). The probes do not wait on that
  backoff.
- **Report gaps.** At the end of the pass, it reports each candidate or primary
  colo with no trusted slot for a class. It also reports classes short of
  trusted spares beside the primary. A write can succeed while retaining a stamp
  ahead of the pass's clock, so verification activity can appear in a pass that
  still reports a gap. An occupied place still counts toward the creation limit.
- **Release.** A slot is released only when it is out of the registry, is no
  lane's holder, is not the deployment default, and, for a stateless class, has
  been out of the registry for a day. A release that fails is retried on later
  passes, no more per class per pass than its budget, least recently tried
  first, so releases that keep failing never hold back the rest. Whatever the
  class's own delay, a slot waits at least `LANE_HANDOFF_SETTLE_MS`
  (`src/lane.ts`) out of the registry, timed from after its unregister has
  committed: a handoff that validated it while it was registered commits its
  swap as a separate write, which can land after the pass unregistered it, and
  waiting lets that write land before the release's holder check reads the lane.
  That order holds only when each side reads the primary: the handoff's last
  check of its target, automatic or operator, and the pass's read of the lane
  holders (`CreatorPassDeps.appDb`), each uncached, since a replica can still
  show a slot that left the registry or hide a swap that has committed. The
  bound runs to the swap's commit, including a write that outlives its caller's
  timeout, and is measured from the unregister's stamp: if a pass never sees its
  unregister commit, the stamp stays the one sampled just before it, so the
  bound is the settle time less that batch's own commit time; an app whose
  handoff can commit later than that excludes handoffs through the release.

A pass renews its lease before each step that acts, and checks it again after
every call that acts on an object (a creation, a placement, a release, or the
observe that resolves an open intent), whether the call answered or failed,
before it records anything about it. It stops if another pass has taken the
lease. An object it placed is left as it is, with its intent open for a later
pass to resolve. Observing a registered slot acts on nothing, so the pass does
not renew the lease around it: the stamp an answer leads to never moves a slot's
verification back, and the pass renews the lease before it takes a slot out of
the registry, which it does only while the slot carries the verification the
pass read, and a stamp matches a slot only in the colo its answer came from. It
reads the registry once a pass and applies its own changes to that copy.

A check after a call cannot undo a call that takes effect late, after the lease
lapsed and another pass took over. So each call that writes to an object (a
placement, a mark in place, a release) carries a deadline a tenth of the lease
before the lease lapses, and the object refuses the call once its own clock
reads past it. The margin leaves room for the creator's clock and the object's
to disagree. A refused call is a failed one: its intent stays open for the pass
that holds the lease. A call that failed may still land before its deadline, so
a pass with one keeps its lease until the lease lapses, and empties no object it
made such a call to; a later pass does. Every path that empties an object, the
cleanups included, first checks the names the creator must keep: the app's
protected names and each lane's holder.

**Candidate colos.** The creator assumes nothing about which colos host Durable
Objects or how many there are. Its probes are at most a fixed number a pass, and
most land beside a slot their class has. The day one lands where no creation has
landed before, the colo joins the candidates, every region hint's wait ends, and
the probe is its class's first slot there: Cloudflare places objects there, so
the primary could move there. The slots registered when the creator first runs
are landings too, so their colos are the set it starts from, in either mode. A
colo stays a candidate once added, since the primary may come back to a colo it
left; retiring one is an operator's decision. The ledger records the colo each
creation landed in, which is what a colo's share of the landings, and a colo
none has reached in a long time, are measured from.

**Names.** The creator names an object before it exists, so a name cannot say
which colo it will land in. Each class's names are the adopting app's to choose:
its configuration gives the creator, for each class, how the class's next number
and the region hint it is born through become a name (the store takes it as
`beginCreation`'s `nameOf`). The form this tool recommends is a prefix the app
configures per class, then the region hint's region, then the number, such as
`scheduler-primary-enam-7`: the prefix says what the object is and anything else
the app wants a name to carry, such as which deployment's creator made it, and
the rest says how it was born, never where it is. A name is never reused, so
each class's numbers come from one counter.

A primary's colo that no creation reaches stays a gap, reported each pass. The
fallback is a launch point there, which takes an operator request entering
Cloudflare in that colo.

### Pacing the probes

Most probes land beside a slot their class already has, and teach the creator
nothing. So each region hint's probes are paced by what they teach, under the
same cap as attempts, `CreatorConfig.maxBackoffMs`. The probe rules below apply
to classes in act with no unresolved intent.

- **Rounds.** When a region hint has no wait standing, classes in act with no
  unresolved intent probe through it. An answer counts once the probe reports
  its colo and the pass records the outcome. A round with at least one such
  answer, all from existing candidates, sets an initial wait of two passes or
  doubles the last wait, up to the cap. A round with no such answer leaves the
  wait unchanged.
- **A new colo ends every wait.** Any colo that joins the candidates, where a
  creation landed (a probe, an attempt or one a later pass resolves) or a slot
  is registered, deletes every region hint's wait in the batch that adds it, in
  either mode, and the pass that added it writes no wait afterwards; its own
  rounds stay as they began, so every class in it is paced alike, and the next
  pass's rounds are open to all of them. A region hint just added has no wait,
  so its first pass is a round.
- **A class with a gap probes through every region hint.** A class with no gap
  probes through a region hint only in the region hint's round. A class with a
  gap probes through every region hint on every pass, whatever their waits, as
  it would with no pacing at all. A gap is a colo the pass judges, every
  candidate and the primary's, with no slot of the class, or, with its slot in
  the primary's colo, fewer spares there than it keeps. Nothing about a gap is
  stored: the pass reads it from the registry as it stands before each probe, so
  a probe that fills the class's last gap sends no more probes outside their
  rounds. A pass that cannot read where the primary is judges the candidate
  colos alone. Probes outside a region hint's round are no round and move no
  wait, though one that lands in a new colo still ends every wait.
- **Thresholds, not timers.** A wait ends on the first pass that begins at or
  after it, less half a pass, as with attempt backoff. The time between two
  rounds is a whole number of passes, can run up to a pass past the cap, and
  runs longer when passes are missed. A cap no longer than a pass and a half
  paces nothing, since even a wait of the whole cap would end by the next pass:
  every pass is a round, and no wait is written.
- **Invalid waits.** A wait longer than the cap, or due further ahead than its
  own length, is dropped and the round runs, so a cap since lowered, a clock
  that ran backward or a hand edit never silences the probes. So is a wait set
  before the newest candidate colo joined: the round that set it did not know of
  the colo, as when an older build, which keeps no waits, added it and ended
  none. A pass also deletes the wait of a region hint the creator no longer
  probes through, such as the app's former region hint after a configuration
  change, so the region hint's first round is open if it comes back.
- **Fenced by the lease.** Each write of a wait, and the batch that adds a colo
  and deletes the waits, names the pass lease in its own statements, so a pass
  that stalled and lost its lease cannot put back a wait the pass holding it
  deleted.
- **Shadow** makes no probe, so it doubles no wait, and logs the region hints it
  would probe through. The rest of the pacing's state is kept in either mode: a
  colo a pass adds ends every wait. The pass deletes invalid waits and waits for
  region hints it no longer holds. A pass's report names the region hints a
  class that acts probed through (`regionHintsProbed`), beside every region hint
  the creator holds (`regionHints`).

What the cap bounds is the cost of a steady day: a region hint whose rounds
teach nothing is probed once per class per cap, where it was probed once per
class per pass. It does not bound how long learning a new colo takes. As an
estimate, with independent landings, a one-day cap and two classes: a colo
taking a fifth of a region hint's landings is learned within a day about one
time in three, within three days about three times in four, and within a week
about 19 times in 20, where a probe on every pass learned it within hours. A
primary that moves into a colo no creation has reached does not wait on that:
its colo is a gap from the pass that sees it. An acting class with no unresolved
intent probes through every region hint until the gap closes.

A longer cap lowers the cost of a steady day and slows discovery of new colos. A
persistent gap keeps its class probing at the unpaced rate while it can create.
That rate is the upper bound for probes.

### Pacing the attempts

The attempts at the gap in the primary's colo back off while they fill nothing,
under the same cap, `CreatorConfig.maxBackoffMs`. A pass whose attempts left the
gap open sets its class's backoff: two passes first, so a single pass is
skipped, then twice the last backoff, up to the cap. The class attempts again on
the first pass that begins at or after the backoff ends, less half a pass. The
probes do not wait on it.

- **Its reset.** A pass that finds the class its slot and spares in the
  primary's colo, or in which the class gained or lost a slot anywhere, by a
  creation, a move, a promoted spare or a slot leaving the registry, clears the
  backoff, so the next gap starts without it.
- **An unread primary.** A pass that cannot read where the primary is makes no
  attempts, since it cannot tell which colo they are for, and leaves the backoff
  as it is.
- **Shadow** makes no attempt and sets no backoff, and logs whether it would
  attempt the gap. A slot its class gains or loses still clears the backoff.

A pass creates no more than the bound allows whatever the pacing: per class, one
probe through each region hint and its budget.

### Spare slots in a table of their own

Built: the table, the identity table beside it and the store's statements for
registering, verifying, unregistering and promoting a spare
(`src/spare-store.ts`); the claim reader a
[placement guard](#guard-placement-and-release) reads (`readPlacementClaim`),
which covers spares; the census, which counts them (`src/census.ts`); and the
creator's pass, which keeps each class's spares in the primary's colo, verifies
them by their marker, marks one again where it is when it answers there without
it, takes them out when the primary moves, promotes one when the primary's colo
loses its base slot, and takes out any beyond the class's count, keeping
verified ones first. A spare occupies its place once registered and contributes
to coverage when the pass trusts its stamp at the end. An app sets each class's
count (`CreatorClass.spares`). A caller can discover a trusted standby as
described below. The caller owns execution and its placement audit. An app may
keep spares of a class beside the base slot in the colo its primary is in, and
only there: that is where a request is served and where a lane hands off, so it
is where a colo-mate is worth its observe call. `follow_slot`'s key is
`(class_code, colo)`, which gives every slot of a class in a colo the same
identity, so a spare cannot be a row there, and re-keying that table would need
every reader cut over behind rollback floors. So the registry stays as it is,
holding the base slots, and the spares go in a table of their own, keyed by
name, keeping `object_id` and its uniqueness, which the census reconciles
objects by, with the class, the colo and the stamps as columns and an index on
class and colo. It is a new table, so the change is additive under the rules
below.

- **Where spares live.** The app sets how many spares each class keeps; the
  creator keeps them in the primary's colo, filling them through probes and
  attempts that land there while the class is short of spares. When the primary
  moves, the spares in its old colo leave the spare table and are released by
  the rule above, and the new colo's spares are filled the same way. The number
  of spares never grows with the candidate colos.
- **A name and an object id are each held once.** `follow_slot_name` holds every
  registered slot's name and object id, base slot or spare, each unique.
  Registering a slot writes its row in the batch that registers it, so a name or
  id the other table holds fails the batch whole with no ledger record;
  unregistering removes it the same way, and a promotion leaves it alone.
- **A spare can be promoted.** When the primary colo's base slot leaves the
  registry, a verified spare of the class there moves into `follow_slot` in one
  batch, with its ledger record, so the colo keeps a base slot with no creation.
- **Who reads the new table.** Every reader whose job is to protect or account
  for slots: the [placement guard](#guard-placement-and-release), which protects
  spares through release; the creator's pass, which observes and releases spares
  as it does base slots, and verifies one only while it answers from its colo
  holding the marker placed for that colo; the census; and, once a spare can
  serve as the failover standby, the placement audit. An app's failover reads it
  too, since its standby is a trusted spare beside the primary. A lane's handoff
  reads it, because the object a lane must leave can be the colo's base slot: an
  object Cloudflare moved keeps its row until the creator's next pass, and a
  lane that stopped at that row would wait for the pass beside a trusted spare.
  A forward keeps reading the base slots alone: a stale row costs it a request
  served no closer, which the next pass mends.
- **The order, and what a rollback does.** The store's reads of the new table,
  and each reader above, deploy first, while the table is empty and nothing
  changes. Only then does the creator register a spare. A Worker rolled back to
  a build that does not read the table leaves the spares exactly as they are: an
  older creator neither observes nor releases them, so they keep their markers
  and sit idle, costing nothing, until a creator that reads the table runs again
  and takes them up; an older census accounts for each by its settled ledger
  record; and an older codec does not refuse a spare's name, which only an
  operator's explicit placement call would send, and a spare emptied that way
  still answers from its colo but holds no marker, so the next spare-aware pass
  marks it again where it is, in act mode, or takes it out of the spare table
  for release when it does not take the mark, and the creator fills its place as
  it fills any spare. An older creator writes no identity rows: each deploy of
  this schema fills in the base slots it registered, and a slot it unregistered
  leaves its identity row behind, which holds a name never reused and an id
  derived from that name.
- **Restores.** The table lives in the creator's database beside the registry,
  so a Time Travel restore rewinds the registry and the spares together. Like a
  restored registry row, a restored spare row can name an object whose marker
  was released after the restore point, so a restore checks each spare row
  against its object's marker before the creator acts again.

### Discover a standby after a missed accept

An edge that has never received a response can ask a separate, read-only service
for a standby. The service calls `readPrimary(appDb, reportFailure)` to observe
the app primary. If the observation succeeds, it calls
`readTrustedStandby(creatorDb, input)` with that colo, the class, the name the
edge called, its own configured serving name, the time immediately before the
registry read and the class's verification and release intervals.

For the exact configured name, a trusted spare stays eligible even after the
unreachable base is unregistered. Load that configured name from the
deployment's own configuration independently of the caller. For a different
called name the same registry snapshot must also hold its fresh base
registration. The target always comes from the spare table, in the observed
primary colo, and differs from the called name. The read returns null when no
candidate qualifies. A database failure rejects the read.

Use the returned name only for the request that triggered discovery. Validate
its class and environment naming convention and check its expiry immediately
before addressing it and before dispatch at the receiver, allowing for clock
skew. The spare's last verification anchors its release bound because a creator
can decide to unregister before the registry write becomes visible. A release
delay must outlast outstanding answers, including through restores and
configuration changes. The release delay protects an answer only from receivers
that enforce the [placement guard](#guard-placement-and-release), so every
receiver that can clear a standby's storage enforces it before any answer is
issued. Before rolling back to a receiver without it, stop issuance and let
every outstanding answer expire; the spare-table rollback above covers markers,
not answers. During a restore, stop issuance, drain outstanding answers and
reverify restored markers before resuming. This lookup does not make a timed-out
write safe to retry. An abandonable call must return a target that starts route
work only when its caller selects it. Once execution has been sent, losing its
result cannot authorize another execution.

**Measuring the accept window.** In an adopting deployment, each side recorded
its own elapsed time, joined offline by a per-call ID. Subtracting the object's
handler time from the caller's full RPC time gave a proxy for the accept round
trip. The residual was 68 ms at the median, 249 ms at p99 and 571 ms at p99.9.
The object's entry counters separated its first serving call on an isolate that
had run nothing else from calls on a warmed isolate. Full cold starts had a
median of 144 ms and p99 of 505 ms, with 0.40% exceeding 1,500 ms. Later calls
had a median residual of 64 ms. Some original calls started 2.361 to 8.694
seconds after their caller's 10-second timeout. This proxy includes returning
the result, so the deployment then timed the accept directly, on its eager
accept call, which starts the handler as it returns the target: from the call's
send to the target's arrival, on the caller's clock alone. Over one complete day
it was 56 ms at the median and 715 ms at p99.9, with 0.07% of calls above 1,500
ms and none of the calls it recorded left without an accept or timed out. A
1,500 ms window clears that body by a wide margin. That reading is not a
prepared call's. The eager call starts dispatch before it returns its target. A
prepared call checks its deadline, returns its target, and starts dispatch only
when the caller invokes `result()`. Both invoke `result()`, but preparation puts
that trip on the handler's critical path, out of the time the window leaves for
execution. So take the direct reading on the prepared call itself, and count the
calls that never return a target, before choosing a deployment's window. The
shortest client wait must accommodate the accept window, discovery, and the
standby's cold start and execution before the caller gives up.

### Guard placement and release

`readPlacementClaim(creatorDb, name)` (available in v0.5.0) reports the
creator's claim on a name in one read of its registry and release queue:
`registered` with its class for a base slot or spare, `pending_release` with its
class and `unregisteredAtMs` for a name the creator has unregistered and not yet
released, or `null` for neither. It throws on conflicting claims.

A placement or release receiver that enforces the guard reads the claim from the
primary, uncached, when the call arrives, and refuses:

- any failure to read it;
- a `registered` name;
- placement of a `pending_release` name, which still belongs to the releaser;
- release of a `pending_release` name before the class's release delay has
  passed since `unregisteredAtMs`.

It also refuses your serving names and a lane's current holder, which the
creator's tables do not record, and leaves untouched any storage the placement
protocol does not own. `CreatorConfig.protectedNames` scopes only what the
creator's own passes release; it is not a receiver rule, so an app can still
retire such a name deliberately.

A `null` claim describes the registry and release queue at the moment of the
read and nothing more. The guard cannot see a creator pass or lane handoff
already in flight, an open placement intent, or a standby answer already issued,
so it does not make cleanup of a creator-managed name safe on its own. An
application that cleans up such names outside the creator owns the exclusion
that makes it safe.

## Where the state lives

The tool's state is split by who reads it on a hot path:

- **The app's database: lane records and their change log.** A lane reads its
  record from the primary in the first query of every unit of work. A stale
  replica read could let an old holder work beside the new one, and in another
  database every unit of work would pay a round trip to wherever that database's
  primary is. So the record lives beside the data the lane works on. A handoff
  appends to the change log in the batch that swaps the record.
- **The creator's database: the registry, its spares, the ledger, the modes, and
  the creator's own working state** (the candidate colos, the region hints it
  added, each region hint's wait before its next round of probes, the name
  counter, the open creation intents, the objects waiting for release, each
  class's attempt backoff, and the pass lease). An overdue accept can trigger a
  standby lookup. A stateless object reads the registry and its mode in the
  background, cached, at most once every ten minutes. A lane reads them only
  when its run reaches the threshold. The creator and the audit read them on
  their own schedules. The app binds the creator's database for those reads. Its
  mutation receivers enforce the
  [placement guard](#guard-placement-and-release).

The creator copies each lane change from the change log into the ledger on its
next pass, so the ledger stays the one account of every move. Keeping the
creator's state in its own database lets the tool own that schema and its
migrations, and an app adopts the tool by binding it rather than by carrying the
tool's tables.

## Modes

Each class, each lane, and each stateless class's forwarding has a mode,
`shadow` or `act`, held in the creator's database. One with no row is in shadow,
so nothing acts until its mode is set. A class's mode covers the creator's calls
to its objects. Forwarding and a lane's handoffs move traffic, so each has its
own, and an app can keep slots before it lets anything move.

**What the mode gates:** every call that acts on an object or on traffic - a
creation, a placement, a mark in place, a release, a forward, a routing hint, a
handoff. Act makes them. Shadow makes none.

The creator applies a class's mode itself. A class in shadow gets a creation
forecast under `shadow - would ...`. It lists the region hints the class would
probe through, any due attempt at the primary's gap, and whether open intents
must be resolved first. This is eligibility at the time of the forecast.
Resolving an open intent can spend the budget, and a probe can fill a gap before
an attempt runs. The landing colo is observed after creation. The pass also logs
resolutions and releases it skips. Its report lists classes that would create
(`wouldCreate`) and names it would resolve or release (`wouldRelease`). When
shadow skips a mark in place, the pass removes the slot or spare row and logs
the removal. A shadow class leaves its open intents for a pass in act because
resolving them can keep or empty an object.

The app applies the forwarding and lane modes. `routeRequest`, `hintAfter` and
`handoffColo` take no mode, so the app reads the modes (`readModes`) and makes
no forward, routing hint or handoff while the subject is in shadow. Forwarding
takes a lane code of its own, under the subject kind `lane`.

**What runs in either mode:** the creator keeps its database current. It
refreshes a slot's verification when it answers from its registered colo. A
spare's answer also needs the registered colo's marker. A silent object can keep
its row until the verification window expires. The pass removes rows for objects
it can no longer keep, promotes a spare when the primary's colo loses its base
slot, adds candidate colos and region hints, and copies lane changes into the
ledger. Keeping a slot where it moved requires a mark in place and therefore
act. The app reads the registry and spares even when the class is in shadow, so
these records still have to reflect what the creator observes.

Admission and redirects run in either mode, because they keep a lane single even
when its record was changed by hand. A stateless object sees a mode change
within its registry cache window. The mode table and the ledger store shadow as
1 and act as 2.

## Ledger

Every creation, spent name, verification change, lane change, release, seed and
mode change is a row in the ledger, in the creator's database. Lane changes
reach it from the lane change log, copied once per lane and sequence number.
Each kind's identity is in typed columns the schema requires for that kind, and
the free-text detail is for people only. Where an act can fail midway, its
intent is written first, so a creation whose answer is lost still leaves a
record to resolve. `readLaneModeChanges` gives a lane's mode history for an
interval the mode table's current row cannot speak for. The audit uses
`readLedgerHistory` when it needs to trace an object's registration or release.

## Census

The census (`src/census.ts`) reconciles every object of the app's placed classes
that holds stored data with the registry, the spares and the ledger, by object
id, and with the names the app can put to them. The app lists its namespaces,
reads the creator's tables and supplies the names it knows; the census accounts
for each object as a registered slot, a spare, one waiting for release, one the
ledger created or seeded and has not released, or one the app keeps alive under
its own name. An object nothing else accounts for whose latest ledger record is
an intent with no outcome is reported as unresolved, since an intent says
someone tried and not that the object is theirs. Whatever is left is reported,
as is an object the ledger released that still holds data, and a registered slot
or spare whose object no longer does. The census releases nothing.

## Schema changes

The tool's schemas change rarely. A table a published release created changes
only additively: a new nullable or defaulted column, a new index that is not
unique. Nothing in it is renamed, dropped or retyped, and no constraint on it is
tightened, because a database that release built may exist and that release's
build may still write to it. A value such a table stores keeps its meaning, as
the mode codes do when a mode is renamed, so an older build reads a newer
build's rows as it would have written them. A new table is additive. So every
deploy is windowless. A schema change lands ahead of the code that uses it, the
build before it keeps working against the new schema, and rolling code back
needs no database step. The app applies `lane.sql`'s changes through its own
schema process, and the creator's deploy applies `creator.sql` whole on every
deploy, which is why each statement in it is `IF NOT EXISTS`. A column added to
a table that already exists needs a step of its own that the deploy runs only
when the column is missing.

A table no release has shipped may change in any way until one does. The package
is installed from its releases, so no database a release built holds that table
yet.

The ledger and lane change log grow for the life of the environment. Runtime
statements use indexed access to both. Add new table-bearing runtime statements
to their store's SQL group. List new groups in the relevant database's
`registries` in `src/query-plans.test.ts`. The sweep checks those groups with
[d1-query-plan-gate](https://github.com/curlewlabs-com/d1-query-plan-gate) after
applying the schema files. Deploy-time DDL and backfills run during setup. The
sweep rejects upper-bound-only range seeks and automatic indexes. The scan,
bare-search and post-seek allowances record their specific work and why it is
acceptable. The census and operator tooling can read the whole release queue
outside a creator pass. The due-release read keeps retry order and can walk kept
rows and rows still inside their hold in addition to its result batch.

A statement on the change log, whether the app's or the creator's, searches it
by its key, the lane and then the sequence number. Its writers add a row per
change of holder: the seed, once; the lane's own handoff, at most once per
threshold; and an operator's, by hand.

## What this owns, and what the app supplies

This owns the decisions, as pure functions of observations, registry, lane
record, mode and an injected clock; the creator's logic and its database's
schema; the lane-record schema the app applies to its own database; the
observers; and reference implementations of an anchor and of the placement calls
a slot needs.

The app supplies its own RPCs and envelopes, which carry the hop count, the
routing hint and the redirect; the call that forwards a request to a slot; the
observe and placement calls the creator makes into its objects; the creator
Worker's configuration (which classes, which region hint it starts from, and how
each class names its objects) and its deploy; the launch points for the manual
fallback; and its D1 handle. The test for anything added here is whether it
stays useful with the app swapped for another.

## Operating it

- Choose the region hint for your primary's region. The creator learns the colos
  from where its creations land, starting from the colos of any slots already
  registered; [where.durableobjects.live](https://where.durableobjects.live/)
  tracks which colos each region hint lands in, which its probes should
  rediscover.
- Deploy the creator beside the app in each environment, in shadow. For each
  class, check the forecast's probe region hints, any due primary-gap attempt,
  and whether open intents must resolve first. Switch the class to act when the
  eligible actions match what you want the creator to do. In act, intent
  resolution can use the budget and probes can change which attempts are due.
- A colo the region hint never reaches is a gap to fill by hand, through a
  launch point there.
- **After a Time Travel restore of the creator's database**, the registry, the
  spares, the modes, the lease and each class's name counter are all rewound.
  Keep the creator from acting for the whole recovery (stop its cron, since a
  rewound mode may say act). Before it acts again, set each class's counter in
  `follow_name_counter` at or above the highest number issued before the
  restore, read from a record the restore did not rewind, such as the creator's
  logs, so no name is issued twice; and check each registry and spare row
  against its object's marker.

### Diagnose a D1 outage followed by a primary move

A staging incident showed how to track database availability and object
placement separately. For the placement audit, apply `primaryColoOf` to the
metadata of each application-database result from the object executing the
request or tick, including each result in a batch. Record each usable colo with
its request and observation time.

- **During the outage**, application requests logged a D1 storage-startup error
  and the query metrics stopped reporting activity. Use the application error
  alongside the query metrics. Mark primary placement as unknown when you have
  no usable primary colo for the interval. A region or instance identifier alone
  gives no colo observation.
- **After queries resumed around 00:31 UTC**, a result reported ORD at 00:35.
  The first ATL observation came at 00:36. Record the last observation of the
  old colo and the first of the new one to show when you observed the change. D1
  was already answering when ATL was first observed. The cause of the
  storage-startup error remained unknown.
- **After the ATL observation**, the ORD object forwarded successfully to an ATL
  slot. A later request used a cached routing hint to address an ATL slot
  directly and ran beside the primary. The lane changed holders at 00:40 and ran
  its first ATL tick at 00:41. The tick establishes where the lane ran. Its
  primary colo is unknown in this example. Check the forwarding outcome, then
  compare the receiving object's execution colo with every distinct primary colo
  from its application-database results on that request. Apply the same check to
  direct requests and lane ticks, and record any mismatches. Mark placement
  unknown if the execution colo or usable primary evidence is missing.

To decide whether a standby would help, check the caller's record of an accept,
a missed accept deadline, or an explicit refusal. Trace any standby lookup and
the selected target's execution separately. In this incident, the inspected logs
showed D1 storage-startup errors and contained no standby lookup events. Leave
the accept outcome unknown when the caller lacks evidence to classify it.

After an overdue accept,
[standby discovery](#discover-a-standby-after-a-missed-accept) can help if the
original target can start work only when selected and the caller has yet to send
execution. Discovery reads the same app database. If that read fails or yields
no usable primary colo, record that as the reason discovery ended without a
standby. Record database errors from the selected target against its execution
phase.

## Development

Requires [Bun](https://bun.sh) 1.4.4.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
```

An app passes in its own `fetch`, its D1 result metadata and its clock. The
tests run the stores against real SQLite (`bun:sqlite`). The plan sweep applies
the rules in [Schema changes](#schema-changes) to its registered SQL with
d1-query-plan-gate, a development dependency only.

Use the Linux CI run with its pinned Bun version to adjudicate plan differences.
Bun uses the system SQLite on macOS, which can yield different plan rows.
[Bun SQLite documentation](https://bun.com/docs/runtime/sqlite)

**Nothing here may depend on an app.** The tsconfig's `rootDir` makes the
typecheck refuse any source file the program reaches outside `src/`.

The test script runs `bun test` with `--no-install`, so a test run never fetches
a package, and with the per-test backstop from `src/test-timeout.ts`, whose
comment says why it is what it is.

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT license ([LICENSE-MIT](LICENSE-MIT))

at your option. Releases published under the MIT license alone may also be used
under either license.

### Contribution

By submitting a contribution for inclusion in this project, you agree that it is
dual licensed as above, without any additional terms or conditions.

[where.durableobjects.live](https://where.durableobjects.live/) is cited above
only as evidence of where hinted creations land. Its source is GPL-3.0, so none
of it is copied or adapted here, and none may be.
