# Slack

The platform talks to people in two places: the dashboard, and Slack.

Both show the same conversation. Every incident has one canonical thread of record, and each surface
is a view onto it. Replying from Slack and replying from the dashboard reach the same place, so two
responders working in different tools still see one another's messages.

To set Slack up for the first time, follow [Connect Slack](../get-started/connect-slack.md). This
page covers what to expect once it is connected.

## Answers appear in the alert's own thread

There is no "post replies here" channel to configure, and this is deliberate. The platform answers in
the thread the alert arrived in, so the investigation sits directly under the alert that caused it.

The practical consequences:

- Whoever can see the alert can see the answer. You do not need to remember where output goes.
- Muting the alert channel mutes the investigation with it.
- If an incident was declared from the dashboard rather than raised by an alert, it has no Slack
  thread. It lives on the dashboard only.

## Connecting, channels, and disconnecting

The procedure for connecting, rechecking tokens, and choosing channels is
[Connect Slack](../get-started/connect-slack.md). What each control, status, and outcome on the
dashboard means, including what **Disconnect** deletes, is [Inbound](../dashboard/inbound.md).

## What reaches Slack, and what does not

Slack gets what a responder needs to act. The dashboard gets everything.

| Posted to Slack | Kept to the dashboard |
| --- | --- |
| Human replies | The engine's step-by-step narration |
| Findings and conclusions | Individual evidence lookups |
| Recommended actions and their decisions | Cases where the platform decided to stay silent |
| Status changes | Routine provider observations |
| Guides you asked for | Guides saved by the automatic review after an incident resolves |
| Recovery conclusions | Relationship and cohort decisions |
| Lifecycle updates on every thread in a causal response group | Intermediate recovery checks |

This split exists so that an incident channel stays readable. If you want the full audit trail, open
the incident on the dashboard.

## One status post per incident

Each incident has one status post in its thread, edited in place. It opens as a link to the incident. When an automatic assessment finishes, its finding is edited into that post instead of arriving as a new reply. Later status changes edit the same post: the status line comes first and the finding stays below it.

The post shows the newest trusted assessment, unless that one already has its own message in the thread. Until there is one, it shows the newest inconclusive or blocked result. A run that failed, used up its budget, or whose evidence review did not finish shows only when there is no other. A later run that does not replace the shown finding is recorded on the dashboard.

Answers to your messages, recovery reports, approvals, postmortems, relationship notices and the budget pause notice keep their own messages. A finding also gets its own message when there is no status post to edit, or when Slack refuses the edit because the post was deleted or can no longer be changed. If a status change and the finding together are too long for one Slack message, the post shows the new status alone and the finding stays on the dashboard. Status-only source threads show the status line without findings.

A finding is one headline followed by short labelled sections, each present only when the finding has it. A blank line separates the headline and each section, so each one is easy to find.

| Section | What it says |
| --- | --- |
| 🔁 **Known repeat** | Shown first when a [short check](triage.md#repeat-and-simultaneous-alerts) matched this alert to an earlier incident and no full investigation ran. It gives the episode count in 30 days, or says the alert shares its cause with another assessed minutes earlier. The platform writes the whole line. |
| ✅ **Cause** or 🤔 **Likely cause** | The leading hypothesis, or otherwise the first one not ruled out. A trusted conclusion shows ✅ **Cause** only for a leading hypothesis; every other finding reads 🤔 **Likely cause**, so the label itself says whether the cause is confirmed. An inconclusive finding always shows 🤔 **Likely cause**, with "Not confirmed yet." when no hypothesis is standing, either because none was found or because the evidence review withheld it. |
| ⚠️ **Impact** | Who or what is affected. |
| 🛠️ **Next step** or **Next steps** | The recommended action, or the next diagnostic step when no fix is supported yet. Numbered steps show one per line. |
| ❓ **Open questions** | Up to three open checks named by the evidence review, one bullet each, showing only the question when the check is written as a question followed by a new sentence, and otherwise the whole check. The dashboard shows the exact check. A blocked finding shows the whole check, because it names the data no connected tool can read. |

The headline has no prefix, except **Blocked** on a run that could not finish: it failed, used up its budget, or needed data no connected tool can read. An inconclusive finding and one the evidence review rejected read 🤔 **Likely cause** and list their open questions. One whose review did not complete reads the same but lists none. None of these is a conclusion; the dashboard shows up to five open checks.

Commits and Argo CD applications that a finding names are linked to their provider pages. The
platform builds these links from what your GitLab, GitHub, and Argo CD connectors returned, never
from model text. An Argo CD link needs the connector's browser URL, or an https server URL. A
commit the text does not mention is left out, because a run reads many commits; an Argo CD
application the text does not mention is listed on a **Links** line.

## Replying, mentioning, and approving

**Reply in the thread** and the investigation continues from where it left off.

**Mention the bot** in a subscribed channel to pull it into something it has not already picked up.
Mentioning it in an existing incident thread adds to that incident rather than opening a new one.
Mentioning it in a ticket's thread can promote that ticket; see
[Ticket controls](../dashboard/signals.md#ticket-controls-any-member).

**Approve or deny** a recommended action using the buttons on the message. The first decision wins,
and it is recorded with who made it and when. Clicking a button on a stale message is rejected rather
than applied to a changed incident.

Approving does not run anything. The platform never executes the command or touches your
infrastructure; a human does that. See
[Steering the investigation](../understand/triage.md#steering-the-investigation).

## Delivery and reliability

Outbound messages go through a durable queue, so a Slack outage delays posts rather than losing them.
Each message is delivered by exactly one worker, and delivery is retried until it succeeds or is
explicitly abandoned.

If Slack rejects the platform's credentials, delivery stops rather than retrying forever against a
token that will never work. Reconnect the surface to resume.

Messages the platform sends are always threaded under an incident. It never posts a bare message into
a channel, which is also why it cannot get into a loop responding to itself.

A new provider episode or Slack source root always starts its own incident thread. Recurrence and
arrival-time proximity never redirect responders to an older thread. Findings and replies remain in
that incident's current thread. When evidence links several incidents into a causal response group,
lifecycle updates may also reach each status-only source thread. Relationship decisions themselves
remain on the dashboard, and every Slack destination keeps a separate delivery receipt.
