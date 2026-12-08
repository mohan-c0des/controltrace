import { useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';

interface HealthResponse {
  status: string;
  projectKey: string;
  cloudId: string;
  kvsVerifiedAt: string;
}

export default function App() {
  const [data, setData] = useState<HealthResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    invoke<HealthResponse>('healthCheck')
      .then((res) => setData(res as HealthResponse))
      .catch((err) => setError(String(err)));
  }, []);

  return (
    <div style={{ padding: 24, fontFamily: 'system-ui, sans-serif' }}>
      <h1>ControlTrace</h1>
      <p>Phase 0 Feasibility Spike</p>
      {error && <pre style={{ color: 'crimson' }}>{error}</pre>}
      {data ? (
        <pre style={{ background: '#f4f5f7', padding: 16, borderRadius: 6 }}>
          {JSON.stringify(data, null, 2)}
        </pre>
      ) : (
        !error && <p>Connecting to Forge resolver...</p>
      )}
    </div>
  );
}