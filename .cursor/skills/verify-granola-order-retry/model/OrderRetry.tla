---- MODULE OrderRetry ----
CONSTANT Broken
VARIABLE s

\* The first open attempt awaits a query. A retry has already succeeded
\* and the cancel is awaiting its ACK. If full, all slots are unrelated.
\* cached/selected refer only to the newer cancellation, never the open.
Init ==
  \E full \in BOOLEAN :
    s = [step |-> "query", full |-> full, ack |-> FALSE,
         cached |-> FALSE, selected |-> FALSE, stale |-> FALSE,
         handedOffAfterAck |-> FALSE]

\* The older attempt registered before its first await. A cancellation
\* invalidates it even if the display cache cannot admit this address.
RecordAck ==
  /\ s.step \in {"query", "checked", "connecting"} /\ ~s.ack
  /\ s' = [s EXCEPT !.ack = TRUE, !.cached = ~s.full, !.stale = TRUE]

\* The old retry's query omits both events. currentProjection reads the
\* retained head in the continuation after parseProjections returns.
SelectHead ==
  /\ s.step = "query"
  /\ s' = [s EXCEPT !.step = "checked", !.selected = s.cached,
           !.stale = @ \/ s.cached]

\* beforeSend and relays.publish run in the same turn. Broken removes
\* assertCurrent at both dispatch boundaries, leaving the checks unchanged.
Blocked == ~Broken /\ s.stale
HandOff ==
  /\ s.step = "checked"
  /\ s' = [s EXCEPT !.step = IF Blocked THEN "blocked" ELSE "connecting",
           !.handedOffAfterAck = s.ack /\ ~Blocked]

\* One representative relay. ensureRelay can resolve after another ACK.
Send ==
  /\ s.step = "connecting"
  /\ s' = [s EXCEPT !.step = IF Blocked THEN "blocked" ELSE "sent"]

Done == s.step \in {"blocked", "sent"} /\ UNCHANGED s
Next == RecordAck \/ SelectHead \/ HandOff \/ Send \/ Done

NoForgottenCancellation == ~(s.step = "sent" /\ s.ack /\ ~s.cached)
NoOvertakenSend == ~(s.step = "sent" /\ s.ack /\ s.cached)
SelectedCancellationBlocks == ~(s.step = "sent" /\ s.selected)
NoStaleHandoff == ~s.handedOffAfterAck
NoSpuriousBlock == ~(s.step = "blocked" /\ ~s.ack)
====
