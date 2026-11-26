import type { DeviceDTO } from '@chatforge/types';
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { chatClient } from '../../../lib/chatClient';
import { Icon } from '../../../ui/Icon';
import { Card, ErrorText, ui } from '../../../ui/kit';

function when(ms: number | null): string {
  if (!ms) return 'not yet';
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString() ? `today ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : d.toLocaleDateString();
}

/**
 * My linked devices (ADR-0045): every browser I use chat in, each with its own keys. Link a new one with the code it
 * shows; remove one to stop it reading anything new.
 */
export function DevicesCard(): ReactNode {
  const state = useSyncExternalStore(
    (cb) => chatClient.subscribe(cb),
    () => chatClient.getState(),
  );
  const [devices, setDevices] = useState<DeviceDTO[] | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState<string | null>(null);
  const [error, setError] = useState<string>();

  const load = useCallback(() => {
    if (!state.device?.approved) return;
    void chatClient
      .listDevices()
      .then(setDevices)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [state.device?.approved]);
  useEffect(load, [load, state.devicesVersion]);

  const run = async (fn: () => Promise<void>, done?: string): Promise<void> => {
    setBusy(true);
    setError(undefined);
    setInfo(null);
    try {
      await fn();
      if (done) setInfo(done);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!state.device) {
    return (
      <Card icon="monitor" title="Devices" description="Open Chat once in this browser to set it up as one of your devices.">
        <p className="cf-form__note">Not set up yet.</p>
      </Card>
    );
  }
  if (!state.device.approved) {
    return (
      <Card icon="monitor" title="Devices" description="This browser is waiting to be linked.">
        <p className="cf-form__note">Open Chat here to see its code, and enter it on a device you already use.</p>
      </Card>
    );
  }
  return (
    <Card icon="monitor" title="Devices" description="Every browser you chat in, each with its own encryption keys. Removing one stops it reading anything new.">
      <ul className="cf-devices">
        {(devices ?? []).map((d) => (
          <li key={d.id}>
            <Icon name={/iPhone|Android|iPad/.test(d.name) ? 'phone' : 'monitor'} size={18} />
            <span className="cf-devices__text">
              <strong>
                {d.name}
                {d.current && <span className="cf-devices__tag">This browser</span>}
                {!d.approved && <span className="cf-devices__tag is-wait">Waiting for its code</span>}
              </strong>
              <small>
                Added {when(d.createdAt)} · active {when(d.lastSeenAt)}
              </small>
            </span>
            {d.approved && (
              <button
                type="button"
                className={`${ui.btn} rw-btn--sm`}
                disabled={busy}
                onClick={() => {
                  const name = window.prompt('Name this device', d.name)?.trim();
                  if (name && name !== d.name) void run(() => chatClient.renameDeviceName(d.id, name));
                }}
              >
                Rename
              </button>
            )}
            <button
              type="button"
              className={`${ui.btn} rw-btn--sm ${ui.danger}`}
              disabled={busy}
              onClick={() => {
                const msg = d.current
                  ? 'Remove this browser from your devices? It stops receiving chats until it is linked again.'
                  : `Remove ${d.name}? It stops receiving anything new at once, and its keys leave your chats.`;
                if (window.confirm(msg)) void run(() => chatClient.removeDevice(d.id), d.current ? undefined : `${d.name} was removed.`).then(() => d.current && location.reload());
              }}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      <form
        className="cf-form cf-devices__link"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await chatClient.approveDevice(code);
            setCode('');
          }, 'Linked. It is being added to your chats; new messages reach it from now on.');
        }}
      >
        <strong>Link a device</strong>
        <span className="cf-form__note">Open ChatForge in the new browser and enter the 8-digit code it shows.</span>
        <div className="cf-form__row">
          <input
            className={ui.field}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="1234 5678"
            aria-label="The new device's code"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/[^\d ]/g, '').slice(0, 9))}
          />
          <button type="submit" className={`${ui.btn} ${ui.primary}`} disabled={busy || code.replace(/\D/g, '').length !== 8}>
            Link
          </button>
        </div>
      </form>
      {info && <p className="cf-form__note is-ok">{info}</p>}
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}
