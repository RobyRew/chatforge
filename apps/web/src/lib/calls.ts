/**
 * One-to-one voice and video calls over WebRTC.
 *
 * Media flows peer to peer, encrypted by DTLS-SRTP. What makes that end-to-end is that the offer and answer — which
 * carry each side's DTLS fingerprint — travel sealed with a key only the two members can derive (an MLS exporter
 * secret, in the worker; see chatClient.sendSignal). The server relays the sealed signals and never stores them, so
 * it cannot swap a fingerprint to sit in the middle.
 *
 * Under DTLS-SRTP every frame carries ChatForge's own encryption (mediaCrypto.ts, ADR-0048), with keys made from a secret
 * of each side that travels in the same sealed signals. A call is refused rather than made without it.
 *
 * ICE servers come from the server's configuration only (`/api/chat/ice`). With none configured, calls connect where a
 * direct path exists (the same network, or open NATs); a TURN server is needed for the rest. A call that runs through one
 * renews its credential on the way (`renewRelay`).
 */
import type { IceConfig } from '@chatforge/types';
import { api } from './api';
import { chatClient } from './chatClient';
import type { CallStatus } from './chatDb';
import { newMediaSecret, type MediaKeyInput, type MediaKind, type MediaTransformOptions } from './mediaCrypto';
import { notify } from './notifications';

export type CallPhase = 'idle' | 'outgoing' | 'incoming' | 'connecting' | 'active';

export interface CallState {
  phase: CallPhase;
  callId?: string;
  conversationId?: string;
  peerId?: string;
  /** I am the one who called. */
  caller?: boolean;
  /** Started as a video call. */
  video: boolean;
  /** The callee has been reached (their device is ringing). */
  ringing?: boolean;
  muted: boolean;
  cameraOff: boolean;
  sharing: boolean;
  /** The other side currently sends video. */
  remoteVideo: boolean;
  startedAt?: number;
  local?: MediaStream;
  remote?: MediaStream;
  error?: string;
  /** How the last call ended, for a short notice after the overlay closes. */
  last?: { status: CallStatus; dur: number; at: number };
}

type Signal =
  /** `key` (base64), in the offer and answer that start a call: that side's half of the media secret. */
  /** `re`: a change to a running call. `renew`: it moves to new relay credentials, so the other side takes one too. */
  | { k: 'offer'; id: string; sdp: string; video: boolean; re?: boolean; renew?: boolean; key?: string }
  | { k: 'answer'; id: string; sdp: string; re?: boolean; key?: string }
  | { k: 'ice'; id: string; c: RTCIceCandidateInit }
  | { k: 'ringing'; id: string }
  | { k: 'decline'; id: string }
  | { k: 'busy'; id: string }
  | { k: 'hangup'; id: string }
  /** To my own other tabs: this call was answered or declined here, stop ringing. */
  | { k: 'handled'; id: string };

/** An unanswered call gives up after this long. */
const RING_MS = 45_000;
/** An answered call that is still not connected after this long has no way through between the two networks. */
const CONNECT_MS = 30_000;
const NO_PATH = 'The call could not connect between these two networks.';
/** A connection that drops is given this long to come back before the call ends. */
const RECONNECT_MS = 12_000;
const OLD_APP = 'They have an older ChatForge open, which does not encrypt calls the way this one does. Once they reload it, call again.';
const FAKE_MEDIA_KEY = 'chatforge:fakeMedia';

/** Asked for at every call, since a relay credential lives for minutes. Without an answer the call still tries the direct path. */
function iceConfig(): Promise<IceConfig> {
  return api.chat.ice().catch(() => ({ iceServers: [] }));
}

const toB64 = (u: Uint8Array): string => btoa(String.fromCharCode(...u));
/** The other side's half of the media secret, or null when its app sent none. */
function theirSecret(key: unknown): Uint8Array | null {
  try {
    const u = Uint8Array.from(atob(String(key)), (c) => c.charCodeAt(0));
    return u.length === 32 ? u : null;
  } catch {
    return null;
  }
}

/** The codecs whose frames can be sealed: VP8, which every browser has, and Opus. The others look inside a frame to send it. */
function sealable(kind: MediaKind): RTCRtpCodec[] {
  const want = kind === 'audio' ? ['audio/opus'] : ['video/vp8', 'video/rtx', 'video/red', 'video/ulpfec'];
  return (RTCRtpReceiver.getCapabilities(kind)?.codecs ?? []).filter((c) => want.includes(c.mimeType.toLowerCase()));
}

/** How often a call checks whether its relay credential is due, and how long an unanswered renewal waits for its next try. */
const RENEW_CHECK_MS = 30_000;
const RENEW_RETRY_MS = 60_000;

/** Whether media may pass through a relay on either side. Only a pair of plainly direct addresses says it does not. */
async function isRelayed(pc: RTCPeerConnection): Promise<boolean> {
  const stats = new Map<string, Record<string, unknown>>();
  (await pc.getStats()).forEach((s: { id: string }) => stats.set(s.id, s as unknown as Record<string, unknown>));
  const all = [...stats.values()];
  const selected = all.find((s) => s.type === 'transport')?.selectedCandidatePairId as string | undefined;
  const pair = selected ? stats.get(selected) : all.find((s) => s.type === 'candidate-pair' && s.selected === true);
  const direct = (id: unknown): boolean => ['host', 'srflx'].includes(String(stats.get(String(id))?.candidateType));
  return !(pair && direct(pair.localCandidateId) && direct(pair.remoteCandidateId));
}

function fakeMediaWanted(): boolean {
  try {
    return localStorage.getItem(FAKE_MEDIA_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * A synthetic camera and microphone: an animated canvas and a quiet tone. Used only when a person turned it on with
 * `localStorage['chatforge:fakeMedia'] = '1'`, for testing calls in a browser that has no camera or microphone.
 */
function fakeMedia(video: boolean): MediaStream {
  const ctx = new AudioContext();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  gain.gain.value = 0.02;
  osc.frequency.value = 330;
  const dest = ctx.createMediaStreamDestination();
  osc.connect(gain).connect(dest);
  osc.start();
  const tracks = [...dest.stream.getAudioTracks()];
  if (video) {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const g = canvas.getContext('2d')!;
    const track = canvas.captureStream(15).getVideoTracks()[0];
    let t = 0;
    const draw = (): void => {
      t += 1;
      g.fillStyle = `hsl(${t % 360} 60% 45%)`;
      g.fillRect(0, 0, 320, 240);
      g.fillStyle = '#fff';
      g.font = 'bold 28px sans-serif';
      g.fillText('test camera', 70, 110);
      g.fillText(new Date().toLocaleTimeString(), 70, 150);
      if (track?.readyState === 'live') requestAnimationFrame(draw);
    };
    draw();
    if (track) tracks.push(track);
  }
  const stream = new MediaStream(tracks);
  // The tone stops with the call.
  for (const tr of stream.getAudioTracks()) tr.addEventListener('ended', () => void ctx.close().catch(() => undefined));
  return stream;
}

async function getMedia(video: boolean): Promise<MediaStream> {
  if (fakeMediaWanted()) return fakeMedia(video);
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot make calls.');
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: video ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotAllowedError') throw new Error(`${video ? 'Camera and microphone' : 'Microphone'} access was refused. Allow it for this site to call.`);
    if (e instanceof DOMException && e.name === 'NotFoundError') throw new Error(`No ${video ? 'camera or microphone' : 'microphone'} found.`);
    throw e;
  }
}

/** A ringing sound made with WebAudio (no audio file to load): the incoming ring, or the caller's ringback. */
class Ringer {
  private ctx: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  start(kind: 'incoming' | 'ringback'): void {
    this.stop();
    try {
      this.ctx = new AudioContext();
    } catch {
      return;
    }
    const ring = (): void => {
      const ctx = this.ctx;
      if (!ctx) return;
      const now = ctx.currentTime;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(kind === 'incoming' ? 0.12 : 0.05, now);
      gain.gain.setValueAtTime(0, now + (kind === 'incoming' ? 1.2 : 1));
      gain.connect(ctx.destination);
      for (const f of kind === 'incoming' ? [440, 480] : [425]) {
        const osc = ctx.createOscillator();
        osc.frequency.value = f;
        osc.connect(gain);
        osc.start(now);
        osc.stop(now + 1.3);
      }
    };
    ring();
    this.timer = setInterval(ring, kind === 'incoming' ? 3000 : 4000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }
}

class CallManager {
  private state: CallState = { phase: 'idle', video: false, muted: false, cameraOff: false, sharing: false, remoteVideo: false };
  private listeners = new Set<() => void>();
  private pc: RTCPeerConnection | null = null;
  private pendingOffer: string | null = null;
  private queuedIce: RTCIceCandidateInit[] = [];
  private ringTimer: ReturnType<typeof setTimeout> | null = null;
  private resendTimer: ReturnType<typeof setInterval> | null = null;
  private dropTimer: ReturnType<typeof setTimeout> | null = null;
  private ringer = new Ringer();
  private camera: MediaStreamTrack | null = null;
  private screen: MediaStreamTrack | null = null;
  /** True while this side renegotiates (adding a camera or a screen to a call). */
  private renegotiating = false;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  /** When this side's relay credential is due for renewal, and the interval between renewals: half a credential's life. */
  private renewAt = Infinity;
  private renewEvery = Infinity;
  /** Seals and opens this call's frames; made with the connection, never replaced during a call (it counts nonces). */
  private cipher: Worker | null = null;
  private secret: Uint8Array | null = null;
  private peerSecret: Uint8Array | null = null;
  /** True while a renewal is under way: addresses belonging to the new round wait until its description is in place. */
  private renewing = false;

  constructor() {
    chatClient.onSignal((conversationId, from, plaintext) => void this.onSignal(conversationId, from, plaintext));
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }
  getState(): CallState {
    return this.state;
  }
  private set(patch: Partial<CallState>): void {
    this.state = { ...this.state, ...patch };
    for (const cb of this.listeners) cb();
  }

  private send(s: Signal, to?: string): void {
    const conv = this.state.conversationId;
    const peer = to ?? this.state.peerId;
    if (!conv || !peer) return;
    // A first offer rings: the server pushes "Incoming call" to a callee with no connection open.
    void chatClient.sendSignal(conv, peer, JSON.stringify(s), { ring: s.k === 'offer' && !s.re }).catch(() => undefined);
  }

  /** Call someone in a DM. */
  async start(conversationId: string, peerId: string, video: boolean): Promise<void> {
    if (this.state.phase !== 'idle') throw new Error('You are already in a call.');
    const callId = crypto.randomUUID();
    this.set({ phase: 'outgoing', callId, conversationId, peerId, caller: true, video, ringing: false, muted: false, cameraOff: !video, sharing: false, remoteVideo: false, error: undefined, startedAt: undefined });
    try {
      const local = await getMedia(video);
      this.camera = local.getVideoTracks()[0] ?? null;
      this.set({ local });
      const pc = await this.makePc();
      for (const t of local.getTracks()) pc.addTrack(t, local);
      // An audio call still offers to receive video, so either side can turn a camera on later.
      if (!video) pc.addTransceiver('video', { direction: 'recvonly' });
      this.sealTracks(pc);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const secret = newMediaSecret();
      this.secret = secret;
      const offerSignal: Signal = { k: 'offer', id: callId, sdp: offer.sdp ?? '', video, key: toB64(secret) };
      this.send(offerSignal);
      this.ringer.start('ringback');
      this.ringTimer = setTimeout(() => this.finish('missed', true), RING_MS);
      // Signals are not stored: a callee who opens the app after a push hears the offer only if it comes again.
      // Repeat it until their device answers "ringing" (receivers ignore a repeat of a call they already have).
      this.resendTimer = setInterval(() => {
        if (this.state.phase === 'outgoing' && !this.state.ringing && this.state.callId === callId) this.send(offerSignal);
        else if (this.resendTimer) clearInterval(this.resendTimer);
      }, 4000);
    } catch (e) {
      this.finish('failed', false, e instanceof Error ? e.message : String(e));
    }
  }

  /** Answer the ringing call, with or without my camera. */
  async accept(video: boolean): Promise<void> {
    const { callId, phase } = this.state;
    if (phase !== 'incoming' || !callId || !this.pendingOffer) return;
    this.ringer.stop();
    this.limitConnecting();
    this.set({ phase: 'connecting', cameraOff: !video });
    this.send({ k: 'handled', id: callId }, chatClient.myId ?? undefined);
    try {
      const local = await getMedia(video);
      this.camera = local.getVideoTracks()[0] ?? null;
      this.set({ local });
      const pc = await this.makePc();
      await pc.setRemoteDescription({ type: 'offer', sdp: this.pendingOffer });
      this.pendingOffer = null;
      for (const t of local.getTracks()) pc.addTrack(t, local);
      this.sealTracks(pc);
      const secret = newMediaSecret();
      this.cipher?.postMessage([callId, this.peerSecret!, secret, false] satisfies MediaKeyInput);
      await this.flushIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.send({ k: 'answer', id: callId, sdp: answer.sdp ?? '', key: toB64(secret) });
    } catch (e) {
      this.send({ k: 'hangup', id: callId });
      this.finish('failed', false, e instanceof Error ? e.message : String(e));
    }
  }

  decline(): void {
    const { callId, phase } = this.state;
    if (phase !== 'incoming' || !callId) return;
    this.send({ k: 'decline', id: callId });
    this.send({ k: 'handled', id: callId }, chatClient.myId ?? undefined);
    this.finish('declined', false);
  }

  /** Hang up, or cancel a call still ringing. */
  hangup(): void {
    const { callId, phase } = this.state;
    if (phase === 'idle' || !callId) return;
    if (phase === 'incoming') return this.decline();
    this.send({ k: 'hangup', id: callId });
    this.finish(this.state.startedAt ? 'ended' : 'cancelled', true);
  }

  toggleMute(): void {
    const muted = !this.state.muted;
    for (const t of this.state.local?.getAudioTracks() ?? []) t.enabled = !muted;
    this.set({ muted });
  }

  /** Turn my camera off or on; in a call that started as voice, turning it on adds a video track (renegotiated). */
  async toggleCamera(): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    if (this.camera) {
      const off = !this.state.cameraOff;
      this.camera.enabled = !off;
      this.set({ cameraOff: off });
      return;
    }
    try {
      const cam = await getMedia(true);
      const track = cam.getVideoTracks()[0];
      cam.getAudioTracks().forEach((t) => t.stop());
      if (!track) return;
      this.camera = track;
      this.state.local?.addTrack(track);
      await this.sendVideoTrack(track);
      this.set({ cameraOff: false, local: this.state.local });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Share my screen instead of my camera, or stop sharing. */
  async toggleScreen(): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    if (this.screen) return this.stopScreen();
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.set({ error: 'This browser cannot share the screen.' });
      return;
    }
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = display.getVideoTracks()[0];
      if (!track) return;
      this.screen = track;
      track.onended = () => void this.stopScreen();
      await this.sendVideoTrack(track);
      this.set({ sharing: true });
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'NotAllowedError')) this.set({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  private async stopScreen(): Promise<void> {
    const track = this.screen;
    this.screen = null;
    track?.stop();
    const sender = this.pc?.getSenders().find((s) => s.track === track);
    if (sender) await sender.replaceTrack(this.camera && !this.state.cameraOff ? this.camera : null).catch(() => undefined);
    this.set({ sharing: false });
  }

  /** Put a video track on the wire: into an existing video sender when there is one, else as a new track (renegotiated). */
  private async sendVideoTrack(track: MediaStreamTrack): Promise<void> {
    const pc = this.pc!;
    const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
    if (sender) {
      await sender.replaceTrack(track);
      return;
    }
    const transceiver = pc.getTransceivers().find((t) => t.receiver.track.kind === 'video' && !t.sender.track);
    if (transceiver) {
      transceiver.direction = 'sendrecv';
      await transceiver.sender.replaceTrack(track);
    } else {
      pc.addTrack(track, this.state.local ?? new MediaStream([track]));
    }
    this.sealTracks(pc);
    await this.renegotiate();
  }

  /**
   * Move a relayed call to new relay credentials before the present ones die: they live ten minutes, which is what the
   * relay's monthly cap rests on. The caller starts it, both sides take a credential, and media changes over when the new
   * path is up. With no new credential to be had, the call goes on for as long as the old one lives.
   */
  private async renewRelay(): Promise<void> {
    const pc = this.pc;
    if (!pc || !this.state.caller || this.state.phase !== 'active' || Date.now() < this.renewAt) return;
    if (pc.signalingState !== 'stable' && !this.renewing) return;
    if (!(await isRelayed(pc)) || !(await this.takeNewServers(pc))) return;
    this.renewAt = Date.now() + RENEW_RETRY_MS;
    this.renewing = true;
    pc.restartIce();
    await this.renegotiate(true);
  }

  private async takeNewServers(pc: RTCPeerConnection): Promise<boolean> {
    const ice = await iceConfig();
    if (pc !== this.pc || !ice.ttl) return false;
    pc.setConfiguration({ iceServers: ice.iceServers });
    this.dueAfter(ice);
    return true;
  }

  private dueAfter(ice: IceConfig): void {
    this.renewEvery = ice.ttl ? ice.ttl * 500 : Infinity;
    this.renewAt = Date.now() + this.renewEvery;
  }

  private async renegotiate(renew = false): Promise<void> {
    const pc = this.pc;
    const { callId } = this.state;
    if (!pc || !callId) return;
    this.renegotiating = true;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.send({ k: 'offer', id: callId, sdp: offer.sdp ?? '', video: true, re: true, ...(renew ? { renew } : {}) });
  }

  /** Answered: give up if the two sides do not reach each other. ICE can pass while the media handshake never ends. */
  private limitConnecting(): void {
    if (this.ringTimer) clearTimeout(this.ringTimer);
    this.ringTimer = setTimeout(() => this.finish('failed', this.state.caller === true, NO_PATH), CONNECT_MS);
  }

  /** Put every track, both ways, through the call's own encryption. Runs before each description this side makes. */
  private sealTracks(pc: RTCPeerConnection): void {
    const through = (op: MediaTransformOptions['op'], kind: MediaKind) => new RTCRtpScriptTransform(this.cipher!, { op, kind } satisfies MediaTransformOptions);
    for (const t of pc.getTransceivers()) {
      const kind = t.receiver.track.kind as MediaKind;
      t.sender.transform ??= through('seal', kind);
      t.receiver.transform ??= through('open', kind);
      t.setCodecPreferences(sealable(kind));
    }
  }

  private async makePc(): Promise<RTCPeerConnection> {
    if (!('RTCRtpScriptTransform' in globalThis)) throw new Error("This browser cannot add ChatForge's encryption to a call. Update it, then call again.");
    const ice = await iceConfig();
    this.cipher = new Worker(new URL('../worker/media.worker.ts', import.meta.url), { type: 'module' });
    const pc = new RTCPeerConnection({ iceServers: ice.iceServers });
    this.pc = pc;
    this.dueAfter(ice);
    this.renewTimer = setInterval(() => void this.renewRelay().catch(() => undefined), RENEW_CHECK_MS);
    const remote = new MediaStream();
    this.set({ remote });
    pc.onicecandidate = (e) => {
      if (e.candidate && this.state.callId) this.send({ k: 'ice', id: this.state.callId, c: e.candidate.toJSON() });
    };
    pc.ontrack = (e) => {
      this.sealTracks(pc);
      const stream = this.state.remote ?? new MediaStream();
      if (!stream.getTracks().includes(e.track)) stream.addTrack(e.track);
      const updateVideo = (): void => this.set({ remoteVideo: stream.getVideoTracks().some((t) => !t.muted && t.readyState === 'live'), remote: stream });
      e.track.onunmute = updateVideo;
      e.track.onmute = updateVideo;
      e.track.onended = updateVideo;
      updateVideo();
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') {
        if (this.ringTimer) clearTimeout(this.ringTimer);
        if (this.dropTimer) clearTimeout(this.dropTimer);
        this.dropTimer = null;
        if (this.state.phase !== 'active') this.set({ phase: 'active', startedAt: this.state.startedAt ?? Date.now() });
      } else if (s === 'disconnected') {
        this.dropTimer ??= setTimeout(() => this.finish('ended', true), RECONNECT_MS);
      } else if (s === 'failed') {
        this.finish(this.state.startedAt ? 'ended' : 'failed', true, this.state.startedAt ? undefined : NO_PATH);
      }
    };
    return pc;
  }

  private async flushIce(): Promise<void> {
    const pc = this.pc;
    if (!pc?.remoteDescription) return;
    for (const c of this.queuedIce.splice(0)) await pc.addIceCandidate(c).catch(() => undefined);
  }

  private async onSignal(conversationId: string, from: string, plaintext: string): Promise<void> {
    let s: Signal;
    try {
      s = JSON.parse(plaintext) as Signal;
    } catch {
      return;
    }
    if (typeof s?.id !== 'string') return;
    const st = this.state;
    const same = st.callId === s.id && st.conversationId === conversationId;
    const fromMe = from === chatClient.myId;

    switch (s.k) {
      case 'offer': {
        if (fromMe) return;
        if (same && s.re && this.pc) {
          // Both sides renegotiating at once (glare): the caller's offer wins, the callee's waits for it.
          if (this.renegotiating && st.caller) return;
          this.renegotiating = false;
          // The other side added a camera or a screen, or renews the relay credentials.
          if (s.renew) {
            this.renewing = true;
            await this.takeNewServers(this.pc);
            if (!this.pc) return;
          }
          await this.pc.setRemoteDescription({ type: 'offer', sdp: s.sdp }).finally(() => (this.renewing = false));
          this.sealTracks(this.pc);
          await this.flushIce();
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          this.send({ k: 'answer', id: s.id, sdp: answer.sdp ?? '', re: true });
          return;
        }
        if (st.phase !== 'idle') {
          if (!same) void chatClient.sendSignal(conversationId, from, JSON.stringify({ k: 'busy', id: s.id } satisfies Signal));
          return;
        }
        this.peerSecret = theirSecret(s.key);
        if (!this.peerSecret) {
          void chatClient.sendSignal(conversationId, from, JSON.stringify({ k: 'decline', id: s.id } satisfies Signal));
          this.set({ error: OLD_APP });
          return;
        }
        this.pendingOffer = s.sdp;
        this.queuedIce = [];
        this.set({ phase: 'incoming', callId: s.id, conversationId, peerId: from, caller: false, video: s.video, muted: false, cameraOff: !s.video, sharing: false, remoteVideo: false, error: undefined, startedAt: undefined });
        this.send({ k: 'ringing', id: s.id });
        this.ringer.start('incoming');
        notify(s.video ? 'Incoming video call' : 'Incoming call', 'Open ChatForge to answer');
        this.ringTimer = setTimeout(() => this.finish('missed', false), RING_MS);
        return;
      }
      case 'answer':
        if (!same || !this.pc) return;
        if (!s.re) {
          const theirs = theirSecret(s.key);
          if (!theirs) {
            this.send({ k: 'hangup', id: s.id });
            this.finish('failed', true, OLD_APP);
            return;
          }
          this.cipher?.postMessage([s.id, this.secret!, theirs, true] satisfies MediaKeyInput);
        }
        await this.pc.setRemoteDescription({ type: 'answer', sdp: s.sdp });
        if (s.re) {
          this.renegotiating = false;
          if (this.renewing) {
            this.renewing = false;
            this.renewAt = Date.now() + this.renewEvery;
            await this.flushIce();
          }
          return;
        }
        this.ringer.stop();
        this.limitConnecting();
        this.set({ phase: 'connecting' });
        await this.flushIce();
        return;
      case 'ice':
        if (!same) return;
        if (this.pc?.remoteDescription && !this.renewing) await this.pc.addIceCandidate(s.c).catch(() => undefined);
        else this.queuedIce.push(s.c);
        return;
      case 'ringing':
        if (same && st.phase === 'outgoing') this.set({ ringing: true });
        return;
      case 'decline':
        if (same && st.caller) this.finish('declined', true);
        return;
      case 'busy':
        if (same && st.caller) this.finish('busy', true);
        return;
      case 'hangup':
        if (same) this.finish(st.phase === 'incoming' ? 'missed' : st.startedAt ? 'ended' : 'cancelled', st.caller === true);
        return;
      case 'handled':
        // Answered or declined in another tab of mine.
        if (fromMe && same && st.phase === 'incoming') this.finish('ended', false, undefined, true);
        return;
    }
  }

  /**
   * End the call and clean up. The caller writes the call into the conversation history (`log`); `quiet` skips the
   * notice (another tab of mine took it).
   */
  private finish(status: CallStatus, log: boolean, error?: string, quiet = false): void {
    const { conversationId, video, startedAt, phase } = this.state;
    if (phase === 'idle') return;
    if (this.ringTimer) clearTimeout(this.ringTimer);
    if (this.dropTimer) clearTimeout(this.dropTimer);
    if (this.resendTimer) clearInterval(this.resendTimer);
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.ringTimer = null;
    this.dropTimer = null;
    this.resendTimer = null;
    this.renewTimer = null;
    this.renewing = false;
    this.ringer.stop();
    for (const t of this.state.local?.getTracks() ?? []) t.stop();
    this.screen?.stop();
    this.screen = null;
    this.camera = null;
    this.pc?.close();
    this.pc = null;
    this.cipher?.terminate();
    this.cipher = null;
    this.secret = null;
    this.peerSecret = null;
    this.pendingOffer = null;
    this.queuedIce = [];
    this.renegotiating = false;
    const dur = startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0;
    if (log && conversationId) void chatClient.sendCallLog(conversationId, { video, dur, status: status === 'cancelled' && !startedAt ? 'missed' : status }).catch(() => undefined);
    this.state = { phase: 'idle', video: false, muted: false, cameraOff: false, sharing: false, remoteVideo: false, ...(quiet ? {} : { last: { status, dur, at: Date.now() } }), ...(error ? { error } : {}) };
    for (const cb of this.listeners) cb();
  }

  clearError(): void {
    if (this.state.error) this.set({ error: undefined });
  }
}

export const callManager = new CallManager();
