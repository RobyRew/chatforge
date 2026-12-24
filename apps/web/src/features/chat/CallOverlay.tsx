import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { callManager, type CallState } from '../../lib/calls';
import { chatClient } from '../../lib/chatClient';
import { contactLabel, useContacts } from '../../lib/contacts';
import { formatDuration } from '../../lib/media';
import { Icon, type IconName } from '../../ui/Icon';
import { Avatar } from './Avatar';

export function useCall(): CallState {
  return useSyncExternalStore(
    (cb) => callManager.subscribe(cb),
    () => callManager.getState(),
  );
}

function Video({ stream, muted, className }: { stream: MediaStream | undefined; muted?: boolean; className: string }): ReactNode {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== (stream ?? null)) ref.current.srcObject = stream ?? null;
  }, [stream]);
  return <video ref={ref} className={className} autoPlay playsInline muted={muted} />;
}

/** The remote side's audio, always playing (a video element may be hidden in a voice call). */
function RemoteAudio({ stream }: { stream: MediaStream | undefined }): ReactNode {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== (stream ?? null)) ref.current.srcObject = stream ?? null;
  }, [stream]);
  return <audio ref={ref} autoPlay />;
}

function Timer({ since }: { since: number }): ReactNode {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return <span>{formatDuration((Date.now() - since) / 1000)}</span>;
}

function Ctl({ icon, label, on, danger, onClick }: { icon: IconName; label: string; on?: boolean; danger?: boolean; onClick: () => void }): ReactNode {
  return (
    <button type="button" className={`cf-callbtn${on ? ' is-on' : ''}${danger ? ' is-danger' : ''}`} aria-label={label} title={label} aria-pressed={on} onClick={onClick}>
      <Icon name={icon} size={22} />
    </button>
  );
}

/**
 * The call, over everything: an incoming call to answer, an outgoing one ringing, or the call itself with the other
 * person's video, my own in a corner, and the controls. It can be minimised to a bar to keep chatting.
 */
export function CallOverlay(): ReactNode {
  const call = useCall();
  const state = useSyncExternalStore(
    (cb) => chatClient.subscribe(cb),
    () => chatClient.getState(),
  );
  const { contacts } = useContacts();
  const [mini, setMini] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (call.phase === 'idle') setMini(false);
  }, [call.phase]);
  useEffect(() => {
    if (call.error) {
      setNotice(call.error);
      callManager.clearError();
    } else if (call.last && Date.now() - call.last.at < 1500 && call.phase === 'idle') {
      const { status, dur } = call.last;
      const text = status === 'ended' ? `Call ended · ${formatDuration(dur)}` : status === 'declined' ? 'Call declined' : status === 'busy' ? 'They are on another call' : status === 'missed' ? 'No answer' : null;
      // A failed call has its reason on screen already, from the error above.
      if (text) setNotice(text);
    }
  }, [call.error, call.last, call.phase]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), Math.max(3500, notice.length * 60));
    return () => clearTimeout(t);
  }, [notice]);

  const conv = state.conversations.find((c) => c.id === call.conversationId);
  const base = conv?.peers.find((p) => p.id === call.peerId) ?? conv?.peers[0];
  const peer = base ? { ...base, ...state.profiles[base.id] } : undefined;
  const name = peer ? contactLabel(peer, contacts) : 'Someone';

  if (call.phase === 'idle') {
    return notice ? (
      <div className="cf-calltoast" role="status">
        {notice}
      </div>
    ) : null;
  }

  const status =
    call.phase === 'incoming'
      ? call.video
        ? 'Incoming video call'
        : 'Incoming voice call'
      : call.phase === 'outgoing'
        ? call.ringing
          ? 'Ringing…'
          : 'Calling…'
        : call.phase === 'connecting'
          ? 'Connecting…'
          : null;

  if (mini && call.phase !== 'incoming') {
    return (
      <div className="cf-callbar" role="region" aria-label="Call">
        <RemoteAudio stream={call.remote} />
        <button type="button" className="cf-callbar__main" onClick={() => setMini(false)}>
          <Icon name={call.video ? 'video' : 'phone'} size={16} />
          <span>{name}</span>
          <small>{call.startedAt ? <Timer since={call.startedAt} /> : status}</small>
        </button>
        <Ctl icon={call.muted ? 'micOff' : 'mic'} label={call.muted ? 'Unmute' : 'Mute'} on={call.muted} onClick={() => callManager.toggleMute()} />
        <Ctl icon="phoneOff" label="Hang up" danger onClick={() => callManager.hangup()} />
      </div>
    );
  }

  const showRemoteVideo = call.remoteVideo && (call.phase === 'active' || call.phase === 'connecting');
  const showLocalVideo = !!call.local?.getVideoTracks().length && !call.cameraOff;

  return (
    <div className="cf-call" role="dialog" aria-label={`Call with ${name}`}>
      <RemoteAudio stream={call.remote} />
      {showRemoteVideo ? <Video stream={call.remote} muted className="cf-call__remote" /> : null}
      {!showRemoteVideo && (
        <div className="cf-call__who">
          <Avatar image={peer?.image} label={name} size={112} />
          <p className="cf-call__name">{name}</p>
          <p className="cf-call__status">{status ?? (call.startedAt ? <Timer since={call.startedAt} /> : '')}</p>
        </div>
      )}
      {showRemoteVideo && (
        <div className="cf-call__top">
          <span className="cf-call__name">{name}</span>
          <span className="cf-call__status">{call.startedAt ? <Timer since={call.startedAt} /> : status}</span>
        </div>
      )}
      {showLocalVideo && <Video stream={call.local} muted className={`cf-call__self${call.sharing ? ' is-sharing' : ''}`} />}

      {call.phase !== 'incoming' && (
        <button type="button" className="cf-call__mini" aria-label="Minimise" title="Minimise" onClick={() => setMini(true)}>
          <Icon name="chevronDown" size={20} />
        </button>
      )}

      <div className="cf-call__controls">
        {call.phase === 'incoming' ? (
          <>
            <Ctl icon="phoneOff" label="Decline" danger onClick={() => callManager.decline()} />
            <button type="button" className="cf-callbtn is-accept" aria-label="Answer with voice" title="Answer with voice" onClick={() => void callManager.accept(false)}>
              <Icon name="phone" size={22} />
            </button>
            {call.video && (
              <button type="button" className="cf-callbtn is-accept" aria-label="Answer with video" title="Answer with video" onClick={() => void callManager.accept(true)}>
                <Icon name="video" size={22} />
              </button>
            )}
          </>
        ) : (
          <>
            <Ctl icon={call.muted ? 'micOff' : 'mic'} label={call.muted ? 'Unmute' : 'Mute'} on={call.muted} onClick={() => callManager.toggleMute()} />
            <Ctl icon={call.cameraOff ? 'cameraOff' : 'video'} label={call.cameraOff ? 'Turn camera on' : 'Turn camera off'} on={call.cameraOff} onClick={() => void callManager.toggleCamera()} />
            {call.phase === 'active' && <Ctl icon="screen" label={call.sharing ? 'Stop sharing' : 'Share screen'} on={call.sharing} onClick={() => void callManager.toggleScreen()} />}
            <Ctl icon="phoneOff" label={call.phase === 'active' ? 'Hang up' : 'Cancel'} danger onClick={() => callManager.hangup()} />
          </>
        )}
      </div>
      <p className="cf-call__e2e">
        <Icon name="lock" size={12} /> {state.classical.includes(call.conversationId ?? '') ? 'End-to-end encrypted' : 'End-to-end encrypted, post-quantum'}
      </p>
    </div>
  );
}
