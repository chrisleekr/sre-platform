# Triage engine

Choose which model investigates your incidents, cap what it may spend, and see what it cost.

For what the engine actually does with an incident, see
[How triage works](../understand/triage.md).

## One provider per deployment

The platform runs exactly one model provider. You pick Claude or OpenAI; there is no automatic
failover to the other. If the provider is unreachable the platform says so and retries, rather than
quietly answering from a different model with different behaviour.

Changing the provider or model takes effect on the next investigation. You do not need to restart
anything. An investigation already in flight finishes on the settings it started with.

## Where it is configured

Everything the engine runs on is installation-wide and is set under **Platform administration** →
**Platform settings**, which only a platform administrator can open. A workspace's own Settings page
covers the workspace name, sign-in methods, and members; it does not touch the engine.

The **Investigator model** card sets the runtime (Claude Agent SDK or OpenAI Chat Completions),
provider, model ID, maximum turns, authentication, and your own per-million-token prices for input,
output, cache read, and cache write. Credentials are write-only. You can replace one, but the
platform will never show it back to you, and they are encrypted at rest. How a saved value resolves
against its environment fallback is described once in [Platform settings](settings.md); the
administration area as a whole is described in [Platform administration](administration.md).

### Environment fallback

Environment variables are a bootstrap convenience for a fresh deployment. Once a value is saved in
Platform settings, the saved value wins and the environment variable is ignored.

| Variable | Purpose |
| --- | --- |
| `LLM_PROVIDER` | Which runtime to start with: `claude` or `openai`. |
| `ANTHROPIC_API_KEY` | Claude with an API key. |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude with a subscription token. |
| `ANTHROPIC_MODEL` | Claude model identifier. Defaults to `claude-opus-5-6`, which needs 30-day data retention on the Anthropic account. |
| `OPENAI_API_KEY` and `OPENAI_MODEL` | OpenAI. Both are required together. |
| `ANTHROPIC_MAX_TURNS` / `OPENAI_MAX_TURNS` | Evidence-gathering rounds before the engine must conclude. Default 8. |
| `TRIAGE_JOB_DEADLINE_MS` | Ceiling on one investigation attempt, in milliseconds, measured from when the worker claims the job. When it passes, the engine is cancelled, the attempt is recorded as failed and retried once; a second timeout dead-letters the job. Default 900000 (15 minutes). |
| `TRIAGE_CONTEXT_WINDOW_MIN` | How far back the opening evidence pull reaches, in minutes. Default 60. |
| `TOOL_RESULT_MAX_CHARS` | Size cap on a single piece of evidence shown to the model. Default 6000. |
| `EVIDENCE_BUDGET_CHARS` | Starting size cap on the evidence carried into a continued investigation. Default 24000. Change it in Settings; this value applies only until a setting is saved. |
| `EVIDENCE_ROW_LIMIT` | Starting ceiling on how many past tool results one investigation reads back from storage, newest first. Default 1000. Change it in Settings; this value applies only until a setting is saved. |
| `TRANSCRIPT_BUDGET_CHARS` | Size cap on the conversation history carried into a continued investigation. Default 24000. |
| `RUNBOOK_SEED_SCORE_FLOOR` | How similar a past incident must be before it is offered as a lead. Default 0.75. |
| `DASHBOARD_BASE_URL` | Your dashboard address, so incident links work in Slack. Unset means no link. |

The two budget caps drop the oldest material first, so a long-running incident keeps its most recent
context.

### Upgrading to the Claude Opus 5.6 default

A Claude deployment with no saved runtime and no `ANTHROPIC_MODEL` moves from `claude-opus-4-8` to `claude-opus-5-6` when you upgrade. A saved runtime or an explicit `ANTHROPIC_MODEL` is unaffected.

If your Anthropic organization uses zero data retention, choose a model that supports it, for example `ANTHROPIC_MODEL=claude-opus-5-5`, before you upgrade. Otherwise the Claude API rejects the requests and investigations fail. Correcting the model afterwards does not rerun the failed jobs. Use the [Work queue](../dashboard/work-queue.md) page to find the affected incidents, then select **Retry investigation** on each incident page.

Longer progress notes that the model writes between tool calls may no longer appear in the incident timeline, because newer Claude models return them in a form the platform does not show. Tool steps and conclusions still appear.

## Measuring a model, prompt or gate change

Nothing in a live deployment tells you whether a change made conclusions better, so replay recorded investigations before and after it. A replay case holds one past investigation's recorded evidence and the outcome and cause a person confirmed. The replay gives the investigation only that evidence, with no connector tools, then reviews the result as production does and reports how many cases matched on outcome and on cause.

Cases contain production data. They are written to a directory inside the triage worker that git ignores, or to the directory named by `INVESTIGATION_REPLAY_CASES`. The export prints the path it wrote.

Export a case from a database that holds the run. The export only reads:

```bash
DATABASE_URL=<database url> bun apps/triage-worker/src/evals/export-replay-case.ts --run <investigation_run_id> --name <case-name> --cause <keyword>
```

The alert comes from the run's job record. Finished jobs are pruned, so for an older run it is rebuilt from the alert the incident stored.

Open the case file and correct `expected` if the stored outcome was wrong. Every `causeKeywords` entry must appear in the replayed leading hypothesis or summary for the cause to count.

Run the replay against a local development database, which supplies the model settings:

```bash
bun apps/triage-worker/src/evals/investigation-replay.ts --run
```

It needs Docker, `SECRETS_MASTER_KEY`, a loopback `DATABASE_URL` and `NODE_ENV=development`, which lets its throwaway database use the default password. Compare one replay with another, not with the original run: a case carries no blast radius, runbook or related-incident context.

A replay scores how a conclusion is drawn from fixed evidence. It does not score which checks an investigation chooses to run, so also compare live runs before and after the change. A run that an engine finished records the source revision of the image that ran it in `investigation_runs.engine_revision`, so the comparison does not depend on knowing when a rollout finished. A run has no revision when it finished before this column existed, when admission refused it before an engine started, when a restart interrupted it and a later run superseded it, or when the image was built without a revision.

```sql
begin;
select set_config('app.tenant_id', '<tenant id>', true);
select engine_revision, engine_model, count(*) as runs, count(*) filter (where outcome = 'conclusive') as conclusive, count(*) filter (where result->'review'->>'status' = 'rejected') as rejected, count(*) filter (where result->'review'->>'earlierEpisode' = 'matched') as matched_repeat, round(avg(extract(epoch from completed_at - started_at))) as average_seconds from investigation_runs where operation = 'investigate' and not admission_denied and completed_at > now() - interval '14 days' group by engine_revision, engine_model order by min(started_at);
commit;
```

Run it on the application role's connection (`APP_DATABASE_URL`), with the tenant's id in place of `<tenant id>`. Row-level security scopes every read of a domain table to that setting, and without it the query returns no rows. A handful of runs is not a rate: wait for enough runs on the new revision before reading a difference into it.

## When a tool call fails

When a data source tool call fails, the investigation sees a fixed failure class (`permission_denied`, `not_found`, `target_not_allowed`, `invalid_request`, `timeout`, `rate_limited`, `unreachable`, or `provider_error`) and, for some refused requests, the reason. That reason is the only provider error text shown for a failed call. A pod log request for a container that has no log does not count as failed: the Kubernetes message saying so is returned as the result, and only when the whole message matches known wording. For `permission_denied` and `target_not_allowed` it is told not to repeat the call unchanged and to record a missing-capability question if the proof needs that data. For `not_found` it is told the target does not exist as named, so it should check the name or record the absence as evidence, and not repeat the call unchanged.

`invalid_request` means the source refused the request as it was written (HTTP 400 or 422), or the platform refused it before sending it, such as a Prometheus range too wide for its step or a GitLab path naming another project. The investigation is told to correct the call, and it is also shown why when there is a reason to show: the `error` string of a Prometheus 400 or 422 with its content unchecked, such as a parse error or `vector cannot contain metrics with the same labelset`, the Kubernetes message that a pod log request names no container or a wrong one, and the platform's own message when it refuses a request itself. A reason is flattened to one line, cut to 300 characters and stored in the audit row. Responses to any other failure, such as an authentication error, are never shown.

The tool call audit row keeps the class, and the reason when there is one, beside its `error` outcome. A `permission_denied` class usually means the connector's credentials lack a read permission, such as Kubernetes RBAC for Secrets.

## When an investigation runs too long

If an investigation exceeds its deadline, the run fails, the incident shows degraded or keeps its last assessment, and the job is retried once. Data source tool requests still in flight are cancelled at the same moment rather than running to their own timeout, and no further tool calls start. If the worker cannot cancel the stuck run, it restarts itself and logs `job handler stuck past deadline; recycling process`.
Runbook, postmortem, grading, and classification calls are cancelled at the same deadline as the main triage engine loop. The API restarts itself the same way, through process exit and restart, if a founding or Slack-inbound background job ignores the deadline.

A job that fails its last allowed attempt is dead-lettered. The [Work queue](../dashboard/work-queue.md) page lists every dead job in your workspace with a link to its incident, where you can retry it.

## When evidence review rejects a conclusion

A rejected conclusion is recorded as inconclusive and never replaces the trusted assessment. The
summary keeps only the facts the evidence supports, model confidence is zero, and each missing proof
becomes an open check. When every missing proof is data no connected system can read, such as
network equipment, ISP, or host-level logs, the run is recorded as blocked by a missing capability
instead, and the incident asks for that capability rather than showing a degraded investigation.
This needs the investigation itself to have reported that gap as a missing capability, because only
the investigation sees which tools are connected; otherwise the rejection is treated as missing
evidence. When the investigation itself chose blocked by a missing capability, named that gap, and
left no question an available check could answer, the run stays blocked after an
insufficient-evidence rejection too. A contradiction always makes it inconclusive. Questions the
investigation classified as an operator decision are a human choice, so the reviewer never rejects a
conclusion for them.

The investigation and the reviewer use one definition of conclusive: every link of the leading cause is shown by a cited record from this incident. A link that rests only on timing, on a past incident or runbook, or on a check that was not run makes the result inconclusive. Open questions about lesser contributors, a deeper cause behind the proven one, or an owner decision do not.

Two steps close gaps before a responder is asked to. A draft that still lists a question an available tool could answer, or a partly answered question, is sent back once, so the investigation runs the check, says what the attempt returned and what is still missing, or reports inconclusive. When review then rejects a first investigation for insufficient evidence and names checks, one short follow-up pass runs those checks and the result is reviewed again. The follow-up replaces the first result only when it concludes and its review completes; the stored result then records that a follow-up ran. If it fails, is rate limited or runs out of time, the first result stands. It stops 2 minutes before `TRIAGE_JOB_DEADLINE_MS` so that result can still be saved. A reply, a recovery check, a contradiction and a missing capability get no follow-up pass. On a rejected run this costs one extra short investigation and one extra review.

A reviewer gap that restates a question the investigation already listed is recorded once under open questions.

### Repeat and simultaneous alerts

An alert that fires again starts with a short check instead of a full investigation. The check receives the reviewed result of that alert's most recent full investigation from the last 7 days and tests, in at most 4 turns, whether this episode is the same pattern. When the investigation says it is and the reviewer accepts that, the short result is the finding: it keeps the open questions that still apply, the platform adds a **Known repeat** line that says which episode this is, and the stored result records `review.earlierEpisode = matched`. In every other case the full investigation runs as before and the result records `not_matched`, with the reason in `review.earlierEpisodeMiss`: `differs` (the check said this episode is different), `unanswered`, `rejected` (the reviewer did not accept the match) or `failed` (the check or its review did not finish). A check that reports a different episode stops at once: its draft is not reviewed and its open questions are not chased, because the full investigation replaces it.

The same short check runs for an alert that arrives within 10 minutes of another alert's reviewed full investigation, to test whether it is another symptom of the same cause. An investigation a person started, from Slack or the dashboard, always runs in full.

A short check is never used as the reference for a later one, nor is a reassessment, because it can build on a short check. So each recurring alert still gets a full investigation at least every 7 days, and one wrong match cannot carry forward. An alert that does not match pays for the short check and then the full investigation.

To measure it, count `result->'review'->>'earlierEpisode'` by value on `investigation_runs`. `review.earlierEpisodeOf` names the earlier incident, whether it was chosen as a repeat (`recurrence`) or as a simultaneous alert (`concurrent`), and `episodes`, the count of earlier incidents of the same alert in 30 days (0 for a simultaneous alert), so the two paths can be judged separately. A draft withdrawn because a responder wrote during the short check keeps `matched` and drops `earlierEpisodeOf`. Any draft withdrawn that way, reviewed or not, records `withdrawn` in the stored result, and is never the reference for a later check or quoted when a budget pauses the alert.

The run's stored result records how review decided: supported, rejected with its reason, or failed
with a fixed failure kind and reason. It also keeps the investigation's own outcome and confidence
from before review, whether review read every record whole or excerpts of oversized ones, and the reviewer's
explanation, cut to 4,000 characters. The run's confidence is the reviewed value.

What else survives depends on why it was rejected:

| Rejection | Hypotheses, current state, impact |
| --- | --- |
| Insufficient evidence | Kept. No hypothesis stays **leading**; the top one is shown as a likely cause. |
| Missing capability | Kept, as for insufficient evidence. |
| Contradictory evidence | Withheld, because the content may be false. |
| Review did not complete | Withheld, because nothing was reviewed. |

The next step is the reviewer's. It keeps the engine's proposed fix when the evidence supports it
and the fix stays correct whichever open question resolves; otherwise it is the safest diagnostic
step. Without a reviewer step, the next step asks the responder to review the preserved evidence
before relying on the conclusion.

An inconclusive finding appears in the incident's Slack status post, unless a trusted assessment is already shown in the thread, with its likely cause, impact, next step, and up to three open questions in labelled sections. See [Slack](slack.md#one-status-post-per-incident).

Reviewer text longer than its limit is cut at the last complete sentence for short fields, such as
the summary, an open check, or the next step, when that keeps most of the text. Otherwise, and for
long fields, it is cut and marked with an ellipsis.

## When evidence review cannot complete

An incomplete review means the platform could not verify the assessment. It does not prove that
the service is still unhealthy or that the evidence contradicts recovery. The incident stays open,
retains the prior trusted assessment, and shows the current review blocker with a next action. The
summary reads "Could not double-check this result, so it is not shown." The blocker is listed under
**Still to verify** on the incident page. Slack does not show it for an assessment or reply, because it
describes the platform rather than the incident; a recovery report does list it.

Evidence that fits one review prompt is sent whole. What happens to larger evidence depends on what is being reviewed.

**Assessments and replies** are reviewed in one call. Each oversized record is shortened and marked as truncated, using the largest cut that fits: a log keeps its newest lines, runbook search results share the space, and anything else keeps its start. Records the conclusion cites, and pages the investigation opened from a longer record, are cut last. Normally the reviewer reads at least as much of every record as the investigation did, because one tool result shown to the model is itself capped by `TOOL_RESULT_MAX_CHARS`. When a run has too many large records for that, the review still completes and the run lists how many records were read in less detail as an open question. When some records must be left out completely, the review fails if the conclusion cites no evidence, or if the reviewer supports it by citing a record it was not shown. The reviewer is told that a cut is not a reason to reject, and that nothing may be called absent because a truncated record does not show it.

**Recovery verification** is reviewed in bounded slices before a final assessment, because partial coverage cannot authorize resolution. Slice notes retain observation times, units, uncertainty, and conflicting facts, and may cite any record admitted to the review. A slice that cannot retain its material findings within the limits stops that review, and the check needs a human.

Records the conclusion cites anywhere, including in its hypotheses, causal findings, and the checks attempted for its open questions, are admitted to the review. The conversation history given to the reviewer leaves out tool steps and keeps only the newest messages within the transcript budget. A reviewer note or corrected field that is longer than its limit is shortened rather than treated as a failed review. A list with more entries than its limit is never shortened, because dropping entries would drop findings; it fails validation instead.

Validation blockers identify whether the failure happened in a single review, a slice, or final
synthesis, with bounded schema details. They do not include raw provider responses or evidence.
Request a focused recovery check. If validation keeps failing, inspect the review service logs.
For a budget blocker, narrow the service or evidence window in the follow-up request. For an
availability blocker, restore the review service before requesting another check. These requests
use the existing incident conversation; the platform does not retry an incomplete review automatically.

The full review summary remains in the investigation history and recovery assessment when a shorter
blocker preview is shown. A recovery review can schedule another observation only with a bounded
recheck outcome and an explicit delay and reason. Recovered and human-action outcomes carry no
recheck schedule. A malformed combination stays unverified until a valid review completes.

## What the model is allowed to do

On the Claude runtime, the model's built-in shell and filesystem access is switched off. It can only
call the platform's own read-only tools, scoped to the tenant that owns the incident. It cannot read
your repository checkout, run commands, or reach anything you have not connected.

Both runtimes are given the same investigation instructions, so the methodology does not change when
you switch provider.

## Cost, usage, and spending caps

Every model request is recorded before it is made, and completed with the tokens used, the request
count, and the cost calculated from your configured prices. The prices in effect at the time are
stored on each record, so editing today's prices does not rewrite what yesterday cost.

[Usage & Cost](../dashboard/usage.md) explains what the page reports and why it separates priced
work from unpriced and unreported work. The four spending caps are rolling 24-hour limits on
automatic investigations: a run count and a configured-cost limit per tenant, and the same pair per
monitor. Zero means unlimited. A platform administrator sets them under **Platform administration** →
**Platform settings** in the **Queue and automation** section; [Platform settings](settings.md)
lists each with its bounds and fallback.

The operator-relevant consequence is this: **a cost cap will not treat unknown cost as zero.** If
usage is still pending or unpriced, new automatic work pauses rather than risking an unbounded
spend, and a cost cap refuses to start automatic work at all until at least one price is
configured. An unpriced model is therefore an availability problem, not only a reporting gap.

Investigations you start yourself, and replies you send in a thread, are manual and are never
capped.

## Connecting your own tools

You can point an external client at a single incident and get the same read-only, audited tools the
platform uses itself.

After upgrading, replace existing `/mcp/incidents/<incident-uuid>` client addresses with
`/mcp/providers/<sign-in-method-uuid>/incidents/<incident-uuid>`. The old address and its
OAuth discovery address return `410 Gone` with migration instructions. Select the sign-in
method that issued your token, then reconnect the client so it discovers the new address.
The server cannot choose a sign-in method for an old client address.

```json
{
  "mcpServers": {
    "sre-incident": {
      "type": "http",
      "url": "https://api.example.com/mcp/providers/<sign-in-method-uuid>/incidents/<incident-uuid>",
      "headers": {
        "Authorization": "Bearer <access-token-with-mcp-scope>"
      }
    }
  }
}
```

Use the address that serves your API. The address names two things: the sign-in method that issued
your token, and the incident. Any active OIDC sign-in method qualifies, including an installation
sign-in method, which is the usual case for a staff token. Local password sign-in methods cannot
address this resource. The access token must have been issued
by that same sign-in method, belong to a current member of the tenant, carry the `mcp` scope, and be
able to see that specific incident. A token from a different sign-in method is refused exactly as an
invalid one is, so naming a sign-in method in the address never grants access the token does not
already carry. Access is deliberately scoped to one incident at a time.

Both identifiers are ones the platform already uses. The incident identifier is the last part of the
incident's address in the dashboard. The sign-in method identifier is the provider ID the platform
embeds in the per-method addresses it generates on the **Authentication** tab of **Workspace
settings**, such as the [back-channel logout URL](auth.md#ending-sessions-from-the-directory) or
the [SCIM base URL](auth.md#provisioning-people-with-scim). For an installation sign-in method, ask
a platform administrator for it.

A client that supports OAuth discovery still needs the complete address, because discovery starts
from it. What discovery saves you is naming an authorization server by hand: the address publishes
its own protected-resource metadata, and that metadata advertises exactly the one authorization
server able to mint a token for it.

Every call through this endpoint is audited exactly as an internal one is. Tool output is not
redacted. The stored connector credentials are never returned, and connector tools refuse the
provider reads known to return them, such as key-management, webhook-configuration, and Kubernetes
Secret endpoints. A token without the right scope, a token from another sign-in method, an
incident in another tenant, and an oversized request are all refused before any connector is
contacted.
