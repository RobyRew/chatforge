import { useEffect, useState, type ReactNode } from 'react';
import { disableNotifications, enableNotifications, notificationsPref } from '../../../lib/notifications';
import { disablePush, enablePush, pushAvailable, pushEnabled } from '../../../lib/push';
import { Switch } from '../../../ui/controls';
import { Card } from '../../../ui/kit';

export function NotificationsCard(): ReactNode {
  const [on, setOn] = useState(notificationsPref());
  const [busy, setBusy] = useState(false);
  const toggle = async (): Promise<void> => {
    setBusy(true);
    try {
      if (on) {
        disableNotifications();
        setOn(false);
      } else {
        setOn(await enableNotifications());
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card
      icon="bell"
      title="Browser notifications"
      description="Get notified of new messages when ChatForge isn’t focused."
      actions={<Switch label="Browser notifications" checked={on} disabled={busy} onChange={() => void toggle()} />}
    />
  );
}

/** Notifications when ChatForge is closed (Web Push): shown only when the server has push set up. */
export function PushCard(): ReactNode {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void Promise.all([pushAvailable(), pushEnabled()]).then(([a, e]) => {
      setAvailable(a);
      setOn(e);
    });
  }, []);
  if (!available) return null;
  const toggle = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      if (on) {
        await disablePush();
        setOn(false);
      } else {
        await enablePush();
        setOn(true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card
      icon="bell"
      title="Notifications when ChatForge is closed"
      description="A notice that a message or call arrived, with no content: the server cannot read your messages, so neither can the push service."
      actions={<Switch label="Notifications when closed" checked={on} disabled={busy} onChange={() => void toggle()} />}
    >
      {error && <p className="cf-form__error">{error}</p>}
    </Card>
  );
}
