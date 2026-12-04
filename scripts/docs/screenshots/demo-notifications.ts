import { createNotification } from '../../../packages/db/src/index';
import { DEMO_WORKSPACE_NAME } from './demo-admin';
import type { DemoSeedDeps } from './demo-environment';

/** Seeds a small, realistic inbox for responsive documentation captures. */
export async function seedNotifications(deps: DemoSeedDeps): Promise<void> {
  const events = [
    {
      kind: 'directory.verified',
      payload: { workspaceName: DEMO_WORKSPACE_NAME, domain: 'example.test' },
      eventKey: 'demo:directory:verified',
    },
    {
      kind: 'workspace.ownership_transferred',
      payload: { workspaceName: DEMO_WORKSPACE_NAME },
      eventKey: 'demo:workspace:ownership',
    },
  ] as const;

  for (const event of events) {
    await createNotification(deps.adminDb, {
      recipientUserId: deps.userId,
      tenantId: deps.tenantId,
      ...event,
    });
  }
}
