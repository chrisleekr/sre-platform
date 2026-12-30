import { Hono } from 'hono';
import { listStandingQuestions, type Db } from '@sre/db';
import { authMiddleware, type AuthDeps, type TenantAuthVariables } from './auth';

/**
 * Read route for the questions recurring alerts keep leaving for a human.
 *
 * @param deps - Identity verification and the RLS-scoped connection.
 */
export function standingQuestionRoutes(deps: { auth: AuthDeps; db: Db }) {
  const app = new Hono<{ Variables: TenantAuthVariables }>();
  app.use('*', authMiddleware(deps.auth));
  app.get('/', async (c) =>
    c.json({ items: await listStandingQuestions(deps.db, c.get('tenant').tenantId) }),
  );
  return app;
}
