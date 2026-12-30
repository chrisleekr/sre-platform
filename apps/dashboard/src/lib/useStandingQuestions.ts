import type { InvestigationGapCategory } from '@sre/contracts';
import { useCallback, useState } from 'react';
import type { CredentialGetter } from './request-credentials';
import { useFetchResource } from './useFetchResource';

export interface StandingQuestionsItem {
  monitorKey: string;
  incidentId: string;
  incidentTitle: string | null;
  investigations: number;
  lastInvestigatedAt: string;
  questions: Array<{ question: string; category: InvestigationGapCategory }>;
}

// Module-level so useFetchResource's load effect does not re-subscribe every render.
const EMPTY: StandingQuestionsItem[] = [];
const selectItems = (body: unknown): StandingQuestionsItem[] =>
  ((body ?? {}) as { items?: StandingQuestionsItem[] }).items ?? EMPTY;

/** Reads the open human questions per recurring alert; `refetch` reloads them. */
export function useStandingQuestions(opts: {
  apiBaseUrl: string;
  getCredentials: CredentialGetter;
}) {
  const [nonce, setNonce] = useState(0);
  const refetch = useCallback(() => setNonce((n) => n + 1), []);
  const { data, loading, error } = useFetchResource<StandingQuestionsItem[]>({
    ...opts,
    path: '/standing-questions',
    initial: EMPTY,
    select: selectItems,
    nonce,
  });
  return { items: data, loading, error, refetch };
}
