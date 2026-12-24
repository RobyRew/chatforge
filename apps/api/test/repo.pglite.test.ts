import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleChatRepo } from '../src/chat/repo';
import { setDb } from '../src/db/index';
import { openPglite } from '../src/db/pglite';
import { user } from '../src/db/schema';

// The Drizzle repository against real SQL: PGlite with every migration applied.
const repo = new DrizzleChatRepo();
let close: () => Promise<void> = async () => undefined;

beforeAll(async () => {
  const opened = await openPglite();
  close = opened.close;
  setDb(opened.db);
  await opened.db.insert(user).values(
    ['ana', 'ben', 'cid', 'dee', 'eve'].map((n) => ({ id: `u-${n}`, logtoSub: `t:${n}`, email: `${n}@x.test`, name: n, username: n })),
  );
}, 30_000);

afterAll(async () => {
  await close();
});

describe('DrizzleChatRepo on PGlite', () => {
  it('lists conversations newest activity first, with the newest seq and time', async () => {
    const dm = await repo.createDm('u-ana', 'u-ben');
    const group = await repo.createGroup('u-ana', 'Trip', ['u-ben', 'u-cid']);
    await repo.appendMessage(dm.id, 'u-ben', 'b25l');
    await new Promise((r) => setTimeout(r, 15));
    await repo.appendMessage(group.id, 'u-cid', 'dHdv');
    await repo.appendMessage(group.id, 'u-ana', 'dGhyZWU=');

    const list = await repo.listConversations('u-ana');
    expect(list.map((c) => c.id)).toEqual([group.id, dm.id]);
    const [g, d] = list;
    expect(g).toMatchObject({ kind: 'group', title: 'Trip', lastSeq: 2, lastReadSeq: 0 });
    expect(d).toMatchObject({ kind: 'dm', lastSeq: 1 });
    expect(typeof g!.lastMessageAt).toBe('number');
    expect(g!.lastMessageAt!).toBeGreaterThanOrEqual(d!.lastMessageAt!);
    expect(Math.abs(g!.lastMessageAt! - Date.now())).toBeLessThan(60_000);
    expect(g!.peers.map((p) => p.id).sort()).toEqual(['u-ben', 'u-cid']);
    expect(g!.reads).toEqual({ 'u-ben': 0, 'u-cid': 0 });
  });

  it('moves read and delivery positions forward only, and shares a read only as a receipt', async () => {
    const { id } = await repo.createDm('u-ben', 'u-cid');
    for (let i = 0; i < 5; i++) await repo.appendMessage(id, 'u-ben', `bSR7aX0=${i}`);

    await repo.setDelivered(id, 'u-cid', 4);
    await repo.setLastRead(id, 'u-cid', 3); // quiet
    let forBen = (await repo.listConversations('u-ben')).find((c) => c.id === id)!;
    expect(forBen.delivered['u-cid']).toBe(4);
    expect(forBen.reads['u-cid']).toBe(0);
    expect((await repo.listConversations('u-cid')).find((c) => c.id === id)!.lastReadSeq).toBe(3);

    await repo.setLastRead(id, 'u-cid', 5, { receipt: true });
    await repo.setLastRead(id, 'u-cid', 2, { receipt: true }); // older: ignored
    await repo.setDelivered(id, 'u-cid', 1); // older: ignored
    forBen = (await repo.listConversations('u-ben')).find((c) => c.id === id)!;
    expect(forBen.reads['u-cid']).toBe(5);
    expect(forBen.delivered['u-cid']).toBe(5);
    expect((await repo.listConversations('u-cid')).find((c) => c.id === id)!.lastReadSeq).toBe(5);
  });

  it('returns an empty conversation with lastSeq 0 and no message time', async () => {
    const { id } = await repo.createDm('u-ana', 'u-cid');
    const c = (await repo.listConversations('u-cid')).find((x) => x.id === id)!;
    expect(c).toMatchObject({ lastSeq: 0, lastMessageAt: null });
    expect(typeof c.createdAt).toBe('number');
  });

  it('keeps per-member settings, pins, timers and expiry in SQL', async () => {
    const { id } = await repo.createDm('u-ana', 'u-ben', {});
    expect(await repo.updateMemberSettings(id, 'u-ana', { mutedUntil: Date.now() + 60_000, archived: true, pinned: true, markedUnread: true })).toBe(true);
    expect(await repo.updateMemberSettings(id, 'u-nobody', { archived: true })).toBe(false);
    const mine = (await repo.listConversations('u-ana')).find((c) => c.id === id)!.settings!;
    expect(mine).toMatchObject({ archived: true, pinned: true, markedUnread: true, accepted: true });
    expect(mine.mutedUntil).toBeGreaterThan(Date.now());
    expect(await repo.countPinned('u-ana')).toBe(1);
    await repo.setLastRead(id, 'u-ana', 0);
    expect((await repo.listConversations('u-ana')).find((c) => c.id === id)!.settings!.markedUnread).toBe(false);

    await repo.setMessageTtl(id, 60);
    expect(await repo.getMessageTtl(id)).toBe(60);
    const m = await repo.appendMessage(id, 'u-ben', 'dHRs', { ttl: 60 });
    expect(m.expiresAt! - m.createdAt).toBeGreaterThanOrEqual(59_000);
    expect(await repo.expireMessages(new Date(Date.now() + 30_000))).toEqual([]);
    expect(await repo.expireMessages(new Date(Date.now() + 61_000))).toEqual([{ conversationId: id, seq: m.seq }]);
    expect((await repo.listMessages(id)).at(-1)).toMatchObject({ ciphertext: '' });
  });

  it('marks a DM from a stranger as a request and knows who shares a group', async () => {
    const group = await repo.createGroup('u-ana', 'Shared', ['u-cid']);
    expect(group.id).toBeTruthy();
    expect(await repo.sharesGroup('u-ana', 'u-cid')).toBe(true);
    expect(await repo.sharesGroup('u-ben', 'u-dee')).toBe(false);
    expect(await repo.conversationKind(group.id)).toBe('group');

    const { id } = await repo.createDm('u-ben', 'u-dee', { pendingForB: true });
    expect(await repo.memberAccepted(id, 'u-dee')).toBe(false);
    expect(await repo.memberAccepted(id, 'u-ben')).toBe(true);
    // An unaccepted conversation shares nothing of dee's: ben is not among dee's peers through it.
    expect(await repo.conversationPeers('u-dee')).not.toContain('u-ben');
    await repo.updateMemberSettings(id, 'u-dee', { accepted: true });
    expect(await repo.conversationPeers('u-dee')).toContain('u-ben');
  });

  it('blocks silently and leaves blocked senders out of a DM for the blocker', async () => {
    const { id } = await repo.createDm('u-ana', 'u-cid');
    await repo.appendMessage(id, 'u-cid', 'Zmlyc3Q=');
    await repo.block('u-ana', 'u-cid');
    await repo.block('u-ana', 'u-cid'); // twice is once
    expect(await repo.isBlocked('u-ana', 'u-cid')).toBe(true);
    expect(await repo.isBlocked('u-cid', 'u-ana')).toBe(false);
    expect((await repo.listBlocked('u-ana')).map((b) => b.id)).toEqual(['u-cid']);
    expect(await repo.listMessages(id, { viewerId: 'u-ana' })).toEqual([]);
    expect(await repo.listMessages(id, { viewerId: 'u-cid' })).toHaveLength(1);
    expect(await repo.unblock('u-ana', 'u-cid')).toBe(true);
    expect(await repo.unblock('u-ana', 'u-cid')).toBe(false);
    expect(await repo.listMessages(id, { viewerId: 'u-ana' })).toHaveLength(1);
  });

  it('stores privacy settings and reports', async () => {
    expect(await repo.getPrivacy('u-ben')).toEqual({ presenceVisibility: 'everyone', groupAddPolicy: 'everyone', readReceipts: true, typingIndicators: true });
    expect(await repo.setPrivacy('u-ben', { presenceVisibility: 'contacts', readReceipts: false })).toMatchObject({ presenceVisibility: 'contacts', readReceipts: false, typingIndicators: true });

    const { id } = await repo.createReport({ reporterId: 'u-ben', reportedUserId: 'u-ana', conversationId: null, reason: 'spam', details: 'x', evidence: [{ senderId: 'u-ana', text: 'buy', ts: 1 }] });
    const open = await repo.listReports('open');
    expect(open.find((r) => r.id === id)).toMatchObject({ reason: 'spam', reporter: { id: 'u-ben' }, reported: { id: 'u-ana' }, evidence: [{ text: 'buy' }] });
    expect(await repo.resolveReport(id, 'u-cid', 'dismissed', 'fine')).toBe(true);
    expect((await repo.listReports('dismissed')).find((r) => r.id === id)).toMatchObject({ status: 'dismissed', resolvedBy: 'u-cid', resolutionNote: 'fine' });
  });

  it('keeps group roles, info, permissions, invites and join requests in SQL', async () => {
    const { id } = await repo.createGroup('u-ana', 'Roles', ['u-ben', 'u-cid'], { description: 'd' });
    expect(await repo.memberRole(id, 'u-ana')).toBe('owner');
    expect(await repo.memberRole(id, 'u-ben')).toBe('member');
    expect(await repo.setMemberRole(id, 'u-ben', 'u-cid', 'admin')).toBe(false);
    expect(await repo.setMemberRole(id, 'u-ana', 'u-ben', 'admin')).toBe(true);
    expect(await repo.addGroupMember(id, 'u-ben', 'u-dee')).toBe(true); // an admin adds
    expect(await repo.removeGroupMember(id, 'u-ben', 'u-dee')).toBe(true); // and removes a member
    expect(await repo.removeGroupMember(id, 'u-cid', 'u-ben')).toBe(false); // a member removes nobody else
    expect(await repo.removeGroupMember(id, 'u-ana', 'u-ana')).toBe(false); // the owner does not leave

    const summary = (await repo.listConversations('u-ana')).find((c) => c.id === id)!;
    expect(summary.group).toMatchObject({ description: 'd', myRole: 'owner', roles: { 'u-ben': 'admin' }, inviteCode: null, joinRequests: [] });
    expect((await repo.listConversations('u-cid')).find((c) => c.id === id)!.group).not.toHaveProperty('inviteCode');

    expect(await repo.transferOwnership(id, 'u-ana', 'u-cid')).toBe(true);
    expect(await repo.memberRole(id, 'u-cid')).toBe('owner');
    expect(await repo.memberRole(id, 'u-ana')).toBe('admin');

    await repo.updateGroupInfo(id, { title: 'Renamed', image: '/api/blobs/0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e' });
    await repo.updateGroupPermissions(id, { onlyAdminsSend: true, joinApproval: true });
    expect(await repo.groupMeta(id)).toMatchObject({ title: 'Renamed', onlyAdminsSend: true, joinApproval: true, memberCount: 3 });

    const first = await repo.createInvite(id, 'u-cid');
    const second = await repo.createInvite(id, 'u-cid');
    expect(await repo.conversationForInvite(first)).toBeNull();
    expect(await repo.conversationForInvite(second)).toBe(id);
    expect(await repo.activeInvite(id)).toBe(second);
    await repo.addJoinRequest(id, 'u-dee');
    await repo.addJoinRequest(id, 'u-dee');
    expect((await repo.listJoinRequests(id)).map((p) => p.id)).toEqual(['u-dee']);
    expect((await repo.listConversations('u-cid')).find((c) => c.id === id)!.group!.joinRequests!.map((p) => p.id)).toEqual(['u-dee']);
    expect(await repo.hasJoinRequest(id, 'u-dee')).toBe(true);
    expect(await repo.removeJoinRequest(id, 'u-dee')).toBe(true);
    await repo.revokeInvites(id);
    expect(await repo.activeInvite(id)).toBeNull();
  });

  it('keeps story conversations, their audience apart, accepted DMs and story settings in SQL', async () => {
    const { id, created } = await repo.storyChannel('u-ana');
    expect(created).toBe(true);
    expect(await repo.storyChannel('u-ana')).toEqual({ id, created: false });
    expect(await repo.findStoryChannel('u-ana')).toBe(id);
    expect(await repo.storyOwner(id)).toBe('u-ana');
    expect(await repo.conversationKind(id)).toBe('story');
    expect(await repo.getMessageTtl(id)).toBe(86_400);
    expect(await repo.addStoryViewer(id, 'u-ana', 'u-ben')).toBe(true);
    expect(await repo.addStoryViewer(id, 'u-ana', 'u-ben')).toBe(false);
    expect(await repo.addStoryViewer(id, 'u-ben', 'u-cid')).toBe(false); // not ben's story
    expect(await repo.addStoryViewer(id, 'u-ana', 'u-cid')).toBe(true);
    const ben = (await repo.listConversations('u-ben')).find((c) => c.id === id)!;
    expect(ben.kind).toBe('story');
    expect(ben.peers.map((p) => p.id)).toEqual(['u-ana']);
    expect((await repo.listConversations('u-ana')).find((c) => c.id === id)!.peers.map((p) => p.id).sort()).toEqual(['u-ben', 'u-cid']);
    const benPeers = await repo.conversationPeers('u-ben');
    expect(benPeers).toContain('u-ana');
    expect(await repo.removeStoryViewer(id, 'u-ana', 'u-cid')).toBe(true);
    expect(await repo.isMember(id, 'u-cid')).toBe(false);
    expect(await repo.getStorySettings('u-ana')).toEqual({ audience: 'contacts', list: [] });
    await repo.setStorySettings('u-ana', { audience: 'only', list: ['u-ben'] });
    expect(await repo.getStorySettings('u-ana')).toEqual({ audience: 'only', list: ['u-ben'] });
    const dm = await repo.createDm('u-ben', 'u-eve', { pendingForB: true });
    expect(await repo.hasAcceptedDm('u-ben', 'u-eve')).toBe(false);
    await repo.updateMemberSettings(dm.id, 'u-eve', { accepted: true });
    expect(await repo.hasAcceptedDm('u-ben', 'u-eve')).toBe(true);
  });

  it('keeps linked devices, their KeyPackages, Welcomes, sender devices and add locks in SQL', async () => {
    const d1 = await repo.registerDevice('u-eve', { name: 'Laptop', secretHash: 'h1', approved: true, linkCodeHash: null, linkExpiresAt: null });
    const d2 = await repo.registerDevice('u-eve', { name: 'Phone', secretHash: 'h2', approved: false, linkCodeHash: 'code', linkExpiresAt: Date.now() + 60_000 });
    expect(await repo.deviceAuth(d1.id)).toMatchObject({ userId: 'u-eve', secretHash: 'h1', approved: true, revoked: false });
    expect(await repo.deviceAuth('not-a-uuid')).toBeNull();
    expect(await repo.approvedDeviceIds('u-eve')).toEqual([d1.id]);
    expect(await repo.approveDeviceByCode('u-eve', 'wrong', Date.now())).toBeNull();
    expect(await repo.approveDeviceByCode('u-ben', 'code', Date.now())).toBeNull();
    expect(await repo.approveDeviceByCode('u-eve', 'code', Date.now())).toBe(d2.id);
    expect(await repo.approveDeviceByCode('u-eve', 'code', Date.now())).toBeNull(); // single use
    await repo.publishKeyPackages('u-eve', d1.id, ['k1a', 'k1b']);
    await repo.publishKeyPackages('u-eve', d2.id, ['k2a']);
    expect(await repo.countKeyPackages('u-eve', d1.id)).toBe(2);
    expect((await repo.claimDeviceKeyPackages('u-eve')).map((p) => p.keyPackage).sort()).toEqual(['k1a', 'k2a']);
    expect(await repo.claimDeviceKeyPackages('u-eve', [d2.id])).toEqual([]);
    // Per cipher suite: nobody is handed a KeyPackage of another one (ADR-0047). One classical package (k1b) is left.
    await repo.publishKeyPackages('u-eve', d1.id, ['pq1', 'pq2', 'pq3'], 83);
    expect([await repo.countKeyPackages('u-eve', d1.id, 83), await repo.countKeyPackages('u-eve', d1.id, 1)]).toEqual([3, 1]);
    expect(await repo.claimDeviceKeyPackages('u-eve', [d1.id], 83)).toEqual([{ deviceId: d1.id, keyPackage: 'pq1' }]);
    expect(await repo.claimKeyPackage('u-eve', 83)).toBe('pq2');
    expect(await repo.claimKeyPackage('u-eve')).toBe('k1b');
    expect(await repo.claimKeyPackage('u-eve')).toBeNull();
    expect(await repo.withdrawKeyPackages('u-eve', d1.id, 1)).toBe(0);
    expect(await repo.withdrawKeyPackages('u-eve', d1.id, 83)).toBe(1);
    expect(await repo.renameDevice('u-eve', d2.id, 'Work phone')).toBe(true);
    const { id: conv } = await repo.createDm('u-eve', 'u-ana');
    await repo.storeWelcome(conv, 'u-eve', 'u-ana', 'w-d2', d2.id);
    await repo.storeWelcome(conv, 'u-eve', 'u-ana', 'w-any');
    expect((await repo.listWelcomes('u-eve', d1.id)).map((w) => w.welcome)).toEqual(['w-any']);
    expect((await repo.listWelcomes('u-eve', d2.id)).map((w) => w.welcome).sort()).toEqual(['w-any', 'w-d2']);
    const msg = await repo.appendMessage(conv, 'u-eve', 'Y3Q=', { senderDevice: d1.id });
    expect(msg.senderDevice).toBe(d1.id);
    expect((await repo.listMessages(conv)).at(-1)!.senderDevice).toBe(d1.id);
    expect(await repo.lockDeviceAdd(conv, d2.id)).toBe(true);
    expect(await repo.lockDeviceAdd(conv, d2.id)).toBe(false);
    await repo.releaseDeviceAdd(conv, d2.id);
    expect(await repo.lockDeviceAdd(conv, d2.id)).toBe(true);
    expect(await repo.revokeDevice('u-eve', d2.id)).toBe(true);
    expect(await repo.revokeDevice('u-eve', d2.id)).toBe(false);
    expect((await repo.listDevices('u-eve')).map((d) => d.name)).toEqual(['Laptop']);
    expect(await repo.approvedDeviceIds('u-eve')).toEqual([d1.id]);
  });

  it('allocates seqs one at a time under concurrent appends, returns a resent client id once, and shares no emails', async () => {
    const { id } = await repo.createGroup('u-ana', 'Busy', ['u-ben']);
    const seqs = (await Promise.all(Array.from({ length: 8 }, (_, i) => repo.appendMessage(id, i % 2 ? 'u-ana' : 'u-ben', `c${i}`)))).map((m) => m.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const first = await repo.appendMessage(id, 'u-ana', 'once', { clientId: 'k1' });
    const again = await repo.appendMessage(id, 'u-ana', 'once', { clientId: 'k1' });
    expect(again).toMatchObject({ seq: first.seq, duplicate: true });
    expect((await repo.listMessages(id, { afterSeq: 0, limit: 100 })).filter((m) => m.ciphertext === 'once')).toHaveLength(1);
    const peers = (await repo.listConversations('u-ben')).find((c) => c.id === id)!.peers;
    expect(peers.every((p) => p.email === '')).toBe(true);
  });

  it('keeps slow mode, the last-sent time and chat folders in SQL', async () => {
    const { id } = await repo.createGroup('u-cid', 'Slow', ['u-dee']);
    expect((await repo.groupMeta(id))!.slowModeSec).toBeNull();
    await repo.updateGroupPermissions(id, { slowModeSec: 60 });
    expect((await repo.groupMeta(id))!.slowModeSec).toBe(60);
    expect((await repo.listConversations('u-dee')).find((c) => c.id === id)!.group!.slowModeSec).toBe(60);
    expect(await repo.lastSentAt(id, 'u-dee')).toBeNull();
    await repo.touchLastSent(id, 'u-dee', 1_800_000_000_000);
    expect(await repo.lastSentAt(id, 'u-dee')).toBe(1_800_000_000_000);
    expect(await repo.getFolders('u-dee')).toEqual([]);
    const folders = [{ id: 'f1', name: 'Work', emoji: '💼', include: [id], exclude: [], groups: true }];
    await repo.setFolders('u-dee', folders);
    expect(await repo.getFolders('u-dee')).toEqual(folders);
    expect(await repo.getFolders('u-cid')).toEqual([]);
  });
});
