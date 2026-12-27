import { Alert, Button, Modal } from 'antd';
import { useRef, useState } from 'react';
import { MatchResultVersionResponseSchema, type CompetitionParticipantSummary } from '@efm/contracts';
import { createKey } from '../lib/mutation-key';
import { type AdminApi } from '../lib/api';
import { failure } from './mobile-editors';
import { canDecideAdvancement, teamName, type Fixture } from './mobile-data';

export const firstScoreReason = '管理员录入赛果';
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const matchesTeam = (team: CompetitionParticipantSummary, name: string) =>
  [team.teamName, team.displayName, teamName(team), team.teamNumber != null ? team.teamNumber + '号' : null]
    .some((alias) => alias && normalize(alias) === normalize(name));
const pending = ({ competition, match }: Fixture) =>
  ['IN_PROGRESS', 'COMPLETED'].includes(competition.status) && !match.advancement && !match.officialResult
  && ![match.homeParticipant, match.awayParticipant].some((t) => t.teamLifecycleStatus === 'ARCHIVED');

export function parseFixtureScore(text: string, list: Fixture[]) {
  const input = text.normalize('NFKC').trim().replace(/^报分\s*/, '');
  const parts = /^(.+?)\s*(\d{1,2})\s*[:比\-]\s*(\d{1,2})\s*(.+)$/.exec(input);
  if (!parts || /[\r\n]/.test(input)) return { error: '请每次输入一场，如「曼联 3:1 切尔西」。' };
  const [, left, a, b, right] = parts;
  const found = list.flatMap((fixture) => {
    const { homeParticipant: home, awayParticipant: away } = fixture.match;
    return [
      ...(matchesTeam(home, left) && matchesTeam(away, right) ? [{ fixture, home: a, away: b }] : []),
      ...(matchesTeam(home, right) && matchesTeam(away, left) ? [{ fixture, home: b, away: a }] : [])
    ];
  });
  if (!found.length) return { error: '未找到对阵，请核对完整队名、赛事和轮次，或手动填写。' };
  if (found.length > 1) return { error: '匹配到多场比赛，请先指定赛事、轮次或手动填写。' };
  if (!pending(found[0].fixture)) return { error: '该场已有赛果或暂不可录入，修改请在赛程中核对原结果。' };
  return found[0];
}

type Draft = { home: string; away: string; key: string; saved?: boolean; error?: string };
type Props = { api: AdminApi; leagueId: string; items: Fixture[]; onClose(changed: boolean): void };
export function QuickScores({ api, leagueId, items, onClose }: Props) {
  const [competition, setCompetition] = useState('');
  const [round, setRound] = useState('');
  const [text, setText] = useState('');
  const [hint, setHint] = useState('');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const lock = useRef(false);
  const choices = [...new Map(items.map((f) => [f.competition.id, f.competition.name]))];
  const fixtures = items.filter((f) => !competition || f.competition.id === competition);
  const rounds = [...new Set(fixtures.map((f) => f.match.roundNumber))].sort((a, b) => a - b);
  const scope = fixtures.filter((f) => !round || String(f.match.roundNumber) === round);
  const selected = items.filter(({ match }) => drafts[match.id] && !drafts[match.id].saved);
  const saved = Object.values(drafts).filter((d) => d.saved).length;
  const invalid = selected.find((f) => {
    const d = drafts[f.match.id];
    return !/^\d{1,2}$/.test(d.home) || !/^\d{1,2}$/.test(d.away)
      || (canDecideAdvancement(f) && Number(d.home) === Number(d.away));
  });
  function edit(id: string, home: string, away: string) {
    const next = { ...drafts };
    if (home || away) next[id] = { home, away, key: createKey() };
    else delete next[id];
    setDrafts(next); setHint('');
  }
  function parse() {
    const result = parseFixtureScore(text, scope);
    if ('error' in result) { setHint(result.error!); return; }
    const id = result.fixture.match.id;
    if (drafts[id]) { setHint('这场已有录入内容，请在下方核对。'); return; }
    edit(id, result.home, result.away);
    setText(''); setHint(`已匹配第 ${result.fixture.match.roundNumber} 轮，按主客队顺序填入。`);
  }
  async function save() {
    if (lock.current || !selected.length || invalid) return;
    lock.current = true; setBusy(true);
    const next = { ...drafts };
    try {
      for (const { match } of selected) {
        const d = drafts[match.id];
        try {
          await api.request(`/v1/admin/leagues/${leagueId}/competitions/${match.competitionId}/matches/${match.id}/results`, {
            method: 'POST', headers: { 'Idempotency-Key': d.key }, schema: MatchResultVersionResponseSchema,
            body: { homeScore: Number(d.home), awayScore: Number(d.away), reason: firstScoreReason, expectedVersion: match.version }
          });
          next[match.id] = { ...d, saved: true, error: undefined };
        } catch (error) {
          next[match.id] = { ...d, error: failure(error) };
          setDrafts({ ...next });
          return;
        }
        setDrafts({ ...next });
      }
      setPreview(false); setHint('已保存，可继续填写下一场。');
    } finally { lock.current = false; setBusy(false); }
  }
  const visible = preview ? selected : scope.filter((item) => pending(item) && !drafts[item.match.id]?.saved);
  return <Modal open title={preview ? '核对官方比分' : '快速录分'} className="mobile-modal" closable={!busy} mask={{ closable: false }}
    onCancel={() => { if (!lock.current) onClose(saved > 0); }}
    footer={<div className="mw-actions">
      {preview ? <Button disabled={busy} onClick={() => setPreview(false)}>返回修改</Button>
        : <Button disabled={busy} onClick={() => onClose(saved > 0)}>{saved ? '完成' : '关闭'}</Button>}
      <Button type="primary" loading={busy} disabled={!selected.length || !!invalid || !!text.trim()} onClick={() => {
        if (preview) void save(); else { setHint(''); setPreview(true); }
      }}>{preview ? '确认提交' : '核对比分'}{selected.length ? ` · ${selected.length} 场` : ''}</Button>
    </div>}>
    <div className="mobile-editor mw-quick">
      {!preview && <>
        <div className="mw-filters">
          <select aria-label="选择赛事" value={competition} onChange={(e) => { setCompetition(e.target.value); setRound(''); setHint(''); }}>
            <option value="">全部赛事</option>{choices.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
          </select>
          <select aria-label="选择轮次" value={round} onChange={(e) => { setRound(e.target.value); setHint(''); }}>
            <option value="">全部轮次</option>{rounds.map((r) => <option value={r} key={r}>第 {r} 轮</option>)}
          </select>
        </div>
        <div className="mw-paste"><input aria-label="粘贴一场比分" placeholder="曼联 3:1 切尔西" maxLength={256} value={text} onChange={(e) => { setText(e.target.value); setHint(''); }} />
          <Button disabled={!text.trim()} onClick={parse}>匹配比分</Button></div>
      </>}
      <small>主队在左 · 客队在右{preview ? ' · 确认后将依次写入正式赛果' : ' · 可连续填写多场'}</small>
      {(hint || saved > 0) && <div role="status">{saved > 0 && `已保存 ${saved} 场。`}{hint}</div>}
      {invalid && <div role="alert">第 {invalid.match.roundNumber} 轮 {teamName(invalid.match.homeParticipant)}，请补全 0–99 分，淘汰赛须分胜负。</div>}
      {!visible.length && <p>当前范围没有待录比赛。</p>}
      {visible.map(({ competition: c, match: m }) => {
        const d = drafts[m.id];
        const score = (side: 'home' | 'away') => {
          const name = teamName(side === 'home' ? m.homeParticipant : m.awayParticipant);
          return preview ? <b>{Number(d[side])}</b> : <input inputMode="numeric" maxLength={2} placeholder="–" aria-label={name + '进球数'} value={d?.[side] ?? ''}
            onChange={(e) => { const v = e.target.value; if (/^\d{0,2}$/.test(v)) edit(m.id, side === 'home' ? v : d?.home ?? '', side === 'away' ? v : d?.away ?? ''); }} />;
        };
        return <div className="mw-fixture" key={m.id}><small>{c.name} · 第 {m.roundNumber} 轮 · {m.stageDisplayName}</small>
          <div><span>{teamName(m.homeParticipant)}</span>{score('home')}<strong>:</strong>{score('away')}<span>{teamName(m.awayParticipant)}</span></div>
          {d?.error && <Alert role="alert" type="error" title={d.error} />}</div>;
      })}
    </div>
  </Modal>;
}
