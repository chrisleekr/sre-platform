import { meaningfulIncidentTitle } from '@sre/contracts';
import { Link } from 'react-router-dom';
import { useSession } from '../auth';
import { config } from '../config';
import { incidentPath } from '../lib/routes';
import { formatAbsoluteTime, relativeTime } from '../lib/time';
import { useStandingQuestions } from '../lib/useStandingQuestions';
import { GAP_LABELS } from './IncidentRecoveryQuestions';
import { PageHeader } from './PageHeader';
import { StatePanel } from './PageState';

export function StandingQuestionsPanel() {
  const { getCredentials } = useSession();
  const { items, loading, error, refetch } = useStandingQuestions({
    apiBaseUrl: config.apiBaseUrl,
    getCredentials,
  });
  const now = Date.now();

  return (
    <section>
      <PageHeader
        title="Standing questions"
        description="Reply in the incident thread to answer a question. The platform offers to save the answer so later investigations of this alert can use it."
      />
      {loading ? (
        <StatePanel state="loading" title="Loading standing questions…" />
      ) : error ? (
        <StatePanel state="error" title="Failed to load standing questions." onRetry={refetch} />
      ) : items.length === 0 ? (
        <StatePanel state="empty" title="No open questions from recent investigations." />
      ) : (
        <ul className="space-y-2" aria-label="Alerts with open questions">
          {items.map((item) => (
            <li key={item.monitorKey} className="rounded border border-line bg-surface p-3">
              <h2 className="break-words font-medium text-ink">
                <Link to={incidentPath(item.incidentId)} className="text-accent hover:underline">
                  {meaningfulIncidentTitle(item.incidentTitle) ?? item.monitorKey}
                </Link>
              </h2>
              <p className="mt-1 text-xs text-ink-muted">
                Asked in {item.investigations}{' '}
                {item.investigations === 1 ? 'investigation' : 'investigations'} · Last investigated{' '}
                <time
                  dateTime={item.lastInvestigatedAt}
                  title={formatAbsoluteTime(item.lastInvestigatedAt)}
                >
                  {relativeTime(item.lastInvestigatedAt, now)}
                </time>
              </p>
              <ul className="mt-2 space-y-2 text-sm text-ink">
                {item.questions.map((question, index) => (
                  <li key={index} className="break-words">
                    <p className="text-xs text-ink-muted">{GAP_LABELS[question.category]}</p>
                    <p>{question.question}</p>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
