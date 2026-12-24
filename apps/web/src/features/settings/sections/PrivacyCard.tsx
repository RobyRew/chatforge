import type { ReactNode } from 'react';
import { Icon } from '../../../ui/Icon';
import { Card } from '../../../ui/kit';

const ROWS: Array<{ what: string; how: string; e2e: boolean }> = [
  { what: 'Messages, replies, reactions', how: 'End-to-end encrypted', e2e: true },
  { what: 'File attachments', how: 'End-to-end encrypted', e2e: true },
  { what: 'Voice and video calls', how: 'End-to-end encrypted', e2e: true },
  { what: 'Saved (vault) conversations', how: 'End-to-end encrypted', e2e: true },
  { what: 'Profile picture, name, bio, status', how: 'Visible to the server', e2e: false },
  { what: 'Who you talk to, and when', how: 'Visible to the server', e2e: false },
];

/** Explains the guarantees — and the limits — in plain language, where people will look for them. */
export function PrivacyCard(): ReactNode {
  return (
    <Card icon="shield" title="Privacy & encryption" description="What this server can and cannot see." flush>
      <dl className="cf-facts">
        {ROWS.map(({ what, how, e2e }) => (
          <div key={what} className="cf-facts__row">
            <dt>{what}</dt>
            <dd className={e2e ? 'is-ok' : 'is-warn'}>
              <Icon name={e2e ? 'lock' : 'eye'} size={14} />
              {how}
            </dd>
          </div>
        ))}
      </dl>
      <div className="cf-card__foot">
        <p>
          End-to-end encrypted means the key never leaves your devices — the server stores data it cannot read. <strong>Metadata is not protected:</strong> the
          server can still see who you message and call, and when.
        </p>
        <p>
          Chats and calls use <strong>post-quantum encryption</strong>: keys are agreed with X25519 and ML-KEM-768 together, and content is sealed with AES-256, so
          a recording made today stays sealed for a quantum computer later. A chat from before this change says so at the top until everyone in it has opened the
          current version.
        </p>
        <p>
          No encryption covers what is already open on a screen: the other person, software on either device (assistants that read the screen included) and a stolen
          unlocked device see what you see. The app itself comes from this server each time you open it, so you also trust whoever runs it.
        </p>
        <p>
          To be sure nobody is intercepting a chat, open it and choose <strong>Verify</strong> in its header to compare safety numbers with the other person.
          Verification is stored only on this device.
        </p>
      </div>
    </Card>
  );
}
