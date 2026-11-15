import { createApiClient } from '@gym/api-client';
import type { ReadinessResponse } from '@gym/validation';
import { serverEnv } from '../env';

// Rendered on every request so the status is always live.
export const dynamic = 'force-dynamic';

async function loadApiStatus(): Promise<ReadinessResponse | 'unreachable'> {
  try {
    return await createApiClient({
      baseUrl: serverEnv().API_URL,
      timeoutMs: 3_000,
    }).health.readiness();
  } catch {
    return 'unreachable';
  }
}

/**
 * Phase 1 foundation screen. It shows real API connectivity, not placeholder data.
 * Replaced by the real application shell in Phase 5.
 */
export default async function HomePage() {
  const status = await loadApiStatus();
  const apiOk = status !== 'unreachable';
  const dbOk = apiOk && status.checks.database === 'ok';

  return (
    <main className="foundation">
      <h1>Gym Dashboard</h1>
      <p className="muted">
        Gym owners, administrators, receptionists and trainers will work here. The Trainer Portal is
        a role-based section of this app.
      </p>
      <dl className="status" aria-label="System status">
        <div>
          <dt>API</dt>
          <dd data-ok={apiOk}>{apiOk ? 'Connected' : 'Unreachable'}</dd>
        </div>
        <div>
          <dt>Database</dt>
          <dd data-ok={dbOk}>{dbOk ? 'Connected' : 'Unavailable'}</dd>
        </div>
      </dl>
      <p className="muted small">Phase 1 foundation. No business features yet.</p>
    </main>
  );
}
