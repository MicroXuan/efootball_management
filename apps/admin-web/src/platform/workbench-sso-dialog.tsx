import { Alert, Input, Modal, Space, Typography } from 'antd';
import { useRef, useState } from 'react';
import { z } from 'zod';
import type { AdminAccountSummary } from '@efm/contracts';
import { ApiError, type AdminApi } from '../lib/api';
import { useMutationKey } from '../lib/mutation-key';

type Props = { account: AdminAccountSummary; api: AdminApi; close(): void; reload(): Promise<unknown> };

export function WorkbenchSsoDialog({ account, api, close, reload }: Props) {
  const user = account.workbenchUser!;
  const enabled = !account.workbenchSso;
  const action = enabled ? '开通' : '关闭';
  const [password, setPassword] = useState('');
  const [error, report] = useState('');
  const [saving, save] = useState(false);
  const [stale, setStale] = useState(false);
  const key = useMutationKey();
  const lock = useRef(false);
  async function submit() {
    if (lock.current || stale || (enabled && !password)) return;
    lock.current = true;
    save(true);
    report('');
    try {
      await api.request('/v1/admin/accounts/' + account.id + '/workbench-sso', {
        method: 'PATCH', headers: { 'Idempotency-Key': key.current() },
        body: { expectedVersion: account.version, userId: user.id, enabled, ...(enabled ? { password } : {}) },
        schema: z.object({ enabled: z.literal(enabled) })
      });
      close();
      await reload();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setStale(true);
        report('关联或联赛权限已变更，请关闭后重新核对。');
        await reload();
      } else if (e instanceof ApiError && e.code === 'ADMIN_CREDENTIALS_INVALID') {
        report('当前平台管理员密码有误或账号已锁定。');
      } else report('操作未完成，请检查网络和账号状态。');
    } finally {
      setPassword('');
      lock.current = false;
      save(false);
    }
  }
  return <Modal open title={action + '工作台免登录'} confirmLoading={saving}
    onCancel={() => !saving && close()} onOk={() => void submit()} okText={'确认' + action}
    cancelText="取消" okButtonProps={{ disabled: stale || (enabled && !password) }}>
    <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
      <Typography.Text>后台账号　{account.displayName}（{account.username}）</Typography.Text>
      <Typography.Text>小程序用户　{user.displayName} · <strong>{user.publicUserNo}</strong></Typography.Text>
      <Alert type={enabled ? 'warning' : 'info'} showIcon title={enabled ? '请核对小程序用户编号' : '已打开的免登录会话将失效'}
        description={enabled ? '该微信用户首次点击即可处理此账号有权管理的比分、转会和拍卖。账号管理仍需单独登录后台。'
          : '保留小程序入口。下次进入需使用后台账号登录。'}/>
      {enabled && <div>
        <label htmlFor="sso-admin-proof">请输入你当前登录的平台管理员密码</label>
        <Input.Password id="sso-admin-proof" autoComplete="current-password" value={password}
          onChange={event => setPassword(event.target.value)} disabled={saving || stale} onPressEnter={() => void submit()} />
      </div>}
      {error && <Alert role="alert" type="error" title={error}/>}
    </Space>
  </Modal>;
}
