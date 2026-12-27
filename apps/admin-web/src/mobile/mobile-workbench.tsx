import { Alert, Button } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useLocation } from 'react-router-dom';
import { z } from 'zod';
import { AdminTransferProposalListSchema, LeagueListResponseSchema, LeagueSeasonSummarySchema, type CompetitionMatchResponse } from '@efm/contracts';
import { useAdminSession } from '../auth/admin-session';
import { adminApi, type AdminApi } from '../lib/api';
import { collectCursorPages } from '../lib/cursor-pages';
import { formatDateTime } from '../lib/date-time';
import { canDecideAdvancement, filterFixtures, loadFixtures, teamName, type Fixture } from './mobile-data';
import { ScoreEditor, TransferEditor, transferStatus, type Proposal } from './mobile-editors';
import './mobile.css';
import { useResource } from './mobile-resource';
import { AdvancementEditor } from './mobile-advancement';
import { DirectTransfer } from './mobile-transfer';

import { QuickScores } from './quick-scores';
import { MobileDirectory } from './mobile-directory';
import { MobileAuctions } from './mobile-auctions';

const tabs = [
  ['home','工作台','工作台','M3 10 12 3l9 7v11h-6v-7H9v7H3Z'],
  ['matches','录分','赛程 / 比分','M5 5h14v16H5z M9 3h6v4H9z M9 12h6 M9 16h4'],
  ['transfers','转会','转会管理','M3 8h17l-4-4 M21 16H4l4 4'],
  ['auctions','拍卖','拍卖管理','m11 4 3-2 8 8-3 3z M4 11l3-3 8 8-3 3z M9 10l5-5 M14 15l5-5 M3 21l6-6'],
  ['directory','查询','快捷查询','M16 9a7 7 0 1 1-14 0 7 7 0 1 1 14 0Z M14 14l7 7']
] as const;

const SeasonsSchema = z.object({ items: z.array(LeagueSeasonSummarySchema), nextCursor: z.string().nullable() });
type LeagueOption = { id: string; name: string };

export function MobileWorkbench({ api = adminApi }: { api?: AdminApi }) {
  const session = useAdminSession();
  const { leagueId, tab = 'home' } = useParams();
  const navigate = useNavigate();
  const [revision, setRevision] = useState(0);
  const identity = session.identity;
  const loadLeagues = useCallback(async (): Promise<LeagueOption[]> => {
    if (!identity?.platformAdmin) return (identity?.leagueGrants ?? []).map((grant) => ({ id: grant.leagueId, name: grant.leagueName }));
    return collectCursorPages((cursor) => api.request(`/v1/admin/platform/leagues${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { schema: LeagueListResponseSchema }));
  }, [api, identity]);
  const leagues = useResource(loadLeagues, revision);
  const validTab = tabs.some(([value]) => tab === value) ? tab : 'home';
  const [help, setHelp] = useState(false);
  const selected = leagues.data?.find((league) => league.id === leagueId);
  const storageKey = `efm.mobile.league.${identity?.admin.id}`;
  useEffect(() => {
    if (selected) { try { localStorage.setItem(storageKey, selected.id); } catch { /* Storage is optional. */ } }
  }, [selected, storageKey]);
  if (!leagueId && leagues.data?.length) {
    let remembered: string | null = null;
    try { remembered = localStorage.getItem(storageKey); } catch { /* Storage is optional. */ }
    return <Navigate replace to={`/mobile/${leagues.data.find((item) => item.id === remembered)?.id ?? leagues.data[0]!.id}/home`} />;
  }
  return <main className="mobile-workbench">
    <header className="mobile-header"><div><span className="mobile-eyebrow">非概念实况 · {identity?.admin.displayName || identity?.admin.username || '管理员'}</span><h1>手机工作台</h1></div><Button onClick={() => setHelp(!help)} aria-expanded={help}>{help ? '收起' : '使用帮助'}</Button></header>
    {help && <section className="mw-info mobile-match-card"><strong>管理员操作指南</strong>
      <span>录分 · 连续填写或粘贴一场比分，核对后提交。更正赛果或裁定晋级需说明原因。</span>
      <span>转会 · 选球队和球员，核对金额与归属。审核申请时留意所属赛季。</span>
      <span>拍卖 · 选择批次控制进度或审核成交。微信群开拍、继续和恢复需要机器人在线。</span>
      <span>查询 · 按队名或编号找阵容，切换赛事查积分。管理员权限随登录账号生效。</span></section>}
    <div className="mobile-league-picker"><label htmlFor="mobile-league">管理联赛</label><select id="mobile-league" value={selected?.id ?? ''} onChange={(event) => navigate(`/mobile/${event.target.value}/${validTab}`)} disabled={!leagues.data?.length}>
      {!selected && <option value="">选择联赛</option>}{leagues.data?.map((league) => <option key={league.id} value={league.id}>{league.name}</option>)}
    </select></div>
    {leagues.failed ? <Failure text="联赛加载失败，请重试。" retry={() => setRevision((value) => value + 1)} />
      : !leagues.data ? <Loading />
      : !leagues.data.length ? <Empty text="尚未分配联赛，请联系平台管理员。" />
      : !selected ? <Alert type="error" title="你没有此联赛的管理权限" />
      : <LeagueWorkspace key={selected.id} leagueId={selected.id} tab={validTab} api={api} help={help} />}
    <footer className="mobile-account"><Link to="/">完整后台 ↗</Link><button onClick={() => void session.logout()}>退出登录</button></footer>
    {selected && <nav className="mobile-bottom-nav" aria-label="手机工作台导航">{tabs.map(([value, label, title, icon]) => <Link key={value} aria-label={title} to={`/mobile/${selected.id}/${value}`} aria-current={validTab === value ? 'page' : undefined}><svg aria-hidden="true" viewBox="0 0 24 24"><path d={icon}/></svg>{label}</Link>)}</nav>}
  </main>;
}

function Loading() { return <p className="mobile-empty" role="status">正在加载…</p>; }
function Empty({ text }: { text: string }) { return <p className="mobile-empty">{text}</p>; }
function Failure({ text, retry }: { text: string; retry(): void }) { return <div className="mobile-error"><Alert role="alert" type="error" title={text} /><Button onClick={retry}>重新加载</Button></div>; }

function LeagueWorkspace({ leagueId, tab, api, help }: { help: boolean; leagueId: string; tab: string; api: AdminApi }) {
  const { identity } = useAdminSession();
  const transfer = useLocation().state as { source?: string; ownership?: string; seasonId?: string } | null;
  const storageKey = `efm.mobile.season.${identity?.admin.id}.${leagueId}`;
  const [seasonId, setSeasonId] = useState(() => {
    try { return localStorage.getItem(storageKey) ?? ''; } catch { return ''; }
  });
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');
  useEffect(() => { setNotice(''); }, [tab]);
  const seasons = useResource(useCallback(() => collectCursorPages((cursor) => api.request(`/v1/admin/leagues/${leagueId}/seasons${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { schema: SeasonsSchema })), [api, leagueId]), revision);
  const selectedSeason = seasons.data?.find((season) => season.id === seasonId)
    ?? seasons.data?.find((season) => season.status === 'IN_PROGRESS') ?? seasons.data?.[0];
  const refresh = () => { setNotice(''); setRevision((value) => value + 1); };
  return <>
    <div className="mobile-section-heading"><h2>{tab === 'home' ? '我的待办' : tabs.find(([id]) => id === tab)?.[2]}</h2><Button onClick={refresh}>刷新</Button></div>
    {help && <section className="mw-info mobile-match-card">
      <strong>当前设置 · {identity?.admin.username}</strong><span>{identity?.platformAdmin ? '平台管理员' : '联赛管理员'} · {identity?.leagueGrants.find(g => g.leagueId === leagueId)?.leagueName}</span>
      <small>联赛 ID · {leagueId}</small>
      {selectedSeason && <><span>{selectedSeason.displayName}</span><small>赛季 ID · {selectedSeason.id}</small></>}
    </section>}
    {notice && <Alert role="status" type="success" title={notice} closable onClose={() => setNotice('')} />}
    {tab === 'auctions' ? <MobileAuctions key={revision} api={api} leagueId={leagueId} /> : <>
      {seasons.failed ? <Failure text="赛季加载失败，请重试。" retry={refresh} /> : !seasons.data ? <Loading /> : seasons.data.length ?
        <label className="mobile-season-picker">赛季<select aria-label="赛季" value={selectedSeason?.id ?? ''} onChange={(event) => { setSeasonId(event.target.value); setNotice('');
          try { localStorage.setItem(storageKey, event.target.value); } catch { /* The current selection still works. */ } }}>{seasons.data.map((season) => <option key={season.id} value={season.id}>{season.displayName}</option>)}</select></label>
        : <Empty text="此联赛暂无赛季，请在完整后台创建。" />}
      {selectedSeason && (tab === 'matches' || tab === 'home') && <MatchSection key={selectedSeason.id} api={api} leagueId={leagueId} seasonId={selectedSeason.id} revision={revision} compact={tab === 'home'} onSaved={() => { setNotice('比赛结果已保存，赛程正在刷新。'); setRevision((value) => value + 1); }} />}
      {selectedSeason && tab === 'directory' && <MobileDirectory key={selectedSeason.id} api={api} leagueId={leagueId} seasonId={selectedSeason.id} />}
    </>}
    {tab === 'transfers' && selectedSeason && <DirectTransfer initial={transfer?.seasonId === selectedSeason.id ? transfer : undefined} key={selectedSeason.id} leagueId={leagueId} seasonId={selectedSeason.id} api={api} onSaved={() => { setNotice('转会已办理，列表正在刷新。'); setRevision((value) => value + 1); }} />}
    {(tab === 'home' || tab === 'transfers') && <TransferSection api={api} leagueId={leagueId} revision={revision} compact={tab === 'home'} onSaved={() => { setNotice('转会审核已保存，列表正在刷新。'); setRevision((value) => value + 1); }} />}
  </>;
}

function MatchSection({ api, leagueId, seasonId, revision, compact, onSaved }: { api: AdminApi; leagueId: string; seasonId: string; revision: number; compact: boolean; onSaved(): void }) {
  const [retry, setRetry] = useState(0);
  const resource = useResource(useCallback(() => loadFixtures(api, seasonId), [api, seasonId]), revision + retry);
  const [query, setQuery] = useState('');
  const [round, setRound] = useState('');
  const [status, setStatus] = useState('ALL');
  const [selected, setSelected] = useState<CompetitionMatchResponse | null>(null);
  const [quick, showQuick] = useState(false);
  const [action, setAction] = useState<'score' | 'advance'>('score');
  const [limit, setLimit] = useState(20);
  const items = resource.data ?? [];
  const filtered = filterFixtures(items, { query, round, status: compact ? 'UPCOMING' : status });
  const shown = compact ? filtered.slice(0, 3) : filtered.slice(0, limit);
  if (resource.failed) return <Failure text="赛程加载失败，请重试。" retry={() => setRetry((value) => value + 1)} />;
  if (!resource.data) return <Loading />;
  return <section className="mobile-section" aria-label="已发布赛程">
    <button className="mw-fast" onClick={() => showQuick(true)}><span><strong>快速录分</strong><small>连续填多场，或粘贴一条比分</small></span><b aria-hidden="true">↗</b></button>
    {quick && <QuickScores api={api} leagueId={leagueId} items={items} onClose={(changed) => { showQuick(false); if (changed) onSaved(); }} />}
    {compact ? <div className="mobile-section-heading"><div><span className="mobile-eyebrow">所选赛季 · 已发布比赛</span><h3>待录比分 <b>{filtered.length}</b></h3></div><Link to={`/mobile/${leagueId}/matches`}>全部赛程 →</Link></div> : <div className="mobile-filters">
      <label>搜索球队<input type="search" placeholder="球队名称或编号" maxLength={64} value={query} onChange={(event) => { setQuery(event.target.value); setLimit(20); }} /></label>
      <label>轮次<select aria-label="轮次" value={round} onChange={(event) => { setRound(event.target.value); setLimit(20); }}><option value="">全部轮次</option>{[...new Set(items.map(({ match }) => match.roundNumber))].sort((a, b) => a - b).map((number) => <option key={number} value={number}>第 {number} 轮</option>)}</select></label>
      <div className="mobile-segments" aria-label="比分状态">{[['ALL', '全部'], ['UPCOMING', '待录比分'], ['FINISHED', '已有赛果']].map(([value, label]) => <button key={value} aria-pressed={status === value} onClick={() => { setStatus(value!); setLimit(20); }}>{label}</button>)}</div>
      <p className="mobile-muted">共 {filtered.length} 场已发布比赛 · 时间为北京时间</p>
    </div>}
    {!shown.length && <Empty text={!items.length ? '暂无已发布赛程' : compact ? '此赛季已发布比赛均已有赛果。' : '没有符合筛选条件的比赛。'} />}
    <div className="mobile-card-list">{shown.map((fixture) => <MatchCard key={fixture.match.id} fixture={fixture} onEdit={() => { setAction('score'); setSelected(fixture.match); }} onAdvance={() => { setAction('advance'); setSelected(fixture.match); }} />)}</div>
    {!compact && filtered.length > limit && <Button block onClick={() => setLimit((value) => value + 20)}>继续显示比赛（剩余 {filtered.length - limit} 场）</Button>}
    {selected && action === 'score' && <ScoreEditor match={selected} leagueId={leagueId} api={api} onClose={() => setSelected(null)} onSaved={() => { setSelected(null); onSaved(); }} />}
    {selected && action === 'advance' && <AdvancementEditor match={selected} leagueId={leagueId} api={api} onClose={() => setSelected(null)} onSaved={() => { setSelected(null); onSaved(); }} />}
  </section>;
}

function MatchCard({ fixture, onEdit, onAdvance }: { fixture: Fixture; onEdit(): void; onAdvance(): void }) {
  const { competition, match } = fixture;
  const hasResult = Boolean(match.officialResult || match.advancement);
  const canScore = ['IN_PROGRESS', 'COMPLETED'].includes(competition.status);
  return <article className="mobile-match-card">
    <div className="mobile-match-meta"><span>{competition.name} · {match.stageDisplayName ?? '赛事'} · 第 {match.roundNumber} 轮</span><span className={hasResult ? 'mobile-badge done' : 'mobile-badge'}>{match.advancement ? '已裁定晋级' : match.officialResult ? '已有比分' : '待录比分'}</span></div>
    <div className="mobile-scoreboard"><div><small>主队</small><strong>{teamName(match.homeParticipant)}</strong></div><b className={match.advancement ? 'mobile-advancement-label' : undefined}>{match.advancement ? '晋级' : match.officialResult ? `${match.officialResult.homeScore} : ${match.officialResult.awayScore}` : 'VS'}</b><div><small>客队</small><strong>{teamName(match.awayParticipant)}</strong></div></div>
    {match.advancement && <div className="mobile-advancement-result"><strong>{teamName(match.advancement.winnerParticipantId === match.homeParticipant.id ? match.homeParticipant : match.awayParticipant)}晋级</strong><p>原因：{match.advancement.reason}</p></div>}
    <div className="mobile-match-footer"><span>{match.plannedAt ? `${formatDateTime(match.plannedAt)}（北京时间）` : '比赛时间待定'}</span><div className="mobile-match-actions"><Button disabled={!canScore} onClick={onEdit}>{hasResult ? '修正比分' : '录入比分'}</Button>{canDecideAdvancement(fixture) && <Button onClick={onAdvance}>{match.advancement ? '更正晋级' : '裁定晋级'}</Button>}</div></div>
    {!canScore && <p className="mobile-muted">{competition.status === 'CANCELLED' ? '赛事已取消' : '赛事尚未开赛'}，暂不可录分。</p>}
  </article>;
}

function TransferSection({ api, leagueId, revision, compact, onSaved }: { api: AdminApi; leagueId: string; revision: number; compact: boolean; onSaved(): void }) {
  const [retry, setRetry] = useState(0);
  const resource = useResource(useCallback(async () => (await api.request(`/v1/admin/leagues/${leagueId}/transfer-proposals`, { schema: AdminTransferProposalListSchema })).items, [api, leagueId]), revision + retry);
  const [status, setStatus] = useState('PENDING_ADMIN');
  const [selected, setSelected] = useState<Proposal | null>(null);
  const [limit, setLimit] = useState(20);
  if (resource.failed) return <Failure text="转会申请加载失败，请重试。" retry={() => setRetry((value) => value + 1)} />;
  if (!resource.data) return <Loading />;
  const filtered = resource.data.filter((item) => compact ? item.status === 'PENDING_ADMIN' : status === 'ALL' || item.status === status);
  const shown = filtered.slice(0, compact ? 3 : limit);
  return <section className="mobile-section" aria-label="转会申请">
    {compact ? <div className="mobile-section-heading"><div><span className="mobile-eyebrow">此联赛 · 全部赛季</span><h3>待审核转会 <b>{filtered.length}</b></h3></div><Link to={`/mobile/${leagueId}/transfers`}>全部转会 →</Link></div> : <><p className="mobile-muted">此联赛的全部赛季申请，双方确认后由管理员终审。</p><div className="mobile-segments" aria-label="转会状态">{[['PENDING_ADMIN', '待审核'], ['PENDING_COUNTERPARTY', '待确认'], ['ALL', '全部记录']].map(([value, label]) => <button key={value} aria-pressed={status === value} onClick={() => { setStatus(value!); setLimit(20); }}>{label}</button>)}</div></>}
    {!shown.length && <Empty text="当前没有符合条件的转会申请。" />}
    <div className="mobile-card-list">{shown.map((proposal) => <article className="mobile-transfer-card" key={proposal.id}>
      <div className="mobile-match-meta"><h3>{proposal.playerName}</h3><span className="mobile-badge">{transferStatus[proposal.status] ?? proposal.status}</span></div>
      <p>{proposal.sourceTeamNumber == null ? '' : `${proposal.sourceTeamNumber}号 · `}{proposal.sourceTeamName} → {proposal.targetTeamNumber == null ? '' : `${proposal.targetTeamNumber}号 · `}{proposal.targetTeamName}</p>
      <div className="mobile-match-footer"><strong>报价 {proposal.amountMinor.toLocaleString('zh-CN')}</strong><Button onClick={() => setSelected(proposal)}>{proposal.status === 'PENDING_ADMIN' ? '查看并审核' : '查看详情'}</Button></div>
    </article>)}</div>
    {!compact && filtered.length > limit && <Button block onClick={() => setLimit((value) => value + 20)}>继续显示申请</Button>}
    {selected && <TransferEditor proposal={selected} leagueId={leagueId} api={api} onClose={() => setSelected(null)} onSaved={() => { setSelected(null); onSaved(); }} />}
  </section>;
}
