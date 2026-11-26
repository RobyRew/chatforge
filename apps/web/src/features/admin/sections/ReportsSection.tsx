import type { ReportDTO } from '@chatforge/types';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../../lib/api';
import { peerLabel } from '../../../lib/displayPref';
import { Segmented } from '../../../ui/controls';
import { Icon } from '../../../ui/Icon';
import { Card, ErrorText, ui, useAction } from '../../../ui/kit';

type Status = 'open' | 'resolved' | 'dismissed';

const REASON: Record<string, string> = {
  spam: 'Spam or scam',
  harassment: 'Harassment',
  abuse: 'Hate or abuse',
  impersonation: 'Impersonation',
  illegal: 'Illegal content',
  other: 'Other',
};

/**
 * Reports people sent about other users. The server cannot read chats: a report shows only what its sender chose to
 * attach, decrypted on their device. Acting on an account (suspending it) is done in Users.
 */
export function ReportsSection(): ReactNode {
  const [status, setStatus] = useState<Status>('open');
  const [reports, setReports] = useState<ReportDTO[]>([]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const { busy, error, run } = useAction();
  const load = (s: Status = status): void => run(async () => setReports(await api.admin.listReports(s)));
  useEffect(() => load(status), [status]); // eslint-disable-line react-hooks/exhaustive-deps

  const resolve = (id: string, to: 'resolved' | 'dismissed'): void =>
    run(async () => {
      await api.admin.resolveReport(id, to, notes[id]);
      load();
    });

  return (
    <Card
      icon="flag"
      title="Reports"
      description="What people reported, with only the messages they chose to attach."
      actions={
        <button type="button" className={`${ui.btn} ${ui.sm}`} disabled={busy} onClick={() => load()}>
          <Icon name="refresh" size={14} />
          Refresh
        </button>
      }
    >
      <Segmented<Status>
        label="Status"
        value={status}
        onChange={setStatus}
        options={[
          { value: 'open', label: 'Open' },
          { value: 'resolved', label: 'Resolved' },
          { value: 'dismissed', label: 'Dismissed' },
        ]}
      />
      {!reports.length && <p className="cf-form__note">No {status} reports.</p>}
      <ul className="cf-reports">
        {reports.map((r) => (
          <li key={r.id} className="cf-report">
            <div className="cf-report__head">
              <span className="rw-badge rw-badge--accent">{REASON[r.reason] ?? r.reason}</span>
              <span>
                <strong>{r.reported ? peerLabel(r.reported) : 'A conversation'}</strong> reported by {peerLabel(r.reporter)}
              </span>
              <small>{new Date(r.createdAt).toLocaleString()}</small>
            </div>
            {r.details && <p className="cf-report__details">“{r.details}”</p>}
            {r.evidence.length > 0 && (
              <ol className="cf-report__evidence">
                {r.evidence.map((e, i) => (
                  <li key={i}>
                    <small>{new Date(e.ts).toLocaleString()}</small>
                    <span>{e.text}</span>
                  </li>
                ))}
              </ol>
            )}
            {r.reported && <p className="cf-form__note">Reported account id: {r.reported.id}{r.reported.email ? ` · ${r.reported.email}` : ''}</p>}
            {r.status === 'open' ? (
              <div className="cf-report__actions">
                <input
                  className="rw-field"
                  placeholder="Note (optional)"
                  value={notes[r.id] ?? ''}
                  maxLength={1000}
                  onChange={(e) => setNotes((n) => ({ ...n, [r.id]: e.target.value }))}
                />
                <button type="button" className={`${ui.btn} ${ui.sm}`} disabled={busy} onClick={() => resolve(r.id, 'dismissed')}>
                  Dismiss
                </button>
                <button type="button" className={`${ui.btn} ${ui.sm} ${ui.primary}`} disabled={busy} onClick={() => resolve(r.id, 'resolved')}>
                  Mark resolved
                </button>
              </div>
            ) : (
              <p className="cf-form__note">
                {r.status === 'resolved' ? 'Resolved' : 'Dismissed'}
                {r.resolvedAt ? ` ${new Date(r.resolvedAt).toLocaleString()}` : ''}
                {r.resolutionNote ? ` — ${r.resolutionNote}` : ''}
              </p>
            )}
          </li>
        ))}
      </ul>
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}
