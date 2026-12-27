import { Alert, Button, Input, Modal, Space, Typography } from 'antd';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { WorkbenchUsersSchema, type AdminAccountSummary } from '@efm/contracts';
import { ApiError, type AdminApi } from '../lib/api';
import { useMutationKey } from '../lib/mutation-key';

type User = z.infer<typeof WorkbenchUsersSchema>['items'][number];
type Props = { api: AdminApi; account: AdminAccountSummary; close: () => void; reload: () => Promise<unknown> };
const describe = (user: User) => user.displayName + ' · ' + user.publicUserNo;

export function WorkbenchLinkDialog({ api, account, close, reload }: Props) {
  const current = account.workbenchUser;
  const [q, setQuery] = useState('');
  const [results, setResults] = useState<User[]>();
  const [selected, select] = useState<User>();
  const [finding, search] = useState(false);
  const [saving, save] = useState(false);
  const [error, report] = useState('');
  const [conflict, setConflict] = useState(false);
  const lock = useRef(false);
  const key = useMutationKey();
  async function find() {
    if (!q.trim() || finding || saving) return;
    search(true); report(''); setResults(undefined); select(undefined); key.reset();
    try {
      const page = await api.request('/v1/admin/accounts/workbench-users?q=' + encodeURIComponent(q.trim()), { schema: WorkbenchUsersSchema });
      setResults(page.items);
    } catch (e) {
      report(e instanceof ApiError && e.status === 429 ? '查找过于频繁，请稍后重试。' : '用户查找失败，请重试。');
    } finally { search(false); }
  }
  async function submit() {
    if ((!current && !selected) || lock.current || conflict) return;
    lock.current = true; save(true); report('');
    try {
      await api.request(`/v1/admin/accounts/${account.id}/workbench-user`, {
        method: 'PATCH', headers: { 'Idempotency-Key': key.current() },
        body: { expectedVersion: account.version, userId: current ? null : selected!.id }, schema: z.object({ linked: z.boolean() })
      });
      close(); await reload();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'WORKBENCH_USER_TAKEN') {
        report('该用户已有其他关联，请先核对原账号并解除关联。');
      } else if (e instanceof ApiError && e.code === 'VERSION_CONFLICT') {
        setConflict(true); report('管理员信息已变更，已刷新列表，请关闭后重新操作。'); await reload();
      } else report('保存失败，请核对账号与小程序用户状态后重试。');
    } finally { save(false); lock.current = false; }
  }
  return <Modal open title={(current ? '解除小程序关联' : '关联小程序用户') + ' · ' + account.displayName}
    closable={!saving} mask={{ closable: false }} keyboard={!saving} onCancel={close}
    cancelButtonProps={{ disabled: saving }} onOk={() => void submit()} confirmLoading={saving}
    okText={current ? '确认解除' : '确认关联'} cancelText="取消"
    okButtonProps={{ disabled: conflict || (!current && !selected), danger: !!current }}>
    <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
      <Typography.Text>管理员账号　{account.username}</Typography.Text>
      {current ? <>
        <strong>{describe(current)}</strong>
        <p>解除后，该用户刷新「我的」将不再看到管理工作台。工作台免登录同步失效，原后台密码登录和联赛权限保留。</p>
      </> : <>
        <Input.Search aria-label="用户编号或昵称" placeholder="六位用户编号或昵称" enterButton="查找" value={q}
          maxLength={32} disabled={finding || saving || conflict} loading={finding} onSearch={() => void find()}
          onChange={e => { setQuery(e.target.value); setResults(undefined); select(undefined); report(''); key.reset(); }}/>
        {results && (results.length ? <Space orientation="vertical" style={{ width: '100%' }}>
          {results.map(user => <Button key={user.id} block disabled={saving || conflict}
            aria-pressed={selected?.id === user.id} type={selected?.id === user.id ? 'primary' : 'default'}
            style={{ height: 'auto', minHeight: 38, whiteSpace: 'normal', overflowWrap: 'anywhere' }}
            onClick={() => { select(user); key.reset(); report(''); }}>{describe(user)}</Button>)}
          {results.length === 10 && <small>最多显示 10 人，请用用户编号精确查找。</small>}
        </Space> : <p>未找到可用用户，请核对「我的」页面中的用户编号。</p>)}
        <Alert type="info" title={selected ? '将关联 ' + describe(selected) : '请核对用户编号，避免同名误选'}
          description="仅向有有效管理权限的账号显示小程序入口。关联不会开通免登录或新增联赛权限。"/>
      </>}
      {!!error && <Alert role="alert" type="error" title={error}/>}
    </Space>
  </Modal>;
}
