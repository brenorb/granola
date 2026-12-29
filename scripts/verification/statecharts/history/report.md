# OrderRetry

TLC reached 18 states and 24 steps. The chart draws 14 states and 16 arrows.
The view hides 5 steps, so the chart does not draw them.

## NoOvertakenSend breaks
The shortest path has 4 steps:
0. Awaiting query
1. Relay returns nothing: No cancellation selected
2. Position check allows send: Send allowed
3. Cancellation ACK [space available]: Send allowed · cancellation retained
4. Hand event to relay: Open order sent · cancellation retained

## NoForgottenCancellation breaks
The shortest path has 4 steps:
0. Awaiting query
1. Cancellation ACK [cache full]: Awaiting query · cancellation skipped
2. Relay returns nothing: No cancellation selected · cancellation skipped
3. Position check allows send: Send allowed · cancellation skipped
4. Hand event to relay: Open order sent · cancellation skipped

## Rules that hold
SelectedCancellationBlocks, NoDeadlock
