// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { StandingQuestionsItem } from '../../lib/useStandingQuestions';
import { StandingQuestionsPanel } from '../StandingQuestionsPanel';

const refetch = vi.fn();
const item: StandingQuestionsItem = {
  monitorKey: 'prometheus:CheckoutLatencyHigh',
  incidentId: 'incident-1',
  incidentTitle: 'Checkout latency is high',
  investigations: 73,
  lastInvestigatedAt: new Date(Date.now() - 60_000).toISOString(),
  questions: [{ question: 'Who owns the backup job?', category: 'operator_decision' }],
};
let state = { items: [item], loading: false, error: false, refetch };

vi.mock('../../auth', () => ({ useSession: () => ({ getCredentials: vi.fn() }) }));
vi.mock('../../lib/useStandingQuestions', () => ({ useStandingQuestions: () => state }));

const renderPanel = () =>
  render(
    <MemoryRouter>
      <StandingQuestionsPanel />
    </MemoryRouter>,
  );

describe('StandingQuestionsPanel', () => {
  beforeEach(() => {
    state = { items: [item], loading: false, error: false, refetch };
  });

  test('lists each alert with its count, questions and incident link', () => {
    renderPanel();

    const link = screen.getByRole('link', { name: 'Checkout latency is high' });
    expect(link.getAttribute('href')).toBe('/w/incidents/incident-1');
    expect(screen.getByText(/Asked in 73 investigations/)).toBeDefined();
    expect(screen.getByText('Who owns the backup job?')).toBeDefined();
    expect(screen.getByText('Decision needed')).toBeDefined();
  });

  test('says when nothing is open', () => {
    state = { ...state, items: [] };
    renderPanel();

    expect(screen.getByText('No open questions from recent investigations.')).toBeDefined();
  });

  test('offers a retry after a failed load', () => {
    state = { ...state, items: [], error: true };
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(refetch).toHaveBeenCalled();
  });
});
