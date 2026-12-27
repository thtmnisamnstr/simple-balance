# Running the `ha` database

The operational half of `docs/citus.md`, which has the reasoning and the shape.
This page is what to actually do, and every procedure here was run against a
real three-node Kubernetes cluster rather than written from documentation.

The cluster is PostgreSQL 18 with Citus 14.2, run by Patroni. One Patroni
cluster per Citus group: group 0 is the coordinator, 1..N are workers, and each
group is a primary with streaming standbys. Patroni elects and promotes; Citus
shards and routes. Nothing in this product does either.

## What you are looking at

```sh
kubectl -n <namespace> exec <any database pod> -- \
  patronictl -c /etc/patroni/patroni.yml list
```

```text
+ Citus cluster: sb-simple-balance-db ------+--------------+-----------+----+
| Group | Member                   | Host        | Role         | State     | TL |
+-------+--------------------------+-------------+--------------+-----------+----+
|     0 | sb-simple-balance-db-0-0 | 10.244.2.60 | Leader       | running   |  1 |
|     0 | sb-simple-balance-db-0-1 | 10.244.1.63 | Sync Standby | streaming |  1 |
|     1 | sb-simple-balance-db-1-0 | 10.244.1.61 | Leader       | running   |  1 |
|     1 | sb-simple-balance-db-1-1 | 10.244.2.63 | Sync Standby | streaming |  1 |
+-------+--------------------------+-------------+--------------+-----------+----+
```

**`Sync Standby` is the word to look for.** It means synchronous replication is
in force for that group: a transaction is not acknowledged until that standby
holds it, so promoting it cannot lose an acknowledged write. A group showing
`Replica` instead has fallen back to asynchronous, which happens when no standby
is available — the cluster keeps serving, and the no-loss guarantee is suspended
until a standby is back. That is the trade `database.synchronousReplication`
makes, and §Losing a standby says what to do about it.

`TL` is the timeline. It increases by one on every promotion, which makes it the
quickest way to tell whether a cluster has failed over since you last looked.

Where the application connects is `<release>-db-0`, the coordinator group's
Service. Patroni keeps its Endpoints pointed at whichever pod is currently
primary, so nothing needs redeploying when that changes.

## Adding a worker

Raise `database.workers` and upgrade. Patroni brings up the new group, elects a
primary, and registers it with Citus using `citus_add_node` on its own.

```sh
helm upgrade <release> deploy/helm/simple-balance \
  -f your-values.yaml --set database.workers=3
```

Confirm it joined before doing anything else — a group that exists in Kubernetes
but not in `pg_dist_node` holds no data and will not be given any:

```sh
kubectl -n <ns> exec <coordinator pod> -- psql -U postgres -d simple_balance -tAc \
  "select groupid, nodename, noderole from pg_dist_node order by groupid, noderole"
```

**A new worker starts empty.** Nothing moves to it until you rebalance, so
adding one changes nothing about how the load is spread until the next step.

## Rebalancing

```sh
kubectl -n <ns> exec <coordinator pod> -- psql -U postgres -d simple_balance -tAc \
  "select citus_rebalance_start()"
```

It returns immediately and runs as a background job. Watch it:

```sh
kubectl -n <ns> exec <coordinator pod> -- psql -U postgres -d simple_balance -tAc \
  "select state, details from citus_rebalance_status()"
```

Measured on a cluster holding the whole application schema and almost no rows,
going from two workers to three: **10 shard moves, finished in 31 seconds**,
taking each worker from 286 shard placements to 201, 201 and 184. The unevenness
is normal — the rebalancer moves whole shards and stops when it is close enough.

That figure is the schema moving, not a ledger. What a rebalance costs on a real
dataset is the number an operator would actually want and this has not measured
it; `docs/capacity.md` is the size to assume, and the moves are the same count
either way.

**It does not take writes offline.** Citus moves a shard by logically
replicating it and cutting over at the end, which is why `wal_level` is
`logical` in this chart's Patroni configuration. If that is ever lowered to
`replica`, the rebalancer falls back to blocking writes on the shard it is
moving, and a rebalance becomes an outage rather than a background job.

To stop one: `select citus_rebalance_stop()`. Shards already moved stay moved;
this is safe to do under load.

## What a failover does

Killing the coordinator's primary, which is the case worth having seen:

```sh
kubectl -n <ns> delete pod <coordinator primary>
```

Patroni notices within the TTL (30 seconds by default), promotes the sync
standby, and updates the leader Endpoints. The application's connection string
does not change — it names the Service, and the Service now resolves to the new
primary.

Measured on a pod deleted outright: **the Service pointed at the new primary two
seconds later**, with the ledger intact and every shard still accounted for. Two
seconds is the fast path rather than the guarantee — a pod deleted through the
API tells Patroni on its way out, while a machine that simply stops is noticed
when the leader lock expires, which is what the 30-second TTL bounds.

Two consequences worth knowing:

- **Open connections are dropped.** The application reconnects; a request in
  flight fails. Nothing is half-committed, because synchronous replication means
  the standby already had every acknowledged transaction.
- **The old primary comes back as a standby.** Patroni rewinds it with
  `pg_rewind` rather than recloning, so it is usually back in seconds.

A worker failover is the same, with one addition: Patroni pauses coordinator
traffic across the switchover and calls `citus_update_node`, so the coordinator
learns the new address rather than holding connections to a node that is gone.

## Losing a standby

A group whose standby is gone shows `Replica` or nothing in `patronictl list`,
and the primary keeps serving. This is deliberate — `synchronous_mode_strict`
is off — and it means the no-loss guarantee is suspended while you are in that
state.

If you would rather stop than serve without it:

```sh
kubectl -n <ns> exec <pod in that group> -- \
  patronictl -c /etc/patroni/patroni.yml edit-config -s synchronous_mode_strict=true
```

That is a per-group setting and it makes writes fail while no standby is
available. For most deployments that is the wrong trade; for one where a lost
transaction is worse than an outage, it is the right one.

## Changing PostgreSQL settings

`bootstrap.dcs` in the chart's Patroni ConfigMap applies **once**, when a group
first initializes. After that the cluster owns its own configuration, and
changing the chart does not reach a running database. That is Patroni's design
and it is the right one — a `helm upgrade` should not be able to quietly change
a live database's WAL settings.

To change a running cluster:

```sh
kubectl -n <ns> exec <pod in that group> -- \
  patronictl -c /etc/patroni/patroni.yml edit-config
```

Do it per group. `database.parameters` in values.yaml still matters: it is what
a *newly added* group starts with, so leaving the two disagreeing means the next
worker you add is configured differently from the rest.

## Moving an existing database onto a cluster

A deployment already running this release on a single PostgreSQL has
`0023_citus_distribution.sql` recorded as applied — it ran and did nothing,
because there was no Citus extension to act on. Installing Citus later does not
re-run it.

So the distribution is applied by hand, once. The three tables of `0039`,
reconciliations and what they are made of, refer to accounts, entries and imports
by keys `0023` takes off and puts back, and since `0041` so does a part of a split
that is in an account. Those references come off first, or `0023` stops at the
first of the keys and changes nothing. The last step below gives them back:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -tA -c "
  select format('alter table %s drop constraint %I;', conrelid::regclass, conname)
  from pg_constraint
  where contype = 'f' and (conname = 'transaction_leg_account_owner_fk' or conrelid in
    ('reconciliation'::regclass, 'reconciliation_entry'::regclass, 'statement_balance'::regclass))" |
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1
```

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f drizzle/0023_citus_distribution.sql
```

It is safe to run whatever state the database is in. Without the Citus
extension it does nothing, which is what keeps it harmless on the other two
profiles. On a database that is already distributed it says so and stops — that
gate exists because this page invites you to run the file by hand, and a second
run without it dies on the first statement whose work is already done, with an
error describing the symptom rather than the situation. And it is one
transaction: it either distributes everything or changes nothing.

Then the four tables `0028` added, which `0023` was written before:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
  -c "set local citus.multi_shard_modify_mode = 'sequential'" \
  -c "select create_reference_table('auth_agent_client')" \
  -c "select create_reference_table('auth_agent_refresh')" \
  -c "select create_reference_table('auth_agent_access')" \
  -c "select create_reference_table('auth_agent_consent')"
```

And the five tables added since that are distributed with the rest of the
ledger: proposed changes (`0030`), transfers somebody turned down (`0032`), tags
(`0037`), saved filters (`0038`) and the days somebody's months start on
(`0042`). The second and the last already have their owner in their primary key:

```sh
for table in change_proposal declined_transfer tag saved_filter month_start; do
  key=()
  if [ "$table" != declined_transfer ] && [ "$table" != month_start ]; then
    key=(-c "alter table $table drop constraint ${table}_pkey" \
      -c "alter table $table add primary key (user_id, id)")
  fi
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
    -c "set local citus.multi_shard_modify_mode = 'sequential'" \
    -c "alter table $table drop constraint ${table}_user_id_auth_user_id_fk" \
    "${key[@]}" \
    -c "select create_distributed_table('$table', 'user_id', colocate_with => 'user_preferences')" \
    -c "alter table $table add constraint ${table}_user_id_auth_user_id_fk foreign key (user_id) references auth_user (id) on delete cascade"
done
```

And the three of `0039`, and then the references the first step took off, which are
read out of the migrations so that they are written down once. Each of the three
already has its owner in its primary key:

```sh
for table in reconciliation reconciliation_entry statement_balance; do
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
    -c "select create_distributed_table('$table', 'user_id', colocate_with => 'user_preferences')"
done
grep -h 'FOREIGN KEY' drizzle/0039_reconciliation.sql drizzle/0041_split_parts_in_accounts.sql |
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
    -c "set local citus.multi_shard_modify_mode = 'sequential'" -f -
```

A cluster that was already distributed when it upgraded has nothing to do here:
the migrations did it. Without these steps the application still works, but
those twelve tables stay on the coordinator alone.
`select citus_table_type, count(*) from citus_tables group by 1` should answer
25 distributed and 18 reference.

**Take a dump first.** It rewrites fourteen primary keys and rebuilds every index
on them, and while it is atomic, an `ALTER TABLE` that takes a lock on
`posting` for the duration is not something to meet unprepared.

## Before the first start against a cluster

**Raise the startup budget, or the migration cannot finish.**

`0023_citus_distribution.sql` runs at startup like every other migration, under
the advisory lock, inside one transaction. On a cluster it rewrites fourteen
primary keys and rebuilds every index on them, and on a large ledger that is
minutes rather than seconds.

The chart's startup probe allows `periodSeconds: 5 × failureThreshold: 60` — five
minutes. Exceed it and Kubernetes kills the pod; the transaction rolls back, the
pod restarts, the migration begins again, and it is killed again. **That loop
never completes and never explains itself**: each individual event looks like a
slow start rather than a budget that is too small.

There is no maximum on `failureThreshold` in `values.schema.json`, so this is a
values change and nothing else:

```yaml
server:
  startupProbe:
    periodSeconds: 5
    failureThreshold: 720 # an hour, for the first start only
```

Put it back afterward. A startup budget of an hour on a steady deployment means
a pod that is genuinely wedged takes an hour to be replaced.

**How long it takes, measured.** The cost is essentially the row count in
`posting`, and it is close enough to linear to plan with:

| Postings | One node, no workers | Coordinator and two workers |
| --- | --- | --- |
| 207,000 | 11s | |
| 661,000 | 20s | 13s |
| 2,150,000 | 53s | |
| 6,610,000 | 142s | 106s |

Taken on a laptop, against datasets built by `scripts/capacity/seed.mjs` at
1/1000 down to 1/10 scale, each dumped from a single PostgreSQL and restored into
Citus before being distributed. A straight line through the single-node points
above 660,000 fits them to within 4.5% and gives **49,000 postings a second**;
the three-node cluster manages **64,000**, because the shard creation
parallelizes across nodes and the work is not network-bound on one machine.

Extrapolating to the capacity target `docs/capacity.md` measures — 66,100,000
postings, ten thousand people — that is **about 23 minutes on one node and 17 on
three**. The hour suggested above is therefore two to four times the projection,
which is the right side to be on: a cloud cluster has slower links between nodes
than a Docker bridge and usually faster disks, and neither effect is measured
here.

Two honest limits. The largest dataset timed is a tenth of the capacity target,
so the last step to 66 million is arithmetic rather than observation — the
linearity over the measured tenfold range is what makes it worth quoting. And
the machine is a laptop: treat the shape as transferable and the absolute
numbers as this hardware's. An operator with a ledger materially larger than the
capacity target should still dump, restore somewhere disposable, and time it.

## Backups

`pg_dump` against the coordinator, exactly as for a single database — Citus
makes the shards an implementation detail and a dump taken here restores into a
single PostgreSQL, or into a cluster with a different number of workers.

```sh
kubectl -n <ns> exec <coordinator primary> -- \
  pg_dump -U postgres -Fc simple_balance > simple-balance.dump
```

Check it before you rely on it — `docs/upgrades.md` has the reasoning and the
one-line `pg_restore --list` that does it.

**Do not back up a worker directly.** A worker's shards are meaningless without
the coordinator's metadata, and restoring one on its own produces a database
full of tables named `posting_102153` that nothing will ever read.

## Rebuilding the image

`deploy/docker/citus.Dockerfile` pins three things that move independently: the
PostgreSQL base by digest, the Citus version and its source checksum, and the
Patroni version. Raise them together and deliberately.

The PostgreSQL headers the extension compiles against are held to the base's own
`PG_VERSION`, so raising the digest moves both. A build that stops at `apt-get
install` saying that version of `postgresql-server-dev-18` was not found means
the package repository has dropped it, and raising the digest is the fix.

The build reads the binary it produces and fails if the extension references
libcurl without linking it — which is the failure PostgreSQL 18 introduces,
because its `pg_config.h` defines `HAVE_LIBCURL` for its own OAuth support and
Citus's `--without-libcurl` then produces a library that cannot load. The
comment in the Dockerfile has the whole story.

`.github/workflows/citus-image.yml` builds it on every change and starts it
before publishing, checking that Citus is loaded, that statistics collection is
off, and that the collation is glibc's rather than musl's.

**Bumping the PostgreSQL major version is not an image bump.** A major version
cannot read the previous major's data directory; that is a dump, a new cluster
and a restore. It is why this image has no `latest` tag.

## Uninstalling, and the state that used to outlive it

**This was a defect and it is fixed. What follows is what the chart now does,
and what to do if you turned the fix off or it could not run** — because the
symptom it prevents has no recovery in place, and recognising it is still worth
knowing.

Patroni keeps its cluster state in Kubernetes objects it creates itself at
runtime, not in anything the chart ships: endpoints named
`<release>-simple-balance-db-<group>`, and `-config`, `-sync` and `-failover`
beside them. Helm deletes what it created, and it did not create these, so on
its own **`helm uninstall` leaves them**, and they survive into whatever is
installed next under the same release name.

What that does to a reinstall — where nothing removes them, which is every
install before this one and any install with the cleanup turned off — is
specific and silent. The `-config` endpoint is left carrying

```yaml
annotations:
  initialize: ""
```

and Patroni reads the *presence* of `initialize` as "this cluster already
exists, so do not bootstrap — wait for a leader". The value is empty, so no
member can claim leadership from it either. Every database pod then logs this,
every ten seconds, forever:

```text
INFO: Lock owner: ; I am <release>-simple-balance-db-0-0
INFO: waiting for leader to bootstrap
```

The pods stay `Running` and `0/1`. Nothing crashes, nothing backs off, no event
says anything is wrong, and the application pods sit in their own restart loop
against a database that will never come up. There is no signal anywhere that
points at Patroni, which is why this is written down: the reasonable conclusion
from the outside is that the chart is broken.

**Deleting the PersistentVolumeClaims is not the fix, and is the trap.** It is
the obvious thing to reach for and it is what *produces* the deadlock, because
the state then describes a cluster whose data is gone. Once a pod is in that
loop the only recovery is to **delete the namespace**, which takes the endpoints
with it:

```sh
helm uninstall <release> -n <namespace>
kubectl delete namespace <namespace>
```

### What the chart does about it now

`helm uninstall` runs a Job that deletes the objects Patroni created for that
release, so the next install under the same name bootstraps a new cluster
instead of waiting forever for a leader. It is on by default
(`database.patroniCleanup.enabled`) and it only exists where
`database.enabled` is `true`, so a values file that does not run the database
renders exactly what it rendered before.

Four things about it are worth knowing, because each is a decision that could
have gone the other way and would have been worse:

- **It is a `post-delete` hook, not a `pre-delete` one.** Helm runs `pre-delete`
  before it deletes anything, so at that moment every database pod is still
  running — and Patroni's leader rewrites `initialize` and the config object
  within one `loop_wait`, ten seconds. A `pre-delete` hook would delete four
  objects and be handed them straight back. `post-delete` runs after the
  resources are gone, which is the only point at which deleting them sticks.
- **A hook that cannot run does not strand the release.** Helm returns a
  `pre-delete` failure before it deletes anything, so a broken one would refuse
  the uninstall outright and leave a release nobody can remove. A `post-delete`
  failure is *collected* instead: the resources are deleted, the release history
  is purged, and `helm uninstall` exits non-zero saying so. What is left behind
  is the four endpoints — which is exactly the old behaviour, and the namespace
  delete above still recovers it. The fix fails safe by construction rather than
  by a fallback somebody has to maintain.
- **Under Pulumi that non-zero exit is still a failed `destroy`, and the
  recovery is not another `destroy`.** Helm returns the collected error, and
  `k8s.helm.v3.Release` hands it straight back, so `pulumi destroy` stops with
  the Release in state although the release is gone from the cluster. Running
  `destroy` again does not help: the history was purged before Helm returned, so
  the second uninstall answers `release: not found`. Clear it with

  ```sh
  pulumi stack --show-urns | grep 'helm.sh/v3:Release'
  pulumi state delete <that urn>
  pulumi destroy
  ```

  and the rest of the stack comes down normally. If you are tearing down the
  whole cluster rather than one release, the tidier answer is to decline the
  hook first — `database.patroniCleanup.enabled: false` — because the endpoints
  go with the namespace and there is nothing for it to clean up.
- **It waits for the database pods to be gone before it deletes anything.**
  Helm does not wait for pods on uninstall and the pods have a sixty-second
  grace period, so a Job that deleted immediately would lose the same race the
  `pre-delete` hook loses.
- **It matches this release and cannot reach a neighbour.** It selects by the
  labels Patroni itself writes onto every object it creates —
  `app.kubernetes.io/instance`, which is the release name, and `cluster-name`,
  which contains it — never by a name prefix or a wildcard, which would match a
  sibling release in the same namespace. It skips anything labelled
  `managed-by: Helm`, deletes by exact name, and treats a 404 as success, so
  running it against a release whose objects are already gone does nothing at
  all.

**When to turn it off, and what you are choosing.**
`database.patroniCleanup.enabled: false` is there for one real flow.
Reinstalling over an intact set of claims is a normal restart — Patroni finds
the cluster it left, a member takes the leader lock, and the data comes back —
and with the cleanup on, that reinstall finds no config object and rebuilds the
dynamic configuration from the chart's `bootstrap.dcs`. Anything applied with
`patronictl edit-config`, which [above](#changing-postgresql-settings) is yours to own
rather than the chart's, is silently reverted. If you rely on that, turn the
cleanup off — and then the deadlock above is yours to avoid, because the
endpoints will outlive the uninstall exactly as they used to. Turning it off is
the right switch for this; `helm uninstall --no-hooks` is not, because it
disables every hook the chart has.

**That reinstall path has a second problem the cleanup does not cause and does
not fix.** `helm uninstall` deletes the release Secret, and the chart recovers
the four database passwords by reading that Secret back. A reinstall therefore
generates new passwords against a data directory whose roles still hold the old
ones. Pin them in values before relying on reinstall-over-intact-claims,
whichever way you set the cleanup flag.

## When something is wrong

| What you see | What it usually is |
| --- | --- |
| `Could not take out TTL lock`, forever | Patroni cannot find the objects it expects, so it tries to create them and collides with ones that already exist. Check that every Service carries the `cluster-name` label matching the Patroni scope |
| `failed to bootstrap from leader`, in about a millisecond | The leader published no connection URL. Almost always the leader Service has acquired a selector, which hands its Endpoints to Kubernetes and overwrites what Patroni wrote there |
| The Service has the right address and refuses every connection | The Service port is named and Patroni's endpoint port is not. Kubernetes matches them by name |
| `fe_sendauth: no password supplied` naming a worker | `pg_dist_authinfo` has no row for the role running the statement. The post-install Job writes one for the application role; re-run it with `helm upgrade` |
| `waiting for leader to bootstrap`, forever, on every pod, after a reinstall | Patroni's state outlived `helm uninstall` and the data did not. The chart's cleanup hook prevents this and is on by default, so reaching it means the hook was turned off or could not run — the hook's own failure says which. Nothing recovers it in place: delete the namespace, per [uninstalling, and the state that used to outlive it](#uninstalling-and-the-state-that-used-to-outlive-it) |
| `helm upgrade` fails with `conflict with "Patroni"` | Something in the chart is claiming a field Patroni owns. The chart must not ship Endpoints objects |
