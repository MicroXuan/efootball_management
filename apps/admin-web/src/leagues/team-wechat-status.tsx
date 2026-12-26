import { Button, Modal, Space, Tag } from 'antd';
import { useEffect, useState } from 'react';
import { WechatTeamStatusSchema, type LeagueTeamSummary, type WechatTeamStatus } from '@efm/contracts';
import type { AdminApi } from '../lib/api';
import { WechatBotMembersPanel } from '../platform/wechat-bot-members-panel';

export function useTeamWechatStatus(api: AdminApi, leagueId: string, active: boolean) {
  const [status, setStatus] = useState<WechatTeamStatus>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [team, setTeam] = useState<LeagueTeamSummary>();
  const [deviceId, setDeviceId] = useState<string>();
  const refresh = () => setRevision(n => n + 1);
  useEffect(() => { setTeam(undefined); setStatus(undefined); }, [leagueId, active]);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setFailed(false);
    void (async () => {
      try {
        const result = await api.request(`/v1/admin/leagues/${leagueId}/wechat-bot/members/team-status`, { schema: WechatTeamStatusSchema });
        if (!cancelled) setStatus(result);
      } catch { if (!cancelled) { setStatus(undefined); setFailed(true); } }
    })();
    return () => { cancelled = true; };
  }, [api, leagueId, active, revision]);

  const devices = status?.devices ?? [];
  const selected = devices.find(d => d.id === deviceId);
  function badge(row: LeagueTeamSummary) {
    if (failed) return <Button type="link" size="small" onClick={refresh}>重试状态</Button>;
    if (!status) return '读取中';
    if (!devices.length) return <Tag>未启用</Tag>;
    const count = devices.filter(d => d.boundUserIds.includes(row.ownerUserId)).length;
    const full = count === devices.length;
    const label = full ? '已关联' : count ? `部分关联 ${count}/${devices.length}` : '未关联';
    return <Button type="text" size="small" aria-label={`${row.name} 微信机器人 ${label}`}
      onClick={() => { setTeam(row); setDeviceId(devices.length === 1 ? devices[0]?.id : undefined); }}>
      <Tag color={full ? 'success' : 'warning'}>{label} ›</Tag>
    </Button>;
  }

  const dialog = <Modal width={800} open={!!team} title={`${team?.name} · 微信机器人`} footer={null}
    onCancel={() => { setTeam(undefined); refresh(); }} destroyOnHidden>
    {team && <>
      <p>负责人 {team.ownerDisplayName ?? team.ownerAlias} · {team.ownerPublicUserNo}。同一机器人的所有群共用身份关联。</p>
      {failed && <Button onClick={refresh}>重试状态</Button>}
      {devices.map(device => <div key={device.id} style={{ marginBottom: 12 }}>
        <Space wrap>
          <strong>{device.name}</strong>
          {device.boundUserIds.includes(team.ownerUserId) ? <Tag color="success">已关联</Tag> : <Tag color="warning">未关联</Tag>}
          {status?.canManage && devices.length > 1 &&
            <Button type={device.id === deviceId ? 'primary' : 'default'} onClick={() => setDeviceId(device.id)}>查看成员</Button>}
        </Space>
        <div>{device.groups.join('、')}</div>
      </div>)}
      {status?.canManage && selected && <WechatBotMembersPanel key={selected.id} api={api}
        deviceId={selected.id} deviceName={selected.name} leagueId={leagueId} targetTeam={team} targetBound={selected.boundUserIds.includes(team.ownerUserId)} onChanged={refresh} />}
    </>}
  </Modal>;
  return { badge, dialog, refresh };
}
