## Change and evidence

What changes for users? Which [success criteria](https://github.com/brenorb/granola/blob/main/AGENTS.md#success-criteria) could get worse?

## Before and after

Identify both revisions, workload, environment, sample size and evidence.
Add a row for each affected subsystem. Mark missing evidence as unknown.

| Outcome or subsystem | Metric, unit and target | Baseline | Candidate | Change | Verdict and evidence |
| --- | --- | --- | --- | --- | --- |
| Whole user journey | | | | | |
| Intended improvement | | | | | |
| Possible regression elsewhere | | | | | |

Include failures and timeouts in attempt counts. For timings, give the median,
range and matched pairs improved / tested. Separate local, simulated and live results.

## Design review

Describe relevant changes against the [design principles](https://github.com/brenorb/granola/blob/main/AGENTS.md#design-principles).

- Who must users trust? What can observers infer from data, timing or retained connections?
- How are consent, key control, settlement evidence and recovery preserved on failure or retry?
- What extra messages, dependencies or compatibility limits are needed, and why?

State the overall verdict, who bears each cost and what remains untested.
Flag proposed changes to core guarantees for Breno.
