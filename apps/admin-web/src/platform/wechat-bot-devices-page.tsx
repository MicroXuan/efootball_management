import { deviceHealth } from './wechat-device-health';
import { WechatBotAdminsPanel } from './wechat-bot-admins-panel';
import { WechatBotMembersPanel } from './wechat-bot-members-panel';
import {
  AdminWechatBotDeviceListSchema,
  UpdateWechatBotDeviceStatusRequestSchema,
  WechatBotDeviceCredentialResponseSchema,
  type AdminWechatBotDevice,
} from '@efm/contracts';
import { Alert, Button, Card, Input, Modal, Space, Spin, Tag, Typography } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { adminApi, type AdminApi } from '../lib/api';
import { formatDateTime } from '../lib/date-time';
import { PaginatedRecords } from '../components/paginated-records';

const loginLabels = {
  LOGGED_IN: { text: '微信已登录', color: 'success' },
  LOGGED_OUT: { text: '离线', color: 'error' },
  UNKNOWN: { text: '状态未知', color: 'default' },
} as const;

export function WechatBotDevicesPage({ api = adminApi }: { api?: AdminApi }) {
  const [devices, setDevices] = useState<AdminWechatBotDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [memberDevice, setMemberDevice] = useState<AdminWechatBotDevice | null>(null);
  const [adminDevice, setAdminDevice] = useState<AdminWechatBotDevice | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [credential, setCredential] = useState<{ deviceName: string; token: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const response = await api.request('/v1/admin/wechat-bot/devices', {
        schema: AdminWechatBotDeviceListSchema,
      });
      setDevices(response.items);
    } catch {
      setDevices([]);
      setError('设备状态加载失败，请稍后重试');
    }
  }, [api]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { void load(); }, 10_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const createDevice = async () => {
    const trimmed = name.trim();
    if (!trimmed || busyId) return;
    setBusyId('create');
    setError(null);
    try {
      const response = await api.request('/v1/admin/wechat-bot/devices', {
        method: 'POST',
        schema: WechatBotDeviceCredentialResponseSchema,
        body: { name: trimmed },
      });
      setDevices((current) => [response.device, ...(current ?? [])]);
      setCreateOpen(false);
      setName('');
      setCredential({ deviceName: response.device.name, token: response.token });
    } catch {
      setError('设备创建失败，请稍后重试');
    } finally {
      setBusyId(null);
    }
  };

  const rotateToken = async (device: AdminWechatBotDevice) => {
    if (busyId) return;
    setBusyId(device.id);
    setError(null);
    try {
      const response = await api.request(`/v1/admin/wechat-bot/devices/${device.id}/token/rotate`, {
        method: 'POST',
        schema: WechatBotDeviceCredentialResponseSchema,
      });
      setDevices((current) => current?.map((item) => item.id === device.id ? response.device : item) ?? []);
      setCredential({ deviceName: response.device.name, token: response.token });
    } catch {
      setError('令牌轮换失败，原令牌仍可继续使用');
    } finally {
      setBusyId(null);
    }
  };

  const updateStatus = async (device: AdminWechatBotDevice) => {
    if (busyId) return;
    const status = device.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE';
    setBusyId(device.id);
    setError(null);
    try {
      const next = await api.request(`/v1/admin/wechat-bot/devices/${device.id}/status`, {
        method: 'PATCH',
        schema: AdminWechatBotDeviceListSchema.shape.items.element,
        body: UpdateWechatBotDeviceStatusRequestSchema.parse({
          status,
          ...(status === 'DISABLED' ? { reason: '平台管理员手动停用' } : {}),
        }),
      });
      setDevices((current) => current?.map((item) => item.id === device.id ? next : item) ?? []);
      setNotice(status === 'ACTIVE' ? '设备已启用' : '设备已停用');
    } catch {
      setError('设备状态更新失败，请稍后重试');
    } finally {
      setBusyId(null);
    }
  };

  const resetCircuit = async (device: AdminWechatBotDevice) => {
    if (busyId) return;
    setBusyId(device.id);
    setError(null);
    try {
      const next = await api.request(`/v1/admin/wechat-bot/devices/${device.id}/circuit/reset`, {
        method: 'POST',
        schema: AdminWechatBotDeviceListSchema.shape.items.element,
      });
      setDevices((current) => current?.map((item) => item.id === device.id ? next : item) ?? []);
      setNotice('熔断已复位，设备可恢复发送');
    } catch {
      setError('熔断复位失败，请先检查机器人登录状态');
    } finally {
      setBusyId(null);
    }
  };

  return <div className="page-stack wechat-device-page">
    <header className="workspace-page-title wechat-page-heading">
      <div>
        <span className="section-kicker">平台管理 · 微信桥接</span>
        <h1>群机器人</h1>
        <p>Windows 与 Agent WeChat 分别使用独立设备和微信号。一个 Agent 微信号可服务体验和正式环境，请在两边分别创建设备，分配不同的群。令牌仅在创建或轮换时展示一次。</p>
      </div>
      <Button type="primary" onClick={() => setCreateOpen(true)}>创建设备</Button>
    </header>
    {error ? <Alert role="alert" type="error" showIcon title={error} /> : null}
    {notice ? <Alert role="status" type="success" showIcon title={notice} closable onClose={() => setNotice(null)} /> : null}
    {devices === null ? <div className="loading-block"><Spin /><span>正在读取设备状态…</span></div> : null}
    {devices?.length === 0 && !error ? <Card className="wechat-empty-card">
      <span className="wechat-empty-card__index">BOT / 00</span>
      <h2>还没有机器人设备</h2>
      <p>创建设备后，在对应的机器人主机上保存一次性令牌并启动桥接程序。</p>
      <Button type="primary" onClick={() => setCreateOpen(true)}>创建第一台设备</Button>
    </Card> : null}
    {devices?.length ? <PaginatedRecords items={devices} label="机器人设备分页" render={(pageItems, offset) => <div className="wechat-device-grid">{pageItems.map((device, index) => {
      const login = loginLabels[device.loginStatus];
      const state = deviceHealth(device);
      const healthy = state.healthy;
      return <Card key={device.id} className={`wechat-device-card${healthy ? ' is-healthy' : ''}`}>
        <div className="wechat-device-card__top">
          <span>BOT / {String(offset + index + 1).padStart(2, '0')}</span>
          <Space size={6} wrap>
            {device.status === 'DISABLED' ? <Tag>已停用</Tag> : null}
            <Tag color={login.color}>{login.text}</Tag>
            <Tag color={healthy ? "success" : "warning"}>{state.text}</Tag>
            {device.circuitStatus === 'OPEN' ? <Tag color="error">熔断已开启</Tag> : <Tag color="success">未熔断</Tag>}
          </Space>
        </div>
        <h2>{device.name}</h2>
        <p style={{ overflowWrap: 'anywhere' }}>设备 ID：<Typography.Text copyable={{ text: device.id }}>{device.id}</Typography.Text></p>
        <Space wrap><Button onClick={() => setMemberDevice(device)}>管理群成员</Button><Button onClick={() => setAdminDevice(device)}>私聊管理员</Button></Space>
        <div className={`wechat-device-signal${healthy ? ' is-active' : ''}${device.circuitStatus === 'OPEN' ? ' is-open' : ''}`} aria-label={healthy ? '设备信号正常' : '设备信号异常'}>
          {Array.from({ length: 12 }, (_, signalIndex) => <i key={signalIndex} />)}
        </div>
        <dl className="wechat-device-metrics">
          <div><dt>最后心跳</dt><dd>{device.lastHeartbeatAt ? formatDateTime(device.lastHeartbeatAt) : '尚未收到'}</dd></div>
          <div><dt>接入方式</dt><dd>{device.wechatVersion?.startsWith('agent-wechat/') ? 'Agent WeChat' : device.wechatVersion ? 'Windows' : '未上报'}</dd></div>
          <div><dt>客户端版本</dt><dd>{device.wechatVersion?.replace(/^agent-wechat\//, '') ?? '未上报'}</dd></div>
          <div><dt>本地待发送 / 待确认</dt><dd>{device.outboundQueueDepth} 条</dd></div>
          <div><dt>最近接收检查成功</dt><dd>{device.receiverHealth?.lastSuccessAt ? formatDateTime(device.receiverHealth.lastSuccessAt) : "尚未上报"}</dd></div>
          <div><dt>接收异常码</dt><dd>{device.receiverHealth?.errorCode ?? "无"}</dd></div>
          <div><dt>熔断原因</dt><dd>{device.circuitReason ?? '无'}</dd></div>
        </dl>
        <div className="wechat-device-card__actions">
          <Button loading={busyId === device.id} onClick={() => void rotateToken(device)}>轮换令牌</Button>
          {device.circuitStatus === 'OPEN' ? <Button loading={busyId === device.id} onClick={() => void resetCircuit(device)}>复位熔断</Button> : null}
          <Button danger={device.status === 'ACTIVE'} loading={busyId === device.id} onClick={() => void updateStatus(device)}>
            {device.status === 'ACTIVE' ? '停用设备' : '启用设备'}
          </Button>
        </div>
      </Card>;
    })}</div>} /> : null}
    <Modal title={`${adminDevice?.name ?? ''} · 私聊管理员`} open={!!adminDevice} width={720} footer={null} onCancel={() => setAdminDevice(null)} destroyOnHidden>
      {adminDevice ? <WechatBotAdminsPanel key={adminDevice.id} deviceId={adminDevice.id} api={api} /> : null}
    </Modal>
    <Modal title={`${memberDevice?.name ?? ''} · 群成员`} open={!!memberDevice} width={920} footer={null} onCancel={() => setMemberDevice(null)} destroyOnHidden>
      {memberDevice ? <WechatBotMembersPanel key={memberDevice.id} deviceId={memberDevice.id} deviceName={memberDevice.name} api={api} /> : null}
    </Modal>
    <Modal
      title="创建机器人设备"
      open={createOpen}
      okText="确认创建"
      cancelText="取消"
      confirmLoading={busyId === 'create'}
      okButtonProps={{ disabled: !name.trim() }}
      onOk={() => void createDevice()}
      onCancel={() => { if (!busyId) { setCreateOpen(false); setName(''); } }}
    >
      <label className="wechat-field-label" htmlFor="wechat-device-name">设备名称</label>
      <Input id="wechat-device-name" value={name} maxLength={128} placeholder="例如：联赛机器人 A" onChange={(event) => setName(event.target.value)} />
      <p className="wechat-modal-note">创建后请将令牌配置到对应的桥接程序。请勿跨设备复用。</p>
    </Modal>
    <Modal
      title="保存设备令牌"
      open={credential !== null}
      footer={<Button type="primary" onClick={() => setCredential(null)}>我已安全保存</Button>}
      closable={false}
      mask={{ closable: false }}
    >
      <Alert type="warning" showIcon title="关闭后无法再次查看" description="请仅保存在对应机器人主机的环境变量中，不要发送到微信群。" />
      <div className="wechat-credential" aria-label={`${credential?.deviceName ?? ''} 的设备令牌`}><code>{credential?.token}</code></div>
    </Modal>
  </div>;
}
