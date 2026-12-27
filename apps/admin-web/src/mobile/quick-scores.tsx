import { Alert, Button, Modal } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { MatchResultVersionResponseSchema } from '@efm/contracts';
import { createKey } from '../lib/mutation-key';
import { type AdminApi } from '../lib/api';
import { parseScoreBatch, pending, type ImportIssue } from './score-import';
export { parseFixtureScore } from './score-import';
import { failure } from './mobile-editors';
import { canDecideAdvancement, teamName, type Fixture } from './mobile-data';

export const firstScoreReason = '管理员录入赛果';
type Draft = { home: string; away: string; key: string; reversed?: boolean; saved?: boolean; error?: string };
type Props = { api: AdminApi; leagueId: string; items: Fixture[]; onClose(changed: boolean): void };
export function QuickScores({ api, leagueId, items, onClose }: Props) {
  const [competition, setCompetition] = useState('');
  const [round, setRound] = useState('');
  const [text, setText] = useState('');
  const [collapsed, collapse] = useState(false);
  const [hint, setHint] = useState('');
  const [issues, setIssues] = useState<ImportIssue[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const lock = useRef(false);
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const body = editor.current?.closest('.ant-modal-body');
    if (body) body.scrollTop = 0;
  }, [preview, collapsed]);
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
    if (text.split(/\r\n?|\n/).length > 150 || text.length > 20000) {
      setHint('请分批匹配，每次不超过 150 行、2 万字。'); return;
    }
    const { ready, issues: skipped, duplicates } = parseScoreBatch(text, scope);
    const next = { ...drafts };
    let added = 0, repeated = duplicates;
    for (const { fixture, home, away, reversed } of ready) {
      const id = fixture.match.id;
      const prev = next[id];
      if (prev) {
        if (prev.home === home && prev.away === away) repeated++;
        else skipped.push({ line: teamName(fixture.match.homeParticipant) + ' ' + home + ':' + away + ' ' + teamName(fixture.match.awayParticipant),
          message: prev.saved ? '本次已保存，不再录入。' : '已有不同的手填或匹配结果，请在下方核对。', choices: [] });
        continue;
      }
      next[id] = { home, away, reversed, key: createKey() };
      added++;
    }
    setDrafts(next);
    setIssues(skipped);
    collapse(true);
    setText('');
    setHint(`已填入 ${added} 场 · 重复 ${repeated} 条 · 待核对 ${skipped.length} 条`);
  }
  function choose(index: number, choiceIndex: number) {
    const choice = issues[index].choices[choiceIndex];
    if (!choice || drafts[choice.fixture.match.id]) return;
    setDrafts({ ...drafts, [choice.fixture.match.id]: { home: choice.home, away: choice.away, reversed: choice.reversed, key: createKey() } });
    setIssues(issues.filter((_, i) => i !== index)); setHint('所选比赛已填入，请核对主客队。');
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
  const visible = preview ? selected : [
    ...scope.filter(item => pending(item) && !drafts[item.match.id]?.saved),
    ...selected.filter(item => !scope.includes(item))
  ];
  return <Modal open title={preview ? '核对官方比分' : '快速录分'} className="mobile-modal" closable={!busy} mask={{ closable: false }}
    onCancel={() => { if (!lock.current) onClose(saved > 0); }}
    footer={<div className="mw-actions">
      {preview ? <Button disabled={busy} onClick={() => setPreview(false)}>返回修改</Button>
        : <Button disabled={busy} onClick={() => onClose(saved > 0)}>{saved ? '完成' : '关闭'}</Button>}
      <Button type="primary" loading={busy} disabled={!selected.length || !!invalid || !!text.trim()} onClick={() => {
        if (preview) void save(); else { setHint(''); setPreview(true); }
      }}>{preview ? '确认提交' : '核对比分'}{selected.length ? ` · ${selected.length} 场` : ''}</Button>
    </div>}>
    <div ref={editor} className="mobile-editor mw-quick">
      {!preview && <>
        <div className="mw-filters">
          <select aria-label="选择赛事" value={competition} onChange={(e) => { setCompetition(e.target.value); setRound(''); setHint(''); }}>
            <option value="">全部赛事</option>{choices.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
          </select>
          <select aria-label="选择轮次" value={round} onChange={(e) => { setRound(e.target.value); setHint(''); }}>
            <option value="">全部轮次</option>{rounds.map((r) => <option value={r} key={r}>第 {r} 轮</option>)}
          </select>
        </div>
        {collapsed ? <Button onClick={() => collapse(false)}>继续粘贴比分</Button> : <>
        <label>批量粘贴 · 一行一场<textarea aria-label="批量粘贴比分" rows={3} placeholder={'小明：AC米兰 3:1 阿哈尔\n海牙 2比2 阿富汗'} value={text} onChange={(e) => { setText(e.target.value); setHint(''); }} />
        </label>
        <div className="mw-paste"><small>在手机上识别，原消息不会上传。</small>
          <Button disabled={!text.trim()} onClick={parse}>匹配比分</Button></div></>}
      </>}
      <small>主队在左 · 客队在右{preview ? ' · 确认后将依次写入正式赛果' : ' · 可连续填写多场'}</small>
      {(hint || saved > 0) && <div role="status">{saved > 0 && `已保存 ${saved} 场。`}{hint}</div>}
      {!!issues.length && (preview ? <small>未处理的 {issues.length} 条消息不会提交。</small> :
        <details className="mw-issues" open><summary>待核对 {issues.length} 条 · 跳过未选消息</summary>
          {issues.map(({ line, message, choices }, index) => <div key={index}>
            <strong>{line}</strong><small>{message}</small>
            {!!choices.length && <select aria-label={'第' + (index + 1) + '条选择场次和比分'} value=""
              onChange={e => choose(index, Number(e.target.value))}>
              <option disabled value="">选择要填入的场次和比分</option>
              {choices.map(({ fixture: f, home, away }, i) => <option key={i} value={i} disabled={!!drafts[f.match.id]}>
                {f.competition.name} · {f.match.stageDisplayName} 第{f.match.roundNumber}轮 第{f.match.matchNumber}场 · {teamName(f.match.homeParticipant)} {home}:{away} {teamName(f.match.awayParticipant)}{drafts[f.match.id] ? '（已有内容）' : ''}
              </option>)}
            </select>}
          </div>)}
        </details>)}
      {invalid && <div role="alert">第 {invalid.match.roundNumber} 轮 {teamName(invalid.match.homeParticipant)}，请补全 0–99 分，淘汰赛须分胜负。</div>}
      {!visible.length && <p>当前范围没有待录比赛。</p>}
      {visible.map(({ competition: c, match: m }) => {
        const d = drafts[m.id];
        const score = (side: 'home' | 'away') => {
          const name = teamName(side === 'home' ? m.homeParticipant : m.awayParticipant);
          return preview ? <b>{Number(d[side])}</b> : <input inputMode="numeric" maxLength={2} placeholder="–" aria-label={name + '进球数'} value={d?.[side] ?? ''}
            onChange={(e) => { const v = e.target.value; if (/^\d{0,2}$/.test(v)) edit(m.id, side === 'home' ? v : d?.home ?? '', side === 'away' ? v : d?.away ?? ''); }} />;
        };
        return <div className="mw-fixture" key={m.id}><small>{c.name} · 第 {m.roundNumber} 轮 · {m.stageDisplayName}{d?.reversed ? ' · 已调整主客顺序' : ''}</small>
          <div><span>{teamName(m.homeParticipant)}</span>{score('home')}<strong>:</strong>{score('away')}<span>{teamName(m.awayParticipant)}</span></div>
          {d?.error && <Alert role="alert" type="error" title={d.error} />}</div>;
      })}
    </div>
  </Modal>;
}
