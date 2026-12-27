import { Button } from 'antd';
import { useEffect, useState } from 'react';
import { MobilePlayerListSchema, type MobilePlayer } from '@efm/contracts';
import type { AdminApi } from '../lib/api';

type Props = { leagueId: string; api: AdminApi; onSelect(player: MobilePlayer): void; focus?: boolean };
export function PlayerSearch({ leagueId, api, onSelect, focus }: Props) {
  const [text, setText] = useState('');
  const [after, setAfter] = useState('');
  const [retry, setRetry] = useState(0);
  const [items, setItems] = useState<MobilePlayer[]>([]);
  const [more, setMore] = useState('');
  const [state, setState] = useState<'loading' | 'done' | 'error'>('loading');
  const q = text.trim();
  useEffect(() => {
    if (!q) return;
    let active = true;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q, ...(after ? { after } : {}) });
      api.request(`/v1/admin/leagues/${leagueId}/mobile/players?${params}`, {
        schema: MobilePlayerListSchema, signal: abort.signal
      }).then(page => {
        if (!active) return;
        setItems(old => after ? [...old, ...page.items] : page.items);
        setMore(page.nextCursor ?? '');
        setState('done');
      }).catch(() => { if (active) setState('error'); });
    }, after ? 0 : 250);
    return () => { active = false; abort.abort(); clearTimeout(timer); };
  }, [api, leagueId, q, after, retry]);
  return <div className="mw-lookup">
    <input type="search" placeholder="球员中英文名或球员卡 ID" aria-label="全联赛球员搜索" value={text}
      autoFocus={focus} maxLength={80} onChange={e => {
        if (e.target.value.trim() !== q) {
          setItems([]); setAfter(''); setMore(''); setState('loading');
        }
        setText(e.target.value);
      }}/>
    {q && <>
      {items.map(p => <article className="mw-player" key={p.ownershipId}>
        <div><strong>{p.playerName} · {p.overall}</strong>
          <span>{p.teamNumber != null && p.teamNumber + '号 · '}{p.teamName}</span>
          <small>{p.cardName} · 工资 {p.salaryMinor.toLocaleString('zh-CN')}</small>
          <small>卡号 {p.externalId}</small>
        </div>
        <Button onClick={() => onSelect(p)} aria-label={'转会 ' + p.playerName + ' ' + p.teamName + ' ' + p.cardName}>转会</Button>
      </article>)}
      {state === 'loading' ? <small role="status">正在搜索现役球员…</small>
        : state === 'error' ? <Button onClick={() => { setState('loading'); setRetry(n => n + 1); }}>搜索失败，重新搜索</Button>
        : !items.length ? <small role="status">未找到现役球员，请检查姓名或卡号。</small>
        : more ? <Button onClick={() => { setState('loading'); setAfter(more); }}>显示更多球员</Button> : null}
    </>}
  </div>;
}
