import { Alert, Button, Modal } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { useSearchParams } from 'react-router-dom';
import { PlayerAuctionBatchDetailSchema, PlayerAuctionBatchListResponseSchema, ReviewPlayerAuctionLotRequestSchema, type PlayerAuctionBatchDetail } from '@efm/contracts';
import { ApiError, type AdminApi } from '../lib/api';
import { formatDateTime } from '../lib/date-time';
import { createKey, useMutationKey } from '../lib/mutation-key';
import { activeTeams } from './mobile-directory';
import { failure } from './mobile-editors';
import { useResource } from './mobile-resource';

type Batch = PlayerAuctionBatchDetail;
type Lot = Batch['lots'][number];
type Summary = z.infer<typeof PlayerAuctionBatchListResponseSchema>['items'][number];
const labels: Record<string,string> = {
  DRAFT:'草稿', READY:'待开始', ACTIVE:'进行中', PAUSED:'已暂停', RECOVERY_REQUIRED:'待人工恢复',
  COMPLETED:'已结束', CANCELLED:'已取消', QUEUED:'等待中', PENDING_REVIEW:'待审核', REVIEWED:'已审核', VOID:'已作废', NO_BID:'流拍待审'
};
const actions = {
  start:'开始拍卖', pause:'暂停拍卖', resume:'继续拍卖', recover:'恢复拍卖', cancel:'取消拍卖',
  CONFIRM:'审核成交', ADJUST:'调整成交', VOID:'作废成交'
};
type Action = keyof typeof actions;
type Choice = { action: Action; lot?: Lot };
const errors: Record<string,string> = {
  AUCTION_GROUP_INVALID:'请先确认拍卖群已启用、机器人在线且能发送消息。',
  AUCTION_SEND_UNCERTAIN:'仍有群消息正在发送或结果未确认，请先核对。',
  AUCTION_RECOVERY_NOT_REQUIRED:'此批次当前不需要恢复，请刷新。',
  TEAM_SALARY_CAP_EXCEEDED:'球员入队将超过工资帽。', TEAM_ROSTER_FULL:'球队阵容已满。',
  PLAYER_ALREADY_OWNED:'该球员已有归属，请核对阵容。', AUCTION_STATE_INVALID:'拍卖状态已变化，请刷新。',
  AUCTION_NOMINATION_INELIGIBLE:'提名已失效，请先核对。'
};
const pending = (l: Lot) => l.status === 'PENDING_REVIEW' || l.status === 'NO_BID';
const channel = (batch: Summary) => batch.bidChannel === 'WECHAT_GROUP' ? '微信群 · ' + (batch.groupDisplayName || '群绑定不可用') : '小程序大厅';
function winner(l: Lot) {
  if (l.review) return l.review.reviewedWinnerTeamName ? `${l.review.reviewedWinnerTeamName} · ${l.review.reviewedPrice} 资金` : '无成交球队';
  if (l.noBidAward) return `流拍归属 ${l.noBidAward.teamName} · ${l.noBidAward.ownerAlias} · ${l.noBidAward.price} 资金`;
  const bid = l.bids.find(b => b.id === l.currentHighestBidId);
  return bid ? `${bid.teamName ?? '未识别球队'} · ${bid.bidderDisplayName ?? '未知用户'} · ${bid.amount} 资金` : '暂无有效出价';
}
export function MobileAuctions({ leagueId, api }: { leagueId: string; api: AdminApi }) {
  const base = `/v1/admin/leagues/${leagueId}/player-auctions`;
  const [revision, bump] = useState(0);
  const list = useResource(useCallback(() => api.request(base, { schema: PlayerAuctionBatchListResponseSchema }), [api,base]),revision);
  const [params, setParams] = useSearchParams();
  const selected = list.data?.items.find(b => b.id === params.get('batch'));
  const choose = (b?: Summary) => setParams(b ? { batch: b.id } : {}, { replace: !b });
  if (selected) return <Auction showPending={params.get('pending') === '1'} key={selected.id} api={api} summary={selected} base={base} back={() => { choose(undefined); bump(v => v + 1); }}/>;
  if (list.failed) return <Button onClick={() => bump(v => v+1)}>拍卖读取失败，重试</Button>;
  if (!list.data) return <p role="status">正在读取拍卖…</p>;
  const rank = (s: Summary) => ['RECOVERY_REQUIRED','ACTIVE','PAUSED','READY'].includes(s.status) ? 0 : 1;
  return <section className="mobile-card-list">
    {params.has('batch') && <Alert type="warning" title="该批次已不可用，请从列表重新选择。"/>}
    <small className="mobile-muted">当前联赛全部批次 · 请在完整后台配置新拍卖</small>
    {!list.data.items.length && <p>暂无拍卖批次。</p>}
    {[...list.data.items].sort((a,b) => rank(a)-rank(b)).map(b => <button key={b.id} className="mw-row" onClick={() => choose(b)}>
      <span><strong>{b.name}</strong><small>{channel(b)} · {b.lotCount} 人</small></span><span>{labels[b.status]} →</span>
    </button>)}
  </section>;
}
function Auction({ api, summary, base, back, showPending }: { showPending: boolean; api: AdminApi; summary: Summary; base: string; back(): void }) {
  const [batch, setBatch] = useState<Batch>();
  const [notice, setNotice] = useState('');
  const [choice, choose] = useState<Choice>();
  const [failed, fail] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [pauseError, setPauseError] = useState('');
  const pauseKey = useRef<{ version: number; key: string } | null>(null);
  const pauseLock = useRef(false);
  const [pendingOnly, filter] = useState(showPending);
  const [revision, bump] = useState(0);
  const url = base + '/' + summary.id;
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const b = await api.request(url, { schema: PlayerAuctionBatchDetailSchema });
        if (!active) return;
        if (b.leagueId !== summary.leagueId || b.id !== summary.id || b.groupBindingId !== summary.groupBindingId || b.bidChannel !== summary.bidChannel) throw new Error('Unexpected auction');
        setBatch(b); fail(false);
        if (b.status === 'ACTIVE') timer = setTimeout(read, 5000);
      } catch { if (active) fail(true); }
    }
    if (!choice && !pausing) void read();
    return () => { active = false; clearTimeout(timer); };
  }, [api,url,revision,choice,summary,pausing]);
  const refresh = () => { fail(false); setBatch(undefined); bump(v => v + 1); };
  async function pause() {
    if (pauseLock.current || batch?.status !== 'ACTIVE') return;
    pauseLock.current = true; setPausing(true); setPauseError(''); setNotice('');
    if (pauseKey.current?.version !== batch.version) pauseKey.current = { version: batch.version, key: createKey() };
    try {
      await api.request(url + '/pause', { method: 'POST', body: { expectedVersion: batch.version },
        headers: { 'Idempotency-Key': pauseKey.current.key }, schema: PlayerAuctionBatchDetailSchema });
      setNotice('拍卖已暂停。'); refresh();
    } catch (error) { setPauseError(failure(error)); }
    finally { pauseLock.current = false; setPausing(false); }
  }
  const control = (action: Action, lot?: Lot) => <Button key={action} danger={action === 'VOID'||action === 'cancel'}
    disabled={failed || pausing} type={['start','resume','recover','CONFIRM','pause'].includes(action)?'primary':'default'}
    onClick={() => { setNotice(''); choose({ action, lot }); }}>{lot?.status === 'NO_BID' && action === 'CONFIRM' ? '审核流拍' : actions[action]}</Button>;
  const count = batch?.lots.filter(pending).length;
  const current = batch?.lots.find(l => l.id === batch.currentLotId);
  return <section className="mobile-card-list">
    <div className="mw-actions"><Button onClick={back}>← 批次列表</Button><Button onClick={refresh}>更新详情</Button></div>
    {failed && <Alert type="error" role="alert" title="读取失败，显示的可能是旧数据，请更新详情。" />}
    {pauseError && <Alert role="alert" type="error" title={pauseError}/>}
    {notice && <Alert role="status" type="success" title={notice}/>}
    {!batch && !failed && <p role="status">正在加载拍品…</p>}
    {batch && <>
      <article className="mobile-match-card mw-info">
        <div className="mobile-match-meta"><h3>{batch.name}</h3><span className="mobile-badge">{labels[batch.status]}</span></div>
        <span>{channel(summary)} · {batch.lots.length} 位球员</span>
        {current && <><strong>当前 · {current.playerName}</strong><span>{winner(current)}</span>
          {current.deadlineAt && <small>截止 {formatDateTime(current.deadlineAt)}（北京时间）</small>}</>}
        {batch.status === 'RECOVERY_REQUIRED' && <Alert type="warning" title="请先人工核对故障前后的群消息及出价。"/>}
        <div className="mw-actions">
          {batch.status === 'READY' && control('start')}
          {batch.status === 'ACTIVE' && <Button type="primary" disabled={failed} loading={pausing} onClick={() => void pause()}>暂停拍卖</Button>}
          {batch.status === 'PAUSED' && control('resume')}
          {batch.status === 'RECOVERY_REQUIRED' && control('recover')}
          {!['COMPLETED','CANCELLED','DRAFT'].includes(batch.status) && control('cancel')}
        </div>
      </article>
      <div className="mobile-segments">
        <button aria-pressed={!pendingOnly} onClick={() => filter(false)}>全部拍品</button>
        <button aria-pressed={pendingOnly} onClick={() => filter(true)}>待审核 {count}</button>
      </div>
      {pendingOnly && !count && <p>没有待审核的结果。</p>}
      {batch.lots.filter(l => !pendingOnly || pending(l)).map(l => <article key={l.id} className="mobile-match-card mw-info">
        <div className="mobile-match-meta"><h3>{l.displayOrder} · {l.playerName}</h3><span className="mobile-badge">{labels[l.status]}</span></div>
        <small>起拍 {l.startingPrice} · 加价 {l.minimumIncrement} · 当前价 {l.currentPrice ?? '—'}</small>
        <strong>{winner(l)}</strong>
        {l.bids.length > 0 && <details><summary>查看 {l.bids.length} 条出价</summary>
          {l.bids.slice().reverse().map(b => <p key={b.id}>{b.teamName ?? '未绑定'} · {b.bidderDisplayName ?? '未知用户'} · {b.amount} · {b.result === 'VALID'?'有效':b.rejectionReason ?? '无效'}<br/><small>{formatDateTime(b.submittedAt)}</small></p>)}
        </details>}
        {pending(l) && <div className="mw-actions">{control('CONFIRM',l)}{control('ADJUST',l)}{control('VOID',l)}</div>}
      </article>)}
      {choice && <AuctionAction api={api} url={url} batch={batch} choice={choice} group={channel(summary)}
        close={() => choose(undefined)} success={message => { choose(undefined); refresh(); setNotice(message); }}/>}
    </>}
  </section>;
}

const review = z.object({ lotId: z.string(), status: z.string(), review: z.unknown() });
export function AuctionAction({ api, url, batch, choice, group, close, success }: {
  api: AdminApi; url: string; batch: Batch; choice: Choice; group: string; close(): void; success(message: string): void;
}) {
  const { action, lot } = choice;
  const [reason, setReason] = useState('');
  const [price, setPrice] = useState(String(lot?.currentPrice ?? lot?.startingPrice ?? ''));
  const [teamId, setTeamId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const key = useMutationKey();
  const teams = useResource(useCallback(async () => action === 'ADJUST' ? activeTeams(api,batch.leagueId) : [], [action, api, batch.leagueId]));
  const team = teams.data?.find(t => t.id === teamId);
  const needsReason = ['cancel','recover','ADJUST','VOID'].includes(action);
  const body = { expectedVersion: lot?.version ?? batch.version, ...(needsReason ? { reason: reason.trim() } : {}),
    ...(lot ? { decision: action } : {}), ...(action === 'ADJUST' ? { reviewedPrice: Number(price), reviewedTeamId: teamId } : {}) };
  const valid = (!needsReason || reason.trim()) && (!lot || ReviewPlayerAuctionLotRequestSchema.safeParse(body).success)
    && (action !== 'ADJUST' || (!!team && /^\d+$/.test(price)));
  const title = action === 'CONFIRM' && lot?.status === 'NO_BID' ? '审核流拍' : actions[action];
  const tips = {
    start: '开始后将接受出价并启动倒计时。', pause: '暂停期间不接受新出价。', resume: '继续使用暂停时的剩余倒计时。',
    recover: '确认已核对群消息后，当前球员重新倒计时 30 秒。', cancel: '未结束的拍品将作废，已产生的待审核记录仍需处理。',
    CONFIRM: lot?.status === 'NO_BID' && !lot.nominationId ? '确认流拍，不扣款。' : '确认后办理入队和账目结算。',
    ADJUST: '按调整后的球队和价格办理入队及结算。', VOID: '作废本次结果，不办理入队或扣款。'
  };
  function edit() { key.reset(); setError(''); }
  async function save() {
    if (!valid || locked.current) return;
    locked.current = true; setBusy(true); setError('');
    try {
      const options = { method: 'POST', body, headers: { 'Idempotency-Key': key.current() } };
      if (lot) await api.request(`${url}/lots/${lot.id}/review`, { ...options, schema: review });
      else await api.request(`${url}/${action}`, { ...options, schema: PlayerAuctionBatchDetailSchema });
      success(title + '已完成。');
    } catch (e) { setError(e instanceof ApiError && errors[e.code] || failure(e)); }
    finally { locked.current = false; setBusy(false); }
  }
  return <Modal open title={title} footer={null} mask={{ closable: false }} className="mobile-modal" closable={!busy} onCancel={() => { if (!locked.current) close(); }}>
    <div className="mobile-editor">
      <div className="mobile-decision-preview"><strong>{batch.name}</strong><p>{group}</p>
        {lot && <p>{lot.playerName} · {winner(lot)}</p>}<p>{tips[action]}</p></div>
      {action === 'ADJUST' && <>
        <label>成交球队<select value={teamId} disabled={busy} onChange={e=>{setTeamId(e.target.value);edit();}}>
          <option value="">{teams.failed?'加载失败，请退出后重试':'选择现役球队'}</option>{teams.data?.map(t=><option key={t.id} value={t.id}>{t.teamNumber}号 · {t.name}</option>)}</select></label>
        <label>成交价（资金）<input inputMode="numeric" value={price} disabled={busy} onChange={e=>{setPrice(e.target.value);edit();}}/></label>
      </>}
      {needsReason && <label>操作原因<textarea maxLength={512} disabled={busy} value={reason} onChange={e=>{setReason(e.target.value);edit();}}/></label>}
      {error && <Alert role="alert" type="error" title={error}/>}
      <Button block type="primary" danger={action === 'cancel'||action === 'VOID'} disabled={!valid} loading={busy} onClick={() => void save()}>确认{title}</Button>
      <Button block disabled={busy} onClick={close}>返回</Button>
    </div>
  </Modal>;
}
