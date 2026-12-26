module billing_refetch {
  // ==================================================================
  // The tie path of billing_sync_2ev, with the refetch and the write that
  // follows it as SEPARATE transitions. billing_sync_2ev treats them as one
  // step, so it cannot show a slow refetch response landing after another
  // handler has stored a newer state.
  //
  // Start: the row already holds version 1 from an event in second 1.
  // Event 1 (version 2) shares that second, so it ties. Event 2 (version 3)
  // falls in the same second or the next one.
  //
  // policy "force": write the refetch response unconditionally.
  // policy "cas":   read the row revision before the refetch, write only if
  //                 it is unchanged, otherwise refetch again.
  // ==================================================================

  var policy: str
  /// Second in which event 2 was created (event 1 is always second 1).
  var created2: int
  var truth: int

  var mirrorVersion: int
  var mirrorCreated: int
  var revision: int

  /// "idle" -> "fetched" -> ("done" | "tied" -> "refetched" -> "done")
  var phase: int -> str
  /// Latest API response held by the handler.
  var snap: int -> int
  /// Row revision read before the refetch.
  var seenRevision: int -> int

  pure val EVENTS = Set(1, 2)
  def createdOf(e: int): int = if (e == 1) 1 else created2

  action init =
    nondet p = Set("force", "cas").oneOf()
    nondet c = Set(1, 2).oneOf()
    all {
      policy' = p,
      created2' = c,
      truth' = 1,
      mirrorVersion' = 1,
      mirrorCreated' = 1,
      revision' = 1,
      phase' = EVENTS.mapBy(_ => "idle"),
      snap' = EVENTS.mapBy(_ => 0),
      seenRevision' = EVENTS.mapBy(_ => 0),
    }

  action keepConfig = all { policy' = policy, created2' = created2 }
  action keepRow = all {
    mirrorVersion' = mirrorVersion,
    mirrorCreated' = mirrorCreated,
    revision' = revision,
  }
  action writeRow(e: int): bool = all {
    mirrorVersion' = snap.get(e),
    mirrorCreated' =
      if (createdOf(e) > mirrorCreated) createdOf(e) else mirrorCreated,
    revision' = revision + 1,
  }

  /// Stripe changes the subscription and emits the next event.
  action emit = all {
    truth < 3,
    truth' = truth + 1,
    phase' = phase, snap' = snap, seenRevision' = seenRevision,
    keepRow, keepConfig,
  }

  /// Handler starts: event e (version e + 1) exists, first retrieve.
  action deliver(e: int): bool = all {
    phase.get(e) == "idle",
    truth >= e + 1,
    phase' = phase.set(e, "fetched"),
    snap' = snap.set(e, truth),
    seenRevision' = seenRevision,
    truth' = truth, keepRow, keepConfig,
  }

  /// The guarded write. On a tie, read the row revision instead.
  action guardedWrite(e: int): bool = all {
    phase.get(e) == "fetched",
    if (createdOf(e) > mirrorCreated) all {
      writeRow(e),
      phase' = phase.set(e, "done"),
      seenRevision' = seenRevision,
    } else all {
      keepRow,
      phase' = phase.set(e, if (createdOf(e) == mirrorCreated) "tied" else "done"),
      seenRevision' = seenRevision.set(e, revision),
    },
    snap' = snap, truth' = truth, keepConfig,
  }

  action refetch(e: int): bool = all {
    phase.get(e) == "tied",
    phase' = phase.set(e, "refetched"),
    snap' = snap.set(e, truth),
    seenRevision' = seenRevision,
    truth' = truth, keepRow, keepConfig,
  }

  action commitRefetch(e: int): bool = all {
    phase.get(e) == "refetched",
    if (policy == "force" or seenRevision.get(e) == revision) all {
      writeRow(e),
      phase' = phase.set(e, "done"),
      seenRevision' = seenRevision,
    } else all {
      keepRow,
      phase' = phase.set(e, "tied"),
      seenRevision' = seenRevision.set(e, revision),
    },
    snap' = snap, truth' = truth, keepConfig,
  }

  action settled = all {
    truth == 3,
    EVENTS.forall(e => phase.get(e) == "done"),
    phase' = phase, snap' = snap, seenRevision' = seenRevision,
    truth' = truth, keepRow, keepConfig,
  }

  action step =
    nondet e = EVENTS.oneOf()
    any {
      emit,
      deliver(e),
      guardedWrite(e),
      refetch(e),
      commitRefetch(e),
      settled,
    }

  val quiescent = truth == 3 and EVENTS.forall(e => phase.get(e) == "done")
  val convergence = quiescent implies mirrorVersion == 3

  val convForce = policy == "force" implies convergence
  val convCas = policy == "cas" implies convergence
}
