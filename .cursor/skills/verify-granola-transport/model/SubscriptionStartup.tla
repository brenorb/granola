---- MODULE SubscriptionStartup ----
EXTENDS FiniteSets
CONSTANT Broken
VARIABLES starts, opened, keyLive, outcome
vars == <<starts, opened, keyLive, outcome>>
Relays == {1, 2}

\* startTradeSubscription starts both isolated AUTH connections before awaiting.
Init ==
  /\ starts = [relay \in Relays |-> "pending"]
  /\ opened = {}
  /\ keyLive = TRUE
  /\ outcome = "starting"

FinishStart ==
  \E relay \in Relays, result \in {"open", "failed"} :
    /\ starts[relay] = "pending"
    /\ starts' = [starts EXCEPT ![relay] = result]
    /\ opened' = IF result = "open" THEN opened \cup {relay} ELSE opened
    /\ UNCHANGED <<keyLive, outcome>>

\* Promise.allSettled completes before stop() closes sockets and clears the key.
CleanupFailedStart ==
  /\ outcome = "starting"
  /\ \E relay \in Relays : starts[relay] = "failed"
  /\ Broken \/ \A relay \in Relays : starts[relay] # "pending"
  /\ opened' = {}
  /\ keyLive' = FALSE
  /\ outcome' = "failed"
  /\ UNCHANGED starts

ReturnSubscription ==
  /\ outcome = "starting"
  /\ \A relay \in Relays : starts[relay] = "open"
  /\ outcome' = "live"
  /\ UNCHANGED <<starts, opened, keyLive>>

StopSubscription ==
  /\ outcome = "live"
  /\ outcome' = "stopped" /\ opened' = {} /\ keyLive' = FALSE
  /\ UNCHANGED starts

Done ==
  /\ outcome \in {"failed", "stopped"}
  /\ \A relay \in Relays : starts[relay] # "pending"
  /\ UNCHANGED vars

Next == FinishStart \/ CleanupFailedStart \/ ReturnSubscription
        \/ StopSubscription \/ Done

CleanupDrainsStarts ==
  outcome \in {"failed", "stopped"} =>
    /\ \A relay \in Relays : starts[relay] # "pending"
    /\ opened = {}
    /\ ~keyLive
====
