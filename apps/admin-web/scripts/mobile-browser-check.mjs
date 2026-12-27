/** Browser-only fixtures: every /v1 request is intercepted; no database writes. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(process.env.EFM_PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.EFM_MOBILE_BASE_URL || 'http://127.0.0.1:4187';
const output = process.env.EFM_MOBILE_OUTPUT || '/tmp/efm-mobile-verification';
await mkdir(output, { recursive: true });
const id = (n) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const leagueId = id(1), seasonId = id(2), competitionId = id(3), matchId = id(4);
const timestamp = '2026-10-27T12:00:00.000Z';
const admin = { id: id(9), username: 'mobile-admin', displayName: '联赛管理员', status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, lastLoginAt: null, version: 1, createdAt: timestamp, updatedAt: timestamp };
const season = { id: seasonId, leagueId, seasonNumber: 1, displayName: 'S1 · 秋季联赛', previousSeasonId: null, isFirstSeason: true, registrationOpensAt: timestamp, registrationClosesAt: timestamp, startsAt: timestamp, endsAt: timestamp, superCapacity: 23, championCapacity: 18, promotionCount: 4, status: 'IN_PROGRESS', entryCount: 2, approvedEntryCount: 2, version: 1, createdAt: timestamp, updatedAt: timestamp };
const competition = { id: competitionId, seasonId, competitionType: 'KNOCKOUT_CUP', name: '秋季联赛', description: '', platform: 'MOBILE', serverRegion: 'CN', participantType: 'TEAM', format: 'SINGLE_ELIMINATION', status: 'IN_PROGRESS', registrationOpensAt: timestamp, registrationClosesAt: timestamp, startsAt: timestamp, endsAt: timestamp, participantLimit: 24, participantCount: 2, version: 1, activeRuleVersion: 1, createdAt: timestamp, updatedAt: timestamp };
const participant = (n, name) => ({ id: id(n), displayName: name, participantType: 'TEAM', teamLifecycleStatus: 'ACTIVE', teamNumber: n, teamName: name, teamLogoUrl: null, ownerDisplayName: null });
const initialMatch = { id: matchId, competitionId, stageId: id(5), stageCode: 'SEMI_FINAL', stageDisplayName: '半决赛', roundNumber: 3, matchNumber: 1, homeParticipant: participant(7, '上海海港超级足球俱乐部'), awayParticipant: participant(8, '皇家马德里竞技联合队'), plannedAt: timestamp, status: 'SCHEDULED', version: 3, officialResult: null, resultVersions: [], createdAt: timestamp, updatedAt: timestamp };
const initialProposal = { id: id(10), leagueId, seasonId, ownershipId: id(11), playerName: '瓦拉内', sourceTeamId: id(7), sourceTeamName: '上海海港超级足球俱乐部', sourceTeamNumber: 7, targetTeamId: id(8), targetTeamName: '皇家马德里竞技联合队', targetTeamNumber: 8, initiatorTeamId: id(7), amountMinor: 15000, status: 'PENDING_ADMIN', reason: '双方已核对球员和价格', reviewReason: null, version: 2, createdAt: timestamp, reviewedAt: null, counterpartyConfirmed: true, events: [] };
const teams = [7, 8].map((n) => ({ id: id(n + 20), leagueId, ownerUserId: id(n + 30), ownerPublicUserNo: '000123', ownerAlias: '测试老板', catalogTeamId: id(n + 40), teamNumber: n, name: n === 7 ? '上海海港超级足球俱乐部' : '皇家马德里竞技联合队', shortName: 'FC', logoUrl: null, status: 'ACTIVE', rosterStatus: 'COMPLIANT', activePlayerCount: 20, salaryTotalMinor: 12000, salaryCapMinor: 20000, shellValueMinor: 8000, version: 1, createdAt: timestamp, updatedAt: timestamp }));
const entry = { id: id(50), leagueId, leagueTeamId: teams[0].id, playerId: id(51), playerName: '克里斯蒂亚诺·罗纳尔多', currentPlayerCardId: id(52), cardName: '传奇高光特别版本', maxOverall: 99, salaryRuleVersionId: id(53), salaryMinor: 500, acquiredAt: timestamp, status: 'ACTIVE', version: 4 };
const summary = { rosterCount: 20, salaryMinor: 12000, salaryCapMinor: 20000 };
const browser = await chromium.launch({ headless: true });
const errors = [];
try {
  for (const width of [320, 375, 390, 768]) {
    const context = await browser.newContext({ viewport: { width, height: width === 320 ? 568 : 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    page.on('pageerror', (error) => { errors.push(error.message); console.error(error.message); });
    let match = structuredClone(initialMatch), proposal = structuredClone(initialProposal);
    const writes = [];
    let auction = { id: id(61), leagueId, groupBindingId: id(62), bidChannel: 'WECHAT_GROUP', groupDisplayName: '俱乐部群',
      name: '秋季特别拍卖', status: 'RECOVERY_REQUIRED', lotCount: 2, currentLotId: id(63), version: 8, startedAt: timestamp,
      completedAt: null, cancelledAt: null, createdAt: timestamp, updatedAt: timestamp };
    const lot = { id: id(63), displayOrder: 2, playerId: id(64), playerCardId: null, playerName: '马拉多纳', playerSnapshot: {},
      startingPrice: 20, minimumIncrement: 5, status: 'PAUSED', currentPrice: null, currentHighestBidId: null, deadlineAt: null,
      deadlineEpoch: 1, pausedRemainingMs: 1000, version: 3, bids: [], review: null, startedAt: timestamp, closedAt: null, reviewedAt: null };
    const lots = [{ ...lot, id: id(65), displayOrder: 1, playerId: id(66), playerName: '齐达内', status: 'NO_BID' }, lot];
    await page.route('**/v1/**', async (route) => {
      const request = route.request(); const url = new URL(request.url()); const path = url.pathname;
      let data;
      if (path.endsWith('/auth/login') || path.endsWith('/auth/refresh')) data = { accessToken: 'mock-only', refreshToken: 'mock-only-token-'.repeat(3), expiresInSeconds: 3600, refreshExpiresInSeconds: 7200, admin };
      else if (path.endsWith('/auth/me')) data = { admin, platformAdmin: false, leagueGrants: [{ leagueId, leagueName: '非概念实况联赛', role: 'LEAGUE_MANAGER' }] };
      else if (path.endsWith('/mobile/overview')) data = {
        seasonId, asOf: '2026-10-27T13:00:00.000Z', disputes: [],
        window: { name: '补充窗口', startsAt: timestamp, endsAt: '2026-10-27T16:00:00.000Z' },
        auctions: [{ id: auction.id, name: auction.name, recovery: true, pending: [{ id: lots[0].id, name: lots[0].playerName, order: 1 }] }]
      };
      else if (path.endsWith('/mobile/activity')) data = { items: [{ id: id(88), at: timestamp, actor: admin.displayName,
        title: '批准转会', subject: proposal.playerName, change: proposal.sourceTeamName + ' → ' + proposal.targetTeamName, reason: '双方确认' }] };
      else if (path.endsWith('/mobile/players')) data = { items: [{ ownershipId: entry.id, teamId: entry.leagueTeamId, teamNumber: 7,
        teamName: teams[0].name, playerName: entry.playerName, cardName: entry.cardName, cardId: entry.currentPlayerCardId,
        externalId: 'TEST-' + entry.currentPlayerCardId, overall: entry.maxOverall, salaryMinor: entry.salaryMinor, version: entry.version }], nextCursor: null };
      else if (path.endsWith('/seasons')) data = { items: [season], nextCursor: null };
      else if (path === '/v1/competitions') data = { items: [competition], nextCursor: null };
      else if (path.endsWith('/matches')) data = [match];
      else if (path.endsWith('/teams')) data = { items: teams, nextCursor: null };
      else if (path.endsWith('/roster')) data = { teamId: teams[0].id, teamName: teams[0].name, seasonId, entries: [entry], summary, operations: { BUY: true, SELL: true, TRANSFER: true, CARD_UPGRADE: true }, activeWindowName: '转会期' };
      else if (path.endsWith('/player-auctions')) data = { items: [auction] };
      else if (path.endsWith('/player-auctions/' + auction.id)) data = { ...auction, lots };
      else if (path.endsWith('/pause')) {
        writes.push({ path, body: request.postDataJSON(), key: request.headers()['idempotency-key'] });
        auction = { ...auction, version: 10, status: 'PAUSED' };
        data = { ...auction, lots };
      }
      else if (path.endsWith('/recover')) {
        writes.push({ path, body: request.postDataJSON(), key: request.headers()['idempotency-key'] });
        auction = { ...auction, version: 9, status: 'ACTIVE' };
        data = { ...auction, lots };
      }
      else if (path.endsWith('/advancement')) {
        const body = request.postDataJSON(); writes.push({ path, body, key: request.headers()['idempotency-key'] });
        match = { ...match, version: match.version + 1, officialResult: null, advancement: { winnerParticipantId: body.winnerParticipantId, reason: body.reason } };
        data = { winnerParticipantId: body.winnerParticipantId, winnerName: initialMatch.homeParticipant.displayName };
      } else if (path.endsWith('/transfers/preview')) {
        data = { transactionFeeMinor: 12, newSalaryMinor: 500, projectedSalaryMinor: 12500, salaryCapMinor: 20000 };
      } else if (path === '/v1/admin/roster/transfers') {
        const body = request.postDataJSON(); writes.push({ path, body });
        data = { ownership: { ...entry, leagueTeamId: teams[1].id, version: 5 }, summary, sourceSummary: summary, transaction: { id: id(54), leagueId, seasonId, type: 'TRANSFER', playerId: entry.playerId, sourceLeagueTeamId: teams[0].id, targetLeagueTeamId: teams[1].id, oldPlayerCardId: entry.currentPlayerCardId, newPlayerCardId: entry.currentPlayerCardId, oldSalaryMinor: 500, newSalaryMinor: 500, amountMinor: body.amountMinor, reason: body.reason, createdByAdminId: admin.id, createdAt: timestamp } };
      }
      else if (path.endsWith('/results')) {
        const body = request.postDataJSON(); writes.push({ path, body, key: request.headers()['idempotency-key'] });
        data = { id: id(12), matchId, version: 1, homeScore: body.homeScore, awayScore: body.awayScore, status: 'OFFICIAL', submissionSide: 'MANAGER', submittedByMe: true, reason: body.reason, createdAt: timestamp };
        match = { ...match, version: 4, status: 'ADMIN_DECIDED', officialResult: { resultVersionId: data.id, version: 1, homeScore: body.homeScore, awayScore: body.awayScore, status: 'OFFICIAL' } };
      } else if (path.endsWith('/review')) {
        const body = request.postDataJSON(); writes.push({ path, body, key: request.headers()['idempotency-key'] });
        proposal = { ...proposal, status: body.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', reviewReason: body.reason, version: 3 }; data = proposal;
      } else if (path.endsWith('/transfer-proposals')) data = { items: [proposal] };
      else { errors.push(`Unexpected API route: ${path}`); await route.fulfill({ status: 500, json: {} }); return; }
      await route.fulfill({ json: data });
    });
    // Exercise unauthenticated deep link and return after login.
    await page.goto(`${base}/mobile/${leagueId}/matches`);
    await page.getByLabel('管理员账号').fill('mobile-admin');
    await page.getByLabel('密码', { exact: true }).fill('mock-password');
    await page.getByRole('button', { name: '登录后台' }).click();
    await page.getByRole('button', { name: '录入比分', exact: true }).waitFor({ timeout: 10000 }).catch(async (error) => { console.error(await page.locator('body').innerText()); throw error; });
    async function checkBounds(label) {
      const faults = await page.evaluate(() => {
        const bad = [];
        if (document.documentElement.scrollWidth > innerWidth + 1) bad.push('page overflow');
        for (const element of document.querySelectorAll('.mw-home a, .mobile-workbench button, .mobile-workbench input, .mobile-workbench select, .mobile-bottom-nav a, .mobile-modal input, .mobile-modal select, .mobile-modal textarea, .mobile-modal .ant-btn')) {
          const r = element.getBoundingClientRect(); if (!r.width) continue;
          if (r.left < -1 || r.right > innerWidth + 1) bad.push(`viewport: ${element.textContent || element.getAttribute('aria-label')}`);
          const parent = element.closest('.mobile-match-card, .mobile-transfer-card, .mobile-segments, .mobile-bottom-nav, .mobile-direct-transfer, .mobile-editor, .mw-panel, .mw-lookup, .mw-player, .mw-issues, .mw-home-shortcuts');
          if (parent) { const p = parent.getBoundingClientRect(); const style = getComputedStyle(parent); if (r.left < p.left + parseFloat(style.paddingLeft) - 1 || r.right > p.right - parseFloat(style.paddingRight) + 1) bad.push(`container: ${element.textContent}`); }
        }
        for (const group of document.querySelectorAll('.mobile-segments, .mobile-bottom-nav, .mw-actions, .mobile-match-actions, .mw-counters, .mw-home-shortcuts')) {
          for (const item of group.children) {
            if (item.scrollWidth > item.clientWidth + 1 || item.scrollHeight > item.clientHeight + 1) bad.push('clipped: ' + item.textContent);
          }
          const children = [...group.children].map((e) => e.getBoundingClientRect());
          if (Math.max(...children.map((r) => r.width)) - Math.min(...children.map((r) => r.width)) > 1) bad.push('unequal segment widths');
          children.slice(1).forEach((r, i) => { if (r.left < children[i].right) bad.push('overlapping segments'); });
        }
        return bad;
      });
      assert.deepEqual(faults, [], `${width}px ${label}: ${faults.join(', ')}`);
    }
    await checkBounds('matches');
    await page.locator('.mw-fast').click();
    await page.getByLabel('批量粘贴比分').fill('21:30 小明：皇家马德里竞技联合队 1:3 上海海港超级足球俱乐部\n7号 3比1 8号\n7号 4:3 8号\n未识别消息');
    await page.getByRole('button', { name: '匹配比分' }).click();
    await page.getByText(/重复 1 条 · 待核对 2 条/).waitFor();
    await checkBounds('batch conflict');
    await page.getByLabel('第2条选择场次和比分').selectOption('0');
    assert.equal(await page.getByLabel(teams[0].name + '进球数').inputValue(), '3');
    await page.getByRole('dialog').evaluate(async element => { await Promise.all(element.getAnimations({ subtree: true }).map(a => a.finished.catch(() => {}))); });
    await checkBounds('quick scores');
    await page.screenshot({ path: output + '/quick-' + width + '.png', animations: 'disabled' });
    await page.getByRole('button', { name: /核对比分.*1/ }).click();
    await page.getByRole('button', { name: /确认提交.*1/ }).waitFor();
    assert.ok(await page.getByText('未处理的 1 条消息不会提交。').isVisible());
    await checkBounds('quick preview');
    await page.locator('.ant-modal-close').click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal(writes.length, 0);
    assert.ok(await page.getByLabel('轮次', { exact: true }).evaluate((element) => { const style = getComputedStyle(element); const canvas = document.createElement('canvas'); const ctx = canvas.getContext('2d'); ctx.font = style.font; return ctx.measureText(element.selectedOptions[0].text).width <= element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight); }), 'selected round label must fit');
    await page.screenshot({ path: `${output}/matches-${width}.png`, fullPage: true, animations: 'disabled' });
    await page.getByRole('button', { name: '录入比分', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: '核对比分' }).isDisabled(), true);
    await checkBounds('disabled score editor');
    await page.getByLabel('主队比分').fill('3'); await page.getByLabel('客队比分').fill('1'); await page.getByLabel('录入或修正原因').fill('双方已确认');
    await page.getByRole('button', { name: '核对比分' }).click();
    await checkBounds('score confirmation');
    await page.screenshot({ path: `${output}/score-${width}.png`, fullPage: true, animations: 'disabled' });
    assert.equal(writes.length, 0);
    await page.getByRole('button', { name: '确认提交比分' }).click();
    await page.getByRole('button', { name: '修正比分' }).waitFor();
    assert.equal(writes.length, 1); assert.equal(writes[0].body.expectedVersion, 3); assert.ok(writes[0].key);
    await page.getByRole('button', { name: '裁定晋级', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: '核对晋级' }).isDisabled(), true);
    await checkBounds('disabled advancement');
    await page.getByRole('radio').first().check();
    await page.getByLabel('裁定原因').fill('客队已确认弃权');
    await page.getByRole('button', { name: '核对晋级' }).click();
    await checkBounds('advancement confirmation');
    await page.screenshot({ path: `${output}/advancement-${width}.png`, fullPage: true, animations: 'disabled' });
    await page.getByRole('button', { name: '确认裁定晋级' }).click();
    await page.getByRole('button', { name: '更正晋级' }).waitFor();
    assert.equal(writes.length, 2); assert.equal(writes[1].body.expectedVersion, 4);
    await page.getByRole('button', { name: '已有赛果' }).click();
    await page.getByText('已裁定晋级', { exact: true }).waitFor();
    await page.getByRole('link', { name: '转会管理', exact: true }).click();
    await page.getByRole('button', { name: '办理转会', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: '核对转会' }).isDisabled(), true);
    await checkBounds('disabled direct transfer');
    await page.getByLabel('转出球队', { exact: true }).selectOption(teams[0].id);
    await page.getByLabel('转会球员', { exact: true }).selectOption(entry.id);
    await page.getByLabel('转入球队', { exact: true }).selectOption(teams[1].id);
    await page.getByLabel('转会金额（资金）', { exact: true }).fill('1200');
    await page.getByLabel('转会原因', { exact: true }).fill('双方协商一致');
    await checkBounds('direct transfer form');
    await page.screenshot({ path: `${output}/direct-transfer-form-${width}.png`, fullPage: true, animations: 'disabled' });
    // A shortened visual viewport exercises scrolling with the on-screen keyboard area occupied.
    await page.setViewportSize({ width, height: 420 });
    const confirmTransfer = page.getByRole('button', { name: '核对转会' });
    await confirmTransfer.scrollIntoViewIfNeeded();
    await checkBounds('short viewport direct transfer');
    assert.ok(await confirmTransfer.evaluate((element) => {
      const r = element.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return r.top >= 0 && r.bottom <= innerHeight && (hit === element || element.contains(hit));
    }), 'confirmation must be reachable and not covered');
    await confirmTransfer.click();
    await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
    await page.getByText(/手续费 12 · 转入队合计支出/).waitFor();
    await checkBounds('direct transfer confirmation');
    await page.screenshot({ path: `${output}/direct-transfer-${width}.png`, fullPage: true, animations: 'disabled' });
    await page.getByRole('button', { name: '确认办理转会' }).click();
    await page.getByText('转会已办理，列表正在刷新。').waitFor();
    assert.equal(writes.length, 3); assert.equal(writes[2].body.expectedVersion, 4); assert.ok(writes[2].body.idempotencyKey);

    await page.getByRole('button', { name: '查看并审核' }).waitFor();
    await checkBounds('transfers');
    await page.getByRole('button', { name: '查看并审核' }).click();
    assert.equal(await page.getByRole('button', { name: '确认批准转会' }).isDisabled(), true);
    await page.getByLabel('审核理由').fill('双方已确认，符合联赛规则');
    await page.getByRole('dialog').evaluate(async (element) => { await Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {}))); });
    await checkBounds('transfer approval');
    await page.screenshot({ path: `${output}/transfer-${width}.png`, fullPage: true, animations: 'disabled' });
    await page.getByRole('button', { name: '确认批准转会' }).click();
    await page.getByText('当前没有符合条件的转会申请。').waitFor();
    assert.equal(writes.length, 4); assert.equal(writes[3].body.expectedVersion, 2);
    await page.getByRole('link', { name: '工作台', exact: true }).click();
    await page.getByRole('button', { name: /待录比分/ }).click();
    await page.getByText('当前没有到期待录的比赛。').waitFor();
    await page.locator('.mw-history').getByText('批准转会').waitFor();
    await page.getByText(/转会开放中/).waitFor();
    await page.getByRole('button', { name: /拍卖审核/ }).click();
    await page.locator('.mw-tasks .mw-row').waitFor();
    await checkBounds('home');
    await page.screenshot({ path: `${output}/home-${width}.png`, fullPage: true, animations: 'disabled' });
    await page.locator('.mw-tasks .mw-row').click();
    await page.getByRole('button', { name: '审核流拍' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '待审核 1' }).getAttribute('aria-pressed'), 'true');
    await page.getByRole('link', { name: '工作台', exact: true }).click();
    await page.getByRole('link', { name: '快捷转会' }).click();
    await page.getByLabel('全联赛球员搜索').fill('罗纳尔多');
    await page.locator('.mw-player button').waitFor();
    await checkBounds('player search');
    await page.screenshot({ path: output + '/lookup-' + width + '.png', fullPage: true, animations: 'disabled' });
    await page.locator('.mw-player button').click();
    await page.waitForFunction((expected) => document.querySelector('select[aria-label="转会球员"]')?.value === expected, entry.id);
    await page.locator('.ant-modal-close').click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal(writes.length, 4);
    await page.getByRole('link', { name: '快捷查询' }).click();
    await page.locator('.mw-row').first().click();
    await page.getByText(entry.currentPlayerCardId, { exact: false }).waitFor();
    await checkBounds('team roster');
    await page.getByRole('link', { name: /办理转会/ }).click();
    await page.getByLabel('转会球员', { exact: true }).locator('option').last().waitFor({ state: 'attached' });
    await page.waitForFunction((expected) => document.querySelector('select[aria-label="转会球员"]')?.value === expected, entry.id);
    await page.locator('.ant-modal-close').click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByRole('link', { name: '拍卖管理' }).click();
    await page.locator('.mw-row').first().click();
    await page.getByRole('button', { name: '审核流拍' }).waitFor();
    await checkBounds('auction');
    await page.screenshot({ path: output + '/auction-' + width + '.png', fullPage: true, animations: 'disabled' });
    await page.getByRole('button', { name: '恢复拍卖' }).click();
    assert.ok(await page.getByRole('button', { name: '确认恢复拍卖' }).isDisabled());
    await page.getByLabel('操作原因').fill('已核对出价');
    await checkBounds('recovery confirmation');
    await page.getByRole('button', { name: '确认恢复拍卖' }).click();
    await page.getByRole('button', { name: '暂停拍卖' }).waitFor();
    assert.equal(writes.length, 5); assert.ok(writes[4].key);
    assert.deepEqual(writes[4].body, { reason: '已核对出价', expectedVersion: 8 });
    await page.getByRole('button', { name: '暂停拍卖' }).click();
    await page.getByRole('button', { name: '继续拍卖' }).waitFor();
    assert.equal(writes.length, 6); assert.ok(writes[5].key); assert.equal(writes[5].body.expectedVersion, 9);
    await context.close();
    console.log(`${width}px: login, quick scores, score, advancement, direct transfer, review, roster, auction, refresh and bounds passed`);
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
