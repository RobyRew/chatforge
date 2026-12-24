import { useState, type CSSProperties, type ReactNode } from 'react';
import type { VerificationStatus } from '../../lib/keyVerification';

const TICKS = 60;
/** Where the marks start, and how far a digit of 0 and of 9 reach, in the 120-unit drawing. */
const INNER = 47.5;
const MIN = 1.4;
const STEP = 1.05;

const LABEL: Record<VerificationStatus, string> = {
  verified: 'Seal of this chat: verified',
  changed: 'Seal of this chat: the safety number changed',
  unverified: 'Seal of this chat: not compared yet',
  unavailable: 'Seal of this chat: no keys on this device yet',
};

/**
 * A chat's seal: its safety number drawn as a ring. The number has 60 digits and the ring 60 marks, one per digit
 * clockwise from the top, each as long as its digit; so the ring holds the same information as the number, and both
 * people see the same one. It is for recognising a chat at a glance; comparing means reading the digits.
 *
 * Without a number (no keys yet, or a group, which has no single other person) every mark is equally short.
 */
export function Seal({ number, status, size, children }: { number: string | null; status: VerificationStatus | undefined; size: number; children?: ReactNode }): ReactNode {
  // The colour runs around the ring when the person has just compared the number, not each time a verified chat opens.
  const [seen, setSeen] = useState({ status, sweep: false });
  if (seen.status !== status) setSeen({ status, sweep: status === 'verified' && (seen.status === 'unverified' || seen.status === 'changed') });
  const digits = number && number.length === TICKS ? number : null;
  return (
    <span className={`cf-seal is-${status ?? 'checking'}${seen.sweep ? ' is-swept' : ''}`} style={{ width: size, height: size }} role="img" aria-label={status ? LABEL[status] : 'Seal of this chat: checking'}>
      <svg viewBox="0 0 120 120" width={size} height={size} aria-hidden="true">
        {Array.from({ length: TICKS }, (_, i) => (
          <line
            key={i}
            x1="60"
            x2="60"
            y1={60 - INNER}
            y2={60 - INNER - MIN - (digits ? Number(digits[i]) * STEP : 0)}
            transform={`rotate(${i * 6} 60 60)`}
            style={{ '--i': i } as CSSProperties}
          />
        ))}
      </svg>
      {children && <span className="cf-seal__inside">{children}</span>}
    </span>
  );
}
