import { useState } from 'react';
import { invoke } from '@forge/bridge';

export default function App() {
  const [readOut, setReadOut] = useState<unknown>(null);
  const [writeOut, setWriteOut] = useState<unknown>(null);
  const [queueOut, setQueueOut] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const runRead = async () => {
    setBusy('read');
    try {
      setReadOut(await invoke('runReadSpike'));
    } catch (e) {
      setReadOut({ error: String(e) });
    } finally {
      setBusy(null);
    }
  };

  const runWrite = async () => {
    setBusy('write');
    try {
      setWriteOut(await invoke('runWriteSpike'));
    } catch (e) {
      setWriteOut({ error: String(e) });
    } finally {
      setBusy(null);
    }
  };

  const runQueue = async () => {
    setBusy('queue');
    try {
      const start = (await invoke('startQueueSpike')) as { runId: string; jobId: string };
      setQueueOut(start);
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const poll = (await invoke('pollQueueSpike', { runId: start.runId })) as { status: string };
        setQueueOut({ ...start, poll });
        if (poll.status === 'consumed') break;
      }
    } catch (e) {
      setQueueOut({ error: String(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ padding: 24, fontFamily: 'system-ui, sans-serif', maxWidth: 900 }}>
      <h2>ControlTrace — WP00 Gate 0 Platform Spike</h2>
      <div style={{ display: 'flex', gap: 12, marginBottom: 20 }}>
        <button onClick={runRead} disabled={busy !== null}>
          {busy === 'read' ? 'Running...' : '1. Run Read & Metadata Spike'}
        </button>
        <button onClick={runWrite} disabled={busy !== null}>
          {busy === 'write' ? 'Running...' : '2. Run Write Spike (Jira + Confluence)'}
        </button>
        <button onClick={runQueue} disabled={busy !== null}>
          {busy === 'queue' ? 'Polling...' : '3. Run Async Queue Spike'}
        </button>
      </div>

      {readOut !== null && (
        <pre style={{ background: '#f4f5f7', padding: 12, borderRadius: 6, overflowX: 'auto' }}>
          {JSON.stringify({ readSpike: readOut }, null, 2)}
        </pre>
      )}
      {writeOut !== null && (
        <pre style={{ background: '#f4f5f7', padding: 12, borderRadius: 6, overflowX: 'auto' }}>
          {JSON.stringify({ writeSpike: writeOut }, null, 2)}
        </pre>
      )}
      {queueOut !== null && (
        <pre style={{ background: '#f4f5f7', padding: 12, borderRadius: 6, overflowX: 'auto' }}>
          {JSON.stringify({ queueSpike: queueOut }, null, 2)}
        </pre>
      )}
    </div>
  );
}