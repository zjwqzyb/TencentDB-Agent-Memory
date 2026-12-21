# L1 evidence-preserving replacement

Status: accepted for the local implementation.
Date: 2026-11-06.

L1 similarity scores and model proposals cannot establish event identity or
authorize deleting an existing fact. Runtime gates therefore compare actual
source lineage, claim authority, business metadata, event time and scope.
Literal duplicates can union their sources only with a known compatible
project, version and applicability. Unknown scope may support an exact
same-evidence retry, but cannot authorize replacement. Changed facts require
explicit supersession and a strictly later event; uncertain facts coexist with
an unresolved conflict. Conditions, negation, exceptions and lifecycle phases
remain independent evidence.

A replacement is one backend transaction with full revision tokens, covering
the new metadata, indexes and predecessor deletion. The append-only archive and
prepared predecessor snapshots precede that transaction. A separate completion
receipt follows it, enabling recovery without destroying prepared evidence.
An incomplete commit is visible as a failure and retains the L1 checkpoint.
Archive readers calculate replacement chains before applying session filters.

SQLite implements a real transactional CAS. MongoDB requires transactions and
has no destructive nontransactional fallback. TCVDB lacks multi-record CAS in
this interface and refuses destructive replacements. Local file mode uses an
exclusive process lock; abandoned locks require reconciliation. These choices
prefer retained facts and recoverable failure over guessed success.

The internal `sharedSessions` inventory authorizes only the specified session
IDs and keys. The writer also verifies every historical source session in an
aggregate, while team, user, agent and task stay exact. Batch recall receives no
implicit cross-session permission.

This does not publish generated claims or grant execution authority. Candidate
publication, status-aware retrieval, distributed job ownership and historical
shadow rebuilding remain separate tasks under the parent specification.

See `docs/agents/memory-l1-merge.md` and
`outputs/memhub-l1-merge/20261105-local/` for contracts and verification.
