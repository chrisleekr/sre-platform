/**
 * Postmortems for two resolved incidents: one published with action items in every state, and one
 * draft with generated items and one added by hand.
 *
 * Written through the postmortem repository, so the draft, published and action item shapes are the
 * ones the product writes. Every narrative is blameless: it names systems, changes and conditions,
 * never a person.
 */
import type { PostmortemSections, PostmortemTrigger } from '../../../packages/contracts/src/index';
import {
  createActionItem,
  incidents,
  postmortemActionItems,
  postmortems,
  publishPostmortem,
  saveGeneratedPostmortem,
  updateActionItem,
  withTenant,
} from '../../../packages/db/src/index';
import { eq } from 'drizzle-orm';
import type { DemoSeedDeps } from './demo-environment';
import type { PastIncidents } from './demo-history';
import { HOUR } from './demo-incidents';

const MINUTE = 60_000;
const DAY = 24 * HOUR;

const NO_GRADE = () => Promise.reject(new Error('demo seed: no assessment run to grade'));

/** Backdates the document and its items to the incident's age; the repository stamps receipt time. */
async function backdate(
  deps: DemoSeedDeps,
  incidentId: string,
  at: Date,
  published: boolean,
): Promise<void> {
  await withTenant(deps.appDb, deps.tenantId, async (tx) => {
    const [row] = await tx
      .update(postmortems)
      .set({ createdAt: at, updatedAt: at, ...(published ? { publishedAt: at } : {}) })
      .where(eq(postmortems.incidentId, incidentId))
      .returning({ id: postmortems.id });
    await tx
      .update(postmortemActionItems)
      .set({ createdAt: at })
      .where(eq(postmortemActionItems.postmortemId, row!.id));
  });
}

function saveDraft(
  deps: DemoSeedDeps,
  incidentId: string,
  trigger: PostmortemTrigger,
  sections: PostmortemSections,
  actionItems: { type: 'prevent' | 'mitigate' | 'process'; title: string }[],
) {
  return saveGeneratedPostmortem(deps.appDb, deps.tenantId, incidentId, {
    ...sections,
    trigger,
    assessmentRunId: null,
    requestedByUserId: deps.userId,
    actionItems,
  });
}

/** One published postmortem with items in every state, and one draft with generated items and one added by hand. */
export async function seedPostmortems(
  deps: DemoSeedDeps,
  past: PastIncidents,
  searchIncidentId: string,
): Promise<void> {
  const payments = past.get('demo-payments-auth-failures')!;
  const paymentsAt = new Date(payments.openedAt.getTime() + 3 * DAY);
  const ids = payments.evidence.map((item) => item.id);
  await saveDraft(
    deps,
    payments.incidentId,
    'user_visible_impact',
    {
      summary:
        'Card authorizations failed for 74 minutes after the processor rotated its trusted client certificate and the gateway kept presenting the previous one.',
      impact:
        'About 6% of card payments failed. Customers who retried after resolution succeeded, and no payment was charged twice.',
      contributingCauses: [
        {
          cause:
            'The gateway loads its client certificate at start-up and has no path to pick up a renewed one while running.',
          evidenceIds: [ids[1]!],
        },
        {
          cause:
            'The processor announced the rotation in a channel no alert rule watched, so nothing tied the failure rate to the rotation until investigation.',
          evidenceIds: [ids[0]!],
        },
      ],
      triggerNarrative:
        'The processor rotated its trusted client certificates on its published schedule. The renewed secret was already in the cluster, but running pods had not reloaded it.',
      resolution:
        'Pods were restarted with the renewed secret. The failure rate fell to baseline within two minutes and stayed there across two checks.',
      detection:
        'The authorization failure alert fired 4 minutes after the first rejected call. Detection was timely; attribution took longer than it should.',
      lessons: {
        wentWell: [
          'The alert fired within 4 minutes and the agent tied the onset to the rotation quickly.',
          'The renewed secret was already deployed, so recovery was a restart.',
        ],
        wentWrong: [
          'The gateway cannot reload certificates without a restart.',
          'Rotation notices were not connected to any alert or calendar.',
        ],
        lucky: ['Retries are safe on this path, so customers did not see double charges.'],
      },
      timeline: [
        { at: 'T+0m', event: 'Authorization failure rate rises above 3%.' },
        { at: 'T+4m', event: 'The failure alert opens an incident.' },
        { at: 'T+31m', event: 'Rejected client certificate identified in gateway logs.' },
        { at: 'T+58m', event: 'Pods restarted with the renewed secret.' },
        { at: 'T+74m', event: 'Failure rate at baseline across two checks; incident resolved.' },
      ],
      supportingInformation: null,
    },
    [],
  );
  await publishPostmortem(deps.appDb, deps.tenantId, payments.incidentId, {
    publishedByUserId: deps.userId,
    enqueueGradeTx: NO_GRADE,
  });
  const create = (input: Parameters<typeof createActionItem>[3]) =>
    createActionItem(deps.appDb, deps.tenantId, payments.incidentId, input);
  const done = await create({
    type: 'prevent',
    title: 'Reload the client certificate from its secret without a restart',
    owner: 'team-payments',
    trackerUrl: 'https://tracker.example.test/PAY-142',
  });
  await updateActionItem(deps.appDb, deps.tenantId, payments.incidentId, done!.id, {
    state: 'done',
  });
  const progress = await create({
    type: 'mitigate',
    title: 'Alert when the gateway certificate differs from the one in its secret',
    owner: 'team-payments',
    trackerUrl: 'https://tracker.example.test/PAY-147',
    dueAt: new Date(deps.now.getTime() + 6 * DAY),
  });
  await updateActionItem(deps.appDb, deps.tenantId, payments.incidentId, progress!.id, {
    state: 'in_progress',
  });
  await create({
    type: 'process',
    title: 'Add processor rotation dates to the on-call calendar',
    owner: 'team-platform',
    trackerUrl: 'https://tracker.example.test/PLAT-88',
    dueAt: new Date(deps.now.getTime() - 3 * DAY),
  });
  await create({
    type: 'process',
    title: 'Rehearse a certificate rotation in staging each quarter',
  });
  await backdate(deps, payments.incidentId, paymentsAt, true);

  const search = await withTenant(deps.appDb, deps.tenantId, (tx) =>
    tx
      .select({ createdAt: incidents.createdAt })
      .from(incidents)
      .where(eq(incidents.id, searchIncidentId)),
  );
  const searchAt = new Date(search[0]!.createdAt.getTime() + 60 * MINUTE);
  await saveDraft(
    deps,
    searchIncidentId,
    'monitoring_failure',
    {
      summary:
        'Search returned errors for about 4 minutes when an index rebuild removed the catalogue alias before the new index was attached.',
      impact:
        'Search was unavailable for roughly 4 minutes. Browsing and checkout were unaffected.',
      contributingCauses: [
        {
          cause:
            'The rebuild swaps the alias in two steps, remove then add, leaving a window with no alias.',
          evidenceIds: [],
        },
      ],
      triggerNarrative:
        'A scheduled index rebuild ran its alias swap while search traffic was at its daily peak.',
      resolution:
        'The rebuild completed and the alias resolved again. No manual action was needed.',
      detection:
        'The error rate alert fired after 5 minutes, by which point the alias had already returned.',
      lessons: {
        wentWell: [
          'The error rate alert fired and the agent identified the missing alias from logs.',
        ],
        wentWrong: [
          'The alias swap was not atomic.',
          'The alert window is longer than the outage it describes.',
        ],
        lucky: ['The rebuild finished on its own before customers escalated.'],
      },
      timeline: [
        { at: 'T+0m', event: 'Search error rate rises above 5%.' },
        { at: 'T+4m', event: 'Alias resolves again as the rebuild completes.' },
      ],
      supportingInformation: null,
    },
    [
      { type: 'prevent', title: 'Swap the index alias in one atomic call' },
      { type: 'mitigate', title: 'Shorten the search error rate alert window to 2 minutes' },
      { type: 'process', title: 'Schedule index rebuilds outside the daily traffic peak' },
    ],
  );
  await createActionItem(deps.appDb, deps.tenantId, searchIncidentId, {
    type: 'prevent',
    title: 'Add a synthetic search probe that fails when the alias is missing',
    owner: 'team-discovery',
  });
  await backdate(deps, searchIncidentId, searchAt, false);
}

interface DraftSpec {
  incidentId: string;
  trigger: PostmortemTrigger;
  summary: string;
  impact: string;
  cause: string;
  resolution: string;
  items: { type: 'prevent' | 'mitigate' | 'process'; title: string }[];
}

/**
 * Drafts for the remaining incidents. The incident page offers postmortem generation in every
 * state, so each incident has a draft a responder can open, edit and publish.
 */
export async function seedDraftPostmortems(deps: DemoSeedDeps, drafts: DraftSpec[]): Promise<void> {
  for (const draft of drafts) {
    await saveDraft(
      deps,
      draft.incidentId,
      draft.trigger,
      {
        summary: draft.summary,
        impact: draft.impact,
        contributingCauses: [{ cause: draft.cause, evidenceIds: [] }],
        triggerNarrative: draft.cause,
        resolution: draft.resolution,
        detection: 'Detected by the alert that opened the incident.',
        lessons: { wentWell: [], wentWrong: [], lucky: [] },
        timeline: [{ at: 'T+0m', event: 'The alert opened the incident.' }],
        supportingInformation: null,
      },
      draft.items,
    );
  }
}
