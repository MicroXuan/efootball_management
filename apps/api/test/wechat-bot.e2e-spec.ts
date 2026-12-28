import { createHmac, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { config } from 'dotenv';
import request from 'supertest';
import { PasswordService } from '../src/admin-auth/password.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { createTestApp } from './test-app.js';

config({ path: '../../.env', quiet: true });

describe('WeChat bot foundation acceptance', () => {
  const prisma = new PrismaService();
  const runId = randomUUID();
  const groupWechatIds = {
    query: `query-${runId}@chatroom`,
    auction: `auction-${runId}@chatroom`,
    combined: `combined-${runId}@chatroom`,
  } as const;
  const contactWechatId = `contact-${runId}`;
  const adminUsername = `wechat-bot-${runId}`;
  const mainOpenId = `test-openid-wechat-bot-main-${runId}`;
  const opponentOpenId = `test-openid-wechat-bot-opponent-${runId}`;
  let app: INestApplication;
  let adminId = '';
  let adminToken = '';
  let userId = '';
  let opponentUserId = '';
  let userToken = '';
  let leagueId = '';
  let seasonId = '';
  let competitionId = '';
  let stageId = '';
  let teamCatalogId = '';
  let leagueTeamId = '';
  let deviceId = '';
  let deviceToken = '';
  const devices: string[] = [];

  const adminAuth = () => ({ Authorization: `Bearer ${adminToken}` });

  function bridgeHeaders(path: string) {
    const timestamp = new Date().toISOString();
    const nonce = randomUUID();
    const signature = createHmac('sha256', deviceToken)
      .update(`POST\n${path}\n${timestamp}\n${nonce}`)
      .digest('hex');
    return {
      Authorization: `Bridge ${deviceToken}`,
      'X-Bridge-Device': deviceId,
      'X-Bridge-Timestamp': timestamp,
      'X-Bridge-Nonce': nonce,
      'X-Bridge-Signature': signature,
    };
  }

  function bridgePost(path: string, body: object) {
    return request(app.getHttpServer()).post(path).set(bridgeHeaders(path)).send(body);
  }

  beforeAll(async () => {
    await prisma.$connect();
    app = await createTestApp();
    const passwordService = app.get(PasswordService);
    const admin = await prisma.adminAccount.create({
      data: {
        username: adminUsername,
        displayName: '机器人验收管理员',
        passwordHash: await passwordService.hash('wechat-bot-password-123'),
        platformRole: 'PLATFORM_ADMIN',
      },
    });
    adminId = admin.id;
    const loggedIn = await request(app.getHttpServer())
      .post('/v1/admin/auth/login')
      .send({ username: adminUsername, password: 'wechat-bot-password-123' })
      .expect(200);
    adminToken = loggedIn.body.accessToken as string;

    const mainLogin = await request(app.getHttpServer())
      .post('/v1/auth/wechat')
      .send({ code: `test-code-wechat-bot-main-${runId}` })
      .expect(200);
    userToken = mainLogin.body.accessToken as string;
    userId = (await prisma.user.findUniqueOrThrow({ where: { wechatOpenId: mainOpenId } })).id;

    await request(app.getHttpServer())
      .post('/v1/auth/wechat')
      .send({ code: `test-code-wechat-bot-opponent-${runId}` })
      .expect(200);
    opponentUserId = (await prisma.user.findUniqueOrThrow({ where: { wechatOpenId: opponentOpenId } })).id;

    const league = await prisma.league.create({
      data: {
        name: `微信机器人验收联赛 ${runId.slice(0, 8)}`,
        shortName: '机器人验收',
        edition: 'NATIONAL',
        defaultPlatform: 'MOBILE',
        defaultServerRegion: 'CN',
        createdByAdminId: adminId,
      },
    });
    leagueId = league.id;
    const now = Date.now();
    const season = await prisma.leagueSeason.create({
      data: {
        leagueId,
        seasonNumber: 1,
        displayName: '机器人验收赛季',
        isFirstSeason: true,
        registrationOpensAt: new Date(now - 7 * 86_400_000),
        registrationClosesAt: new Date(now - 86_400_000),
        startsAt: new Date(now - 3_600_000),
        endsAt: new Date(now + 30 * 86_400_000),
        superCapacity: 2,
        championCapacity: 2,
        promotionCount: 1,
        status: 'IN_PROGRESS',
        createdByAdminId: adminId,
      },
    });
    seasonId = season.id;

    const competition = await prisma.competition.create({
      data: {
        seasonId,
        competitionType: 'DIVISION_LEAGUE',
        name: '甲级联赛',
        description: '微信机器人端到端验收赛程',
        platform: 'MOBILE',
        serverRegion: 'CN',
        participantType: 'INDIVIDUAL',
        format: 'ROUND_ROBIN',
        status: 'IN_PROGRESS',
        registrationOpensAt: new Date(now - 7 * 86_400_000),
        registrationClosesAt: new Date(now - 86_400_000),
        startsAt: new Date(now - 3_600_000),
        endsAt: new Date(now + 30 * 86_400_000),
        participantLimit: 2,
        createdByAdminId: adminId,
      },
    });
    competitionId = competition.id;
    const [home, away] = await Promise.all([
      prisma.competitionParticipant.create({
        data: {
          competitionId,
          individualUserId: userId,
          admissionSequence: 1,
          displayNameSnapshot: '上海申花',
        },
      }),
      prisma.competitionParticipant.create({
        data: {
          competitionId,
          individualUserId: opponentUserId,
          admissionSequence: 2,
          displayNameSnapshot: '成都蓉城',
        },
      }),
    ]);
    const stage = await prisma.competitionStage.create({
      data: {
        competitionId,
        stageCode: 'LEAGUE',
        displayName: '常规赛',
        sequence: 1,
        status: 'PUBLISHED',
        publishedAt: new Date(),
      },
    });
    stageId = stage.id;
    await prisma.competitionMatch.create({
      data: {
        stageId,
        roundNumber: 1,
        pairingKey: `${home.id}:${away.id}`,
        matchNumber: 1,
        homeParticipantId: home.id,
        awayParticipantId: away.id,
        plannedAt: new Date(now + 86_400_000),
      },
    });
    const catalog = await prisma.teamCatalogItem.create({
      data: { sourceType: 'CUSTOM', nameZh: '上海申花', shortName: '申花' },
    });
    teamCatalogId = catalog.id;
    leagueTeamId = (await prisma.leagueTeam.create({
      data: {
        leagueId,
        ownerUserId: userId,
        ownerAlias: '验收用户',
        catalogTeamId: teamCatalogId,
        teamNumber: 1,
        name: '上海申花',
        shortName: '申花',
      },
    })).id;
  });

  afterAll(async () => {
    for (const deviceId of devices) {
      await prisma.wechatBindingCode.deleteMany({ where: { OR: [{ consumedByDeviceId: deviceId }, { userId }] } });
      await prisma.wechatIdentityBinding.deleteMany({ where: { deviceId } });
      await prisma.wechatOutboxMessage.deleteMany({ where: { deviceId } });
      await prisma.wechatInboundMessage.deleteMany({ where: { deviceId } });
      await prisma.wechatBridgeRequestReceipt.deleteMany({ where: { deviceId } });
      await prisma.wechatGroupScheduleSource.deleteMany({ where: { groupBinding: { deviceId } } });
      await prisma.wechatGroupCapability.deleteMany({ where: { groupBinding: { deviceId } } });
      await prisma.wechatGroupBinding.deleteMany({ where: { deviceId } });
      await prisma.wechatObservedMember.deleteMany({ where: { deviceId } });
      await prisma.wechatObservedGroup.deleteMany({ where: { deviceId } });
      await prisma.wechatBotDevice.deleteMany({ where: { id: deviceId } });
    }
    if (stageId) {
      await prisma.competitionMatch.deleteMany({ where: { stageId } });
      await prisma.competitionStage.deleteMany({ where: { id: stageId } });
    }
    if (competitionId) {
      await prisma.competitionParticipant.deleteMany({ where: { competitionId } });
      await prisma.competition.deleteMany({ where: { id: competitionId } });
    }
    if (leagueTeamId) await prisma.leagueTeam.deleteMany({ where: { id: leagueTeamId } });
    if (teamCatalogId) await prisma.teamCatalogItem.deleteMany({ where: { id: teamCatalogId } });
    if (seasonId) await prisma.leagueSeason.deleteMany({ where: { id: seasonId } });
    await prisma.auditLog.deleteMany({ where: { actorAdminId: adminId } });
    if (leagueId) await prisma.league.deleteMany({ where: { id: leagueId } });
    await prisma.refreshSession.deleteMany({ where: { userId: { in: [userId, opponentUserId].filter(Boolean) } } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, opponentUserId].filter(Boolean) } } });
    await prisma.adminMutationReceipt.deleteMany({ where: { adminId } });
    await prisma.adminSession.deleteMany({ where: { adminId } });
    await prisma.adminAccount.deleteMany({ where: { id: adminId } });
    if (app) await app.close();
    await prisma.$disconnect();
  });

  it('pins a new agent device and refuses cross-channel heartbeats without disabling it', async () => {
    const created = await request(app.getHttpServer()).post('/v1/admin/wechat-bot/devices')
      .set(adminAuth()).send({ name: 'Agent WeChat 验收机器人' }).expect(201);
    deviceId = created.body.device.id;
    devices.push(deviceId);
    deviceToken = created.body.token;
    const url = '/v1/wechat-bot/bridge/agent-wechat/heartbeat';
    const input = {
      wechatAccountId: `agent-${runId}`, wechatVersion: 'agent-wechat/4.15.0', loginStatus: 'LOGGED_IN',
      screenLocked: false, outboundQueueDepth: 0, observedGroupsComplete: true,
      observedGroups: [{ wechatGroupId: `pilot-${runId}@chatroom`, displayName: '独立试验群' }]
    };
    await bridgePost(url, input).expect(200);
    await bridgePost('/v1/wechat-bot/bridge/heartbeat', { ...input, wechatVersion: '4.1.15.50' }).expect(409);
    await bridgePost(url, { ...input, wechatAccountId: 'unexpected' }).expect(409);
    const current = await prisma.wechatBotDevice.findUniqueOrThrow({ where: { id: deviceId } });
    expect(current).toMatchObject({ status: 'ACTIVE', circuitStatus: 'CLOSED', wechatAccountId: input.wechatAccountId });
  });

  it('holds an idle signed claim and picks up a scheduled message and an expired lease exactly once', async () => {
    const created = await request(app.getHttpServer()).post('/v1/admin/wechat-bot/devices')
      .set(adminAuth()).send({ name: 'Agent 长轮询验收' }).expect(201);
    deviceId = created.body.device.id;
    devices.push(deviceId);
    deviceToken = created.body.token;
    const path = '/v1/wechat-bot/bridge/outbox/claim';
    await bridgePost('/v1/wechat-bot/bridge/agent-wechat/heartbeat', {
      wechatAccountId: `waiting-${runId}`, wechatVersion: 'agent-wechat/4.15.0', loginStatus: 'LOGGED_IN',
      screenLocked: false, outboundQueueDepth: 0, observedGroups: []
    }).expect(200);
    const wait = () => bridgePost(path, { limit: 1 }).set('Prefer', 'wait=10').expect(200);
    const start = Date.now();
    expect((await wait()).body.messages).toEqual([]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(9_900);
    expect(await prisma.wechatBridgeRequestReceipt.count({ where: { deviceId } })).toBe(2);

    const scheduledAt = new Date(Date.now() + 600);
    const row = await prisma.wechatOutboxMessage.create({ data: {
      deviceId, businessKey: `scheduled-${runId}`, targetType: 'GROUP',
      targetId: groupWechatIds.auction, text: '拍卖通知', scheduledAt
    } });
    const first = await wait();
    expect(Date.now()).toBeGreaterThanOrEqual(scheduledAt.getTime());
    expect(first.body.messages.map((item: { id: string }) => item.id)).toEqual([row.id]);
    expect((await bridgePost(path, { limit: 1 }).expect(200)).body.messages).toEqual([]);
    await prisma.wechatOutboxMessage.update({
      where: { id: row.id }, data: { leaseExpiresAt: new Date(Date.now() - 1) }
    });
    expect((await wait()).body.messages[0].id).toBe(row.id);
    expect((await bridgePost(path, { limit: 1 }).expect(200)).body.messages).toEqual([]);
  });

  it('waits for a scheduled notification on the deployed Windows client only in trial', async () => {
    const created = await request(app.getHttpServer()).post('/v1/admin/wechat-bot/devices')
      .set(adminAuth()).send({ name: 'Windows 长轮询验收' }).expect(201);
    deviceId = created.body.device.id;
    devices.push(deviceId);
    deviceToken = created.body.token;
    await bridgePost('/v1/wechat-bot/bridge/heartbeat', {
      wechatAccountId: `windows-${runId}`, wechatVersion: '4.1.15.56', loginStatus: 'LOGGED_IN',
      screenLocked: false, outboundQueueDepth: 0, observedGroups: []
    }).expect(200);
    const settings = app.get(ConfigService);
    const original = settings.get('WECHAT_MINIPROGRAM_ENV_VERSION');
    const claim = () => bridgePost('/v1/wechat-bot/bridge/outbox/claim', { limit: 20 }).timeout(3000).expect(200);
    try {
      settings.set('WECHAT_MINIPROGRAM_ENV_VERSION', 'release');
      expect((await claim()).body.messages).toEqual([]);
      settings.set('WECHAT_MINIPROGRAM_ENV_VERSION', 'trial');
      const scheduledAt = new Date(Date.now() + 650);
      const row = await prisma.wechatOutboxMessage.create({ data: {
        deviceId, businessKey: `windows-${runId}`, targetType: 'GROUP',
        targetId: groupWechatIds.auction, text: '比赛通知', scheduledAt
      } });
      const response = await claim();
      expect(Date.now()).toBeGreaterThanOrEqual(scheduledAt.getTime());
      expect(response.body.messages).toMatchObject([{ id: row.id }]);
    } finally {
      settings.set('WECHAT_MINIPROGRAM_ENV_VERSION', original);
    }
  });

  it('isolates query-only, auction-only, and combined groups while deduplicating inbound batches', async () => {
    const createdDevice = await request(app.getHttpServer())
      .post('/v1/admin/wechat-bot/devices')
      .set(adminAuth())
      .send({ name: 'Windows 验收机器人' })
      .expect(201);
    deviceId = createdDevice.body.device.id as string;
    devices.push(deviceId);
    deviceToken = createdDevice.body.token as string;

    await bridgePost('/v1/wechat-bot/bridge/heartbeat', {
      wechatAccountId: `bot-${runId}`,
      wechatVersion: '4.1.15.50',
      loginStatus: 'LOGGED_IN',
      listenerWatermark: 'acceptance-1',
      receiverHealth: { status: 'HEALTHY', errorCode: null, lastSuccessAt: new Date().toISOString() },
      screenLocked: false,
      outboundQueueDepth: 0,
      observedGroups: [
        { wechatGroupId: groupWechatIds.query, displayName: 'CELL 赛程群' },
        { wechatGroupId: groupWechatIds.auction, displayName: 'CELL 拍卖群' },
        { wechatGroupId: groupWechatIds.combined, displayName: 'CELL 综合群' },
      ],
    }).expect(200);

    const deviceList = await request(app.getHttpServer()).get('/v1/admin/wechat-bot/devices').set(adminAuth()).expect(200);
    expect(deviceList.body.items.find((item: { id: string }) => item.id === deviceId)).toMatchObject({
      receiverHealth: { status: 'HEALTHY', errorCode: null }, screenLocked: false
    });

    for (const [role, wechatGroupId] of Object.entries(groupWechatIds)) {
      const group = await prisma.wechatObservedGroup.findUniqueOrThrow({
        where: { deviceId_wechatGroupId: { deviceId, wechatGroupId } },
      });
      await request(app.getHttpServer())
        .put(`/v1/admin/leagues/${leagueId}/wechat-bot/group`)
        .set(adminAuth())
        .send({
          deviceId,
          observedGroupId: group.id,
          enabled: true,
          capabilities: role === 'query'
            ? ['SCHEDULE_QUERY']
            : role === 'auction'
              ? ['PLAYER_AUCTION']
              : ['SCHEDULE_QUERY', 'PLAYER_AUCTION'],
          scheduleSourceIds: role === 'auction' ? [] : [competitionId],
        })
        .expect(200);
    }

    await request(app.getHttpServer()).post('/v1/me/wechat-bot/binding-code')
      .set({ Authorization: `Bearer ${userToken}` }).expect(409);
    await bridgePost('/v1/wechat-bot/bridge/observed-members', { items: [{
      wechatGroupId: groupWechatIds.query, wechatContactId: contactWechatId,
      displayName: '群成员', observedAt: new Date().toISOString()
    }] }).expect(200);
    const members = await request(app.getHttpServer()).get(`/v1/admin/wechat-bot/devices/${deviceId}/members`).set(adminAuth()).expect(200);
    const mutation = { observedMemberId: members.body.items[0].id, userId, expectedBindingId: null,
      expectedVersion: null, reason: '管理员已核实身份', idempotencyKey: randomUUID() };
    await request(app.getHttpServer()).put(`/v1/admin/wechat-bot/devices/${deviceId}/identity-bindings`)
      .set({ Authorization: `Bearer ${userToken}` }).send(mutation).expect(401);
    await request(app.getHttpServer()).put(`/v1/admin/wechat-bot/devices/${deviceId}/identity-bindings`)
      .set(adminAuth()).send(mutation).expect(200);

    const sentAt = new Date().toISOString();
    const messages = [
        {
          messageId: `private-bind-${runId}`,
          conversationType: 'PRIVATE',
          conversationId: contactWechatId,
          senderId: contactWechatId,
          sentAt,
          messageType: 'TEXT',
          text: '绑定 123456',
        },
        {
          messageId: `query-schedule-${runId}`,
          conversationType: 'GROUP',
          conversationId: groupWechatIds.query,
          senderId: contactWechatId,
          sentAt,
          messageType: 'TEXT',
          text: '查询赛程',
        },
        {
          messageId: `query-my-schedule-${runId}`,
          conversationType: 'GROUP',
          conversationId: groupWechatIds.query,
          senderId: contactWechatId,
          sentAt,
          messageType: 'TEXT',
          text: '我的赛程',
        },
        ...[
          [`query-number-${runId}`, groupWechatIds.query, '120'],
          [`query-help-${runId}`, groupWechatIds.query, '帮助'],
          [`auction-schedule-${runId}`, groupWechatIds.auction, '查询赛程'],
          [`auction-number-${runId}`, groupWechatIds.auction, '120'],
          [`auction-help-${runId}`, groupWechatIds.auction, '帮助'],
          [`combined-schedule-${runId}`, groupWechatIds.combined, '查询赛程'],
          [`combined-help-${runId}`, groupWechatIds.combined, '帮助'],
        ].map(([messageId, conversationId, text]) => ({
          messageId, conversationType: 'GROUP' as const, conversationId, senderId: contactWechatId,
          sentAt, messageType: 'TEXT' as const, text,
        })),
      ] as const;
    const batch = { messages };

    await bridgePost('/v1/wechat-bot/bridge/messages', batch)
      .expect(200)
      .expect(({ body }) => expect(body.results.map((item: { status: string }) => item.status))
        .toEqual(messages.map(() => 'ACCEPTED')));

    await bridgePost('/v1/wechat-bot/bridge/messages', batch)
      .expect(200)
      .expect(({ body }) => expect(body.results.map((item: { status: string }) => item.status))
        .toEqual(messages.map(() => 'DUPLICATE')));

    expect(await prisma.wechatInboundMessage.count({ where: { deviceId } })).toBe(messages.length);
    const inbound = await prisma.wechatInboundMessage.findMany({ where: { deviceId } });
    expect(inbound.find((item) => item.messageId === `query-number-${runId}`)).toMatchObject({
      processingStatus: 'IGNORED', resultCode: 'AUCTION_CAPABILITY_DISABLED'
    });
    expect(inbound.find((item) => item.messageId === `auction-schedule-${runId}`)).toMatchObject({
      processingStatus: 'IGNORED', resultCode: 'SCHEDULE_CAPABILITY_DISABLED'
    });
    const persistedReplies = await prisma.wechatOutboxMessage.findMany({
      where: { deviceId },
      orderBy: { createdAt: 'asc' },
    });
    expect(persistedReplies).toHaveLength(9);
    expect(new Set(persistedReplies.map((message) => message.businessKey)).size).toBe(9);
    expect(persistedReplies.some((message) => message.businessKey.startsWith(`inbound:${inbound.find((item) => item.messageId === `query-number-${runId}`)?.id}:`))).toBe(false);
    expect(persistedReplies.some((message) => message.businessKey.startsWith(`inbound:${inbound.find((item) => item.messageId === `auction-schedule-${runId}`)?.id}:`))).toBe(true);
    expect(persistedReplies.map((message) => message.text).join('\n')).toContain('请联系管理员在后台关联账号');
    expect(persistedReplies.map((message) => message.text).join('\n')).toContain('赛程（1场）');
    expect(persistedReplies.map((message) => message.text).join('\n')).toContain('我的赛程（1场）');
    expect(persistedReplies.map((message) => message.text).join('\n')).toContain('上海申花 vs 成都蓉城');
    const repliesFor = (targetId: string) => persistedReplies.filter((message) => message.targetId === targetId).map((message) => message.text).join('\n');
    expect(repliesFor(groupWechatIds.query)).toContain('查询赛程：');
    expect(repliesFor(groupWechatIds.query)).not.toContain('拍卖管理：管理员请私聊机器人');
    expect(repliesFor(groupWechatIds.auction)).toContain('拍卖管理：管理员请私聊机器人');
    expect(repliesFor(groupWechatIds.auction)).not.toContain('查询赛程：');
    expect(repliesFor(groupWechatIds.combined)).toContain('查询赛程：');
    expect(repliesFor(groupWechatIds.combined)).toContain('拍卖管理：管理员请私聊机器人');
    expect(repliesFor(groupWechatIds.auction)).toContain('当前没有进行中的拍卖');

    const claim = await bridgePost('/v1/wechat-bot/bridge/outbox/claim', { limit: 20 }).expect(200);
    expect(claim.body.messages).toHaveLength(9);
    for (const [index, message] of (claim.body.messages as Array<{ id: string }>).entries()) {
      await bridgePost(`/v1/wechat-bot/bridge/outbox/${message.id}/ack`, {
        status: 'SENT',
        readbackMessageId: `wechat-readback-${runId}-${index + 1}`,
      }).expect(200);
    }
    expect(await prisma.wechatOutboxMessage.count({ where: { deviceId, status: 'SENT' } })).toBe(9);

    await request(app.getHttpServer())
      .get('/v1/me/wechat-bot/binding')
      .set({ Authorization: `Bearer ${userToken}` })
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'BOUND', deviceName: 'Windows 验收机器人' }));
  });
});
