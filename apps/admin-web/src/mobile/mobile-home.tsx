import { Alert, Button } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AdminTransferProposalListSchema, MobileActivitySchema, MobileOverviewSchema, type MobileOverview } from '@efm/contracts';
import type { AdminApi } from '../lib/api';
import { formatDateTime } from '../lib/date-time';
import { loadFixtures, teamName, type Fixture } from './mobile-data';
import { useResource } from './mobile-resource';
import { ScoreEditor, TransferEditor, type Proposal } from './mobile-editors';
import { QuickScores } from './quick-scores';
import { pending } from './score-import';

type Props = { api: AdminApi; leagueId: string; seasonId: string };
type Dispute = MobileOverview['disputes'][number];
const tasks = ['待录比分', '转会审核', '拍卖审核', '比赛争议'];
const when = (time: string) => formatDateTime(time).slice(5, -3);
const due = (f: Fixture, now: number) => !f.match.plannedAt || Date.parse(f.match.plannedAt) <= now;
const kickoff = (f: Fixture) => f.match.plannedAt ? Date.parse(f.match.plannedAt) : Number.MAX_SAFE_INTEGER;

function RecentActivity({ api, leagueId, revision }: Omit<Props, 'seasonId'> & { revision: number }) {
  const [all, expand] = useState(false);
  const [retry, bump] = useState(0);
  const feed = useResource(useCallback(() => api.request(`/v1/admin/leagues/${leagueId}/mobile/activity`, {
    schema: MobileActivitySchema
  }), [api, leagueId]), revision + retry);
  const logs = feed.data?.items;
  return <section aria-label="最近操作" className="mw-history">
    <div className="mobile-section-heading"><h3>最近操作</h3>
      {logs && logs.length > 3 && <button onClick={() => expand(!all)}>{all ? '收起' : `查看 ${logs.length} 条 →`}</button>}
    </div>
    <small>当前联赛 · 全部赛季 · 北京时间</small>
    {feed.failed ? <Button onClick={() => bump(n => n+1)}>记录加载失败，重试</Button> :
      !logs ? <p>正在读取操作记录…</p> : logs.length === 0 ? <p>暂无管理操作。</p> :
      <ol>{logs.slice(0, all ? 20 : 3).map(item =>
        <li key={item.id}>
          <div><b>{item.title}</b><time dateTime={item.at}>{formatDateTime(item.at).slice(0,-3)}</time></div>
          {item.subject && <span>{item.subject}</span>}
          {item.change && <strong>{item.change}</strong>}
          <small>{item.actor}{item.reason && ' · ' + item.reason}</small>
        </li>)}</ol>}
  </section>;
}

export function MobileHome({ api, leagueId, seasonId }: Props) {
  const base = `/v1/admin/leagues/${leagueId}`;
  const root = `/mobile/${leagueId}`;
  const [params, setParams] = useSearchParams();
  const [revision, bump] = useState(0);
  const [more, expand] = useState(false);
  const [quick, showQuick] = useState(false);
  const [result, openResult] = useState<{ fixture: Fixture; dispute?: Dispute }>();
  const [transfer, openTransfer] = useState<Proposal>();
  const [notice, setNotice] = useState('');
  const [clock, tick] = useState(Date.now);
  const refresh = () => bump(n => n + 1);
  const matches = useResource(useCallback(() => loadFixtures(api, seasonId), [api, seasonId]), revision);
  const transfers = useResource(useCallback(async () => (await api.request(base + '/transfer-proposals', {
    schema: AdminTransferProposalListSchema
  })).items.filter(p => p.status === 'PENDING_ADMIN' && p.seasonId === seasonId), [api, base, seasonId]), revision);
  const overview = useResource(useCallback(async () => {
    const data = await api.request(base + '/mobile/overview?seasonId=' + seasonId, { schema: MobileOverviewSchema });
    if (data.seasonId !== seasonId) throw new Error('Unexpected season');
    return { ...data, offset: Date.parse(data.asOf) - Date.now() };
  }, [api, base, seasonId]), revision);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 30000);
    function visible() {
      if (!document.hidden && !quick && !result && !transfer) { tick(Date.now()); refresh(); }
    }
    document.addEventListener('visibilitychange', visible);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
  }, [quick, result, transfer]);
  const data = overview.data;
  const now = clock + (data?.offset ?? 0);
  const window = data?.window;
  const windowStart = window && Date.parse(window.startsAt);
  const windowEnd = window && Date.parse(window.endsAt);
  const open = windowStart != null && windowEnd != null && windowStart <= now && windowEnd > now;
  const closing = open && windowEnd - now <= 24 * 60 * 60 * 1000;
  const fixtures = matches.data ?? [];
  const openDisputes = data?.disputes ?? [];
  const blocked = new Set(openDisputes.map(d => d.matchId));
  const available = fixtures.filter(f => pending(f) && !blocked.has(f.match.id));
  const scores = available.filter(f => due(f, now)).sort((a,b) => kickoff(a) - kickoff(b));
  const future = available.length - scores.length;
  const reviews = data?.auctions.filter(a => a.pending.length) ?? [];
  const recoveries = data?.auctions.filter(a => a.recovery) ?? [];
  const counts = [
    matches.data ? scores.length : null, transfers.data?.length ?? null,
    data ? reviews.reduce((n,a) => n+a.pending.length,0) : null,
    data ? openDisputes.length : null
  ];
  const requested = ['scores','transfers','auctions','disputes'].indexOf(params.get('task') ?? '');
  const first = [3,1,2,0].find(i => counts[i]);
  const tab = requested >= 0 ? requested : first ?? 0;
  const saved = (message: string) => {
    showQuick(false); openResult(undefined); openTransfer(undefined);
    setNotice(message); tick(Date.now()); refresh();
  };
  const batchPath = (batch: string, review = false) => root + '/auctions?batch=' + batch + (review ? '&pending=1' : '');
  const total = counts.reduce<number>((n,c) => n + (c ?? 0), 0);
  const errors = [matches.failed && '赛程', transfers.failed && '转会', overview.failed && '拍卖及争议'].filter(Boolean);
  const limited = <T,>(items: T[]) => items.slice(0, more ? items.length : 3);
  const remaining = [scores.length, transfers.data?.length ?? 0, reviews.length, openDisputes.length][tab] - 3;
  return <section aria-label="待办中心" className="mw-home">
    <div className="mw-panel">
      <div className="mw-total"><strong>{counts.includes(null) ? '待办汇总' : total || recoveries.length ? `${total + recoveries.length} 项待办` : '待办已处理完毕'}</strong>
        <small>{recoveries.length ? `含 ${recoveries.length} 项拍卖恢复` : data && '更新于 ' + formatDateTime(data.asOf).slice(-8,-3)}</small></div>
      <div className="mw-counters" aria-label="待办分类">
        {tasks.map((name,i) => <button key={name} aria-pressed={tab===i}
          onClick={() => { expand(false); setParams({ task: ['scores','transfers','auctions','disputes'][i] }, { replace: true }); }}>
          <strong>{counts[i] ?? '—'}</strong>{name}
        </button>)}
      </div>
    </div>
    <div className="mw-home-shortcuts">
      <button disabled={!matches.data} onClick={() => showQuick(true)}>快速录分 <span aria-hidden="true">↗</span></button>
      <Link to={root + '/transfers?find=1'}>快捷转会 <span aria-hidden="true">↗</span></Link>
    </div>
    {quick && <QuickScores api={api} leagueId={leagueId} items={fixtures.filter(f=>!blocked.has(f.match.id))}
      onClose={changed => changed ? saved('比赛结果已保存。') : showQuick(false)} />}
    {notice && <Alert type="success" role="status" title={notice} closable onClose={() => setNotice('')} />}
    {!!errors.length && <Button block onClick={refresh}>{errors.join('、')}加载失败，重试</Button>}
    {recoveries.map(a => <Link key={a.id} className="mw-reminder" to={batchPath(a.id)}>拍卖待恢复 · {a.name} →</Link>)}
    {data && <Link to={root + '/transfers'} className={closing ? 'mw-reminder' : 'mw-window'}>
      {open ? `转会开放中 · ${when(window!.endsAt)} 关闭` : window && windowStart! > now ?
        `转会未开放 · ${when(window.startsAt)} 开启` : '当前赛季转会窗口已关闭'} →
    </Link>}
    <div className="mobile-section-heading">
      <h3>{tasks[tab]}</h3>
      {tab === 0 ? <Link to={root + '/matches'}>全部赛程 →</Link> : tab === 1 ?
        <Link to={root + '/transfers'}>全部转会 →</Link> : tab === 2 ?
        <Link to={root + '/auctions'}>全部拍卖 →</Link> : null}
    </div>
    <small>{tab === 2 ? '全联赛 · 按待审核球员计数' : '当前赛季'}{tab === 0 && ' · 含未定时间的比赛'} · 北京时间</small>
    <div className="mw-tasks">
      {counts[tab] === null && !errors.length && <p role="status">正在读取待办…</p>}
      {counts[tab] === 0 && <p>{['当前没有到期待录的比赛。','没有待审核的转会。','没有待审核的拍品。','没有未解决的比赛争议。'][tab]}</p>}
      {tab === 0 && <>
        {limited(scores).map(f => <button key={f.match.id} className="mw-row" onClick={() => openResult({ fixture: f })}>
          <span><strong>{teamName(f.match.homeParticipant)} vs {teamName(f.match.awayParticipant)}</strong>
          <small>{f.competition.name} · 第 {f.match.roundNumber} 轮 · {f.match.plannedAt ? when(f.match.plannedAt) : '时间待定'}</small></span>
          <span>录分 →</span></button>)}
        {!!future && <Link className="mw-future" to={root + '/matches'}>另有 {future} 场未到开赛时间，查看赛程 →</Link>}
      </>}
      {tab === 1 && limited(transfers.data ?? []).map(p => <button key={p.id} className="mw-row" onClick={() => openTransfer(p)}>
        <span><strong>{p.playerName} · {p.amountMinor.toLocaleString('zh-CN')} 资金</strong><small>{p.sourceTeamName} → {p.targetTeamName}</small></span>
        <span>审核 →</span></button>)}
      {tab === 2 && limited(reviews).map(a => <Link key={a.id} to={batchPath(a.id,true)} className="mw-row">
        <span><strong>{a.name}</strong><small>{a.pending.slice(0,3).map(l => l.order + ' · ' + l.name).join('，')}</small></span>
        <span>{a.pending.length} 人 →</span></Link>)}
      {tab === 3 && limited(openDisputes).map(d => {
        const fixture = fixtures.find(f => d.matchId === f.match.id);
        const ready = d.ready || Date.parse(d.deadline) <= now;
        return <button key={d.matchId} disabled={!fixture} className="mw-row"
          onClick={() => fixture && openResult({ fixture, dispute: { ...d, ready } })}>
          <span><strong>{fixture ? teamName(fixture.match.homeParticipant) + ' vs ' + teamName(fixture.match.awayParticipant) : '请刷新赛程核对比赛'}</strong>
            <small>提交比分 {d.homeScore}:{d.awayScore} · {ready ? '待裁定' : '举证至 ' + when(d.deadline)}</small></span>
          <span>{ready ? '裁定' : '查看'} →</span></button>;
      })}
      {!more && remaining > 0 && <Button block onClick={() => expand(true)}>显示其余 {remaining} {tab === 2 ? '个批次' : '项'}</Button>}
    </div>
    <RecentActivity api={api} leagueId={leagueId} revision={revision} />
    {result && <ScoreEditor api={api} leagueId={leagueId} match={result.fixture.match} dispute={result.dispute}
      onClose={() => openResult(undefined)} onSaved={() => saved('比赛结果已保存。')}/>}
    {transfer && <TransferEditor api={api} leagueId={leagueId} proposal={transfer}
      onClose={() => openTransfer(undefined)} onSaved={() => saved('转会审核已保存。')}/>}
  </section>;
}
