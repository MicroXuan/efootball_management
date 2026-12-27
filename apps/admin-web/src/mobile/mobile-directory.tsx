import { Button } from 'antd';
import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { CompetitionListResponseSchema, LeagueTeamListResponseSchema, StandingsSnapshotResponseSchema, TeamRosterViewSchema } from '@efm/contracts';
import type { AdminApi } from '../lib/api';
import { collectCursorPages } from '../lib/cursor-pages';
import { useResource } from './mobile-resource';

type Props = { leagueId: string; seasonId: string; api: AdminApi };
export function MobileDirectory(props: Props) {
  const [mode, setMode] = useState('teams');
  const [version, setVersion] = useState(0);
  const retry = () => setVersion((v) => v + 1);
  return <section>
    <div className="mobile-segments">{[['teams','球队阵容'],['standings','积分榜']].map(([id, name]) =>
      <button key={id} aria-pressed={mode === id} onClick={() => setMode(id)}>{name}</button>)}</div>
    {mode === 'teams' ? <Teams {...props} key={version} retry={retry}/> : <TableView {...props} key={version} retry={retry}/>}
  </section>;
}

export function activeTeams(api: AdminApi, leagueId: string) {
  return collectCursorPages((cursor) => api.request(`/v1/admin/leagues/${leagueId}/teams?${new URLSearchParams({ status: 'ACTIVE', ...(cursor ? { cursor } : {}) })}`, { schema: LeagueTeamListResponseSchema }));
}
function Teams({ api, leagueId, seasonId, retry }: Props & { retry(): void }) {
  const [query, setQuery] = useState('');
  const [teamId, open] = useState('');
  const teams = useResource(useCallback(() => activeTeams(api, leagueId), [api, leagueId]));
  const roster = useResource(useCallback(() => teamId ? api.request(`/v1/admin/roster/leagues/${leagueId}/teams/${teamId}/roster?seasonId=${seasonId}`, { schema: TeamRosterViewSchema }) : Promise.resolve(null), [api, teamId, leagueId, seasonId]));
  if (teams.failed || roster.failed) return <Button onClick={retry}>读取失败，重新加载</Button>;
  const filtered = teams.data?.filter(t => [t.name,t.shortName,t.ownerAlias,t.teamNumber?.toString()].some(v => v?.toLowerCase().includes(query.trim().toLowerCase())));
  const players = roster.data?.entries.filter(p => p.status === 'ACTIVE' && p.leagueTeamId === teamId);
  return teamId ? <>
    <div className="mobile-section-heading"><h3>{teams.data?.find(t => t.id === teamId)?.name}</h3><Button onClick={() => open('')}>返回球队</Button></div>
    {!players ? <p role="status">正在读取阵容…</p> : <><p className="mobile-muted">现役 {players.length} 人 · 工资 {roster.data?.summary.salaryMinor.toLocaleString()} 资金</p>
      <div className="mobile-card-list">{players.map(p => <article key={p.id} className="mobile-match-card mw-info">
        <strong>{p.playerName} · {p.maxOverall}</strong><div>{p.cardName} · 工资 {p.salaryMinor.toLocaleString()}</div>
        <small>球员卡 ID · {p.currentPlayerCardId}</small>
        {roster.data?.operations.TRANSFER && <Link to={`/mobile/${leagueId}/transfers`} state={{ source: teamId, ownership: p.id, seasonId, version: p.version, cardId: p.currentPlayerCardId }}>办理转会 →</Link>}
      </article>)}</div></>}
  </> : <>
    <label>查找现役球队<input type="search" placeholder="队名、编号或负责人" value={query} onChange={e => setQuery(e.target.value)} /></label>
    <div className="mobile-card-list">{filtered?.map(t => <button key={t.id} className="mw-row" onClick={() => open(t.id)}>
      <span><strong>{t.teamNumber != null && `${t.teamNumber}号 · `}{t.name}</strong><small>{t.ownerAlias} · {t.activePlayerCount} 人</small></span><span>阵容 →</span>
    </button>) ?? <p role="status">正在读取球队…</p>}{!filtered?.length && teams.data && <p>没有匹配的现役球队。</p>}</div>
  </>;
}
function TableView({ api, seasonId, retry }: Props & { retry(): void }) {
  const competitions = useResource(useCallback(() => collectCursorPages((cursor) => api.request(
    `/v1/competitions?${new URLSearchParams({ seasonId, limit: '100', ...(cursor ? { cursor } : {}) })}`,
    { schema: CompetitionListResponseSchema, skipAuth: true }
  )), [api, seasonId]));
  const [chosen, setChosen] = useState('');
  const options = competitions.data?.filter(c => c.seasonId === seasonId && c.format !== 'SINGLE_ELIMINATION');
  const id = chosen || options?.[0]?.id;
  const data = useResource(useCallback(() => id ? api.request(`/v1/competitions/${id}/standings`, { schema: StandingsSnapshotResponseSchema, skipAuth: true }) : Promise.resolve(null), [api,id]));
  if (competitions.failed || data.failed) return <Button onClick={retry}>积分榜读取失败，重新加载</Button>;
  if (!options) return <p>正在读取赛事…</p>;
  if (!options.length) return <p>所选赛季暂无积分赛事。</p>;
  return <><label>选择赛事<select value={id} onChange={e=>setChosen(e.target.value)}>{options.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
    {!data.data ? <p>正在读取积分榜…</p> : data.data.rows.length ? <table className="mw-ranking"><thead><tr><th>排名</th><th>球队</th><th>胜/平/负</th><th>积分</th></tr></thead>
      <tbody>{data.data.rows.map(r=><tr key={r.participantId}><td>{r.rank}</td><td>{r.displayName}</td><td>{r.wins}/{r.draws}/{r.losses}</td><td><b>{r.totalPoints}</b></td></tr>)}</tbody></table> : <p>暂无积分记录。</p>}
  </>;
}
