import { Alert, Button, Checkbox, Modal, Space, Tag } from 'antd';
import { useState } from 'react';
import type { AdminWechatMember, WechatTeamCandidate } from '@efm/contracts';

function describe(team: WechatTeamCandidate) {
  return `${team.userName} · ${team.publicUserNo ?? '无编号'} ｜ ${team.leagueName} / ${team.teamName}（${team.ownerAlias}）`;
}

export function useWechatSuggestions(items: AdminWechatMember[]) {
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [review, setReview] = useState(false);
  const options = items.flatMap(member => member.binding ? [] :
    (member.suggestions ?? []).map(team => ({ member, team })));
  const selected = options.filter(({ member, team }) => choices[member.id] === team.teamId);
  const unique = options.filter(({ member, team }) => member.suggestions?.length === 1 &&
    !options.some(other => other.member.id !== member.id &&
      (other.member.wechatContactId === member.wechatContactId || other.team.userId === team.userId)));

  function renderOptions(member: AdminWechatMember) {
    if (member.binding || !member.suggestions?.length) return null;
    return <div className="wechat-suggestions">
      {member.suggestions.length > 1 && <Tag color="warning">多个候选，请逐一核对</Tag>}
      {member.suggestions.map(team => {
        const blocked = selected.some(other => other.member.id !== member.id &&
          (other.team.userId === team.userId || other.member.wechatContactId === member.wechatContactId));
        return <Checkbox key={team.teamId} disabled={blocked} checked={choices[member.id] === team.teamId}
          onChange={event => setChoices({ ...choices, [member.id]: event.target.checked ? team.teamId : '' })}>
          {describe(team)} <Tag>{team.reasons.join('、')}</Tag>{blocked && '该微信或用户已选'}
        </Checkbox>;
      })}
    </div>;
  }

  function actions(device: string, open: () => void, submit: () => void, saving: boolean, error: string) {
    if (!options.length) return null;
    return <div className="wechat-suggestions">
      <span>本页推荐仅供核对。重复候选和同名成员需手动选择，翻页将清空选择。</span>
      <Space wrap>
        <Button disabled={!unique.length} onClick={() => setChoices(Object.fromEntries(unique.map(({ member, team }) => [member.id, team.teamId])))}>
          仅选本页唯一匹配（{unique.length}）
        </Button>
        <Button disabled={!selected.length} onClick={() => setChoices({})}>清空选择</Button>
        <Button type="primary" disabled={!selected.length} onClick={() => { open(); setReview(true); }}>批量关联（{selected.length}）</Button>
      </Space>
      <Modal title="核对批量关联" open={review} okText="确认批量关联" cancelText="取消" confirmLoading={saving}
        onCancel={() => { if (!saving) setReview(false); }} onOk={submit}>
        <Alert type="warning" title={`关联对「${device}」服务的所有群生效。请确认每一项，任一冲突将取消整批关联。`} />
        <div style={{ maxHeight: '50vh', overflow: 'auto', overflowWrap: 'anywhere' }}>
          {selected.map(({ member, team }) => <p key={member.id}>
            <strong>{member.displayName}</strong> · {member.groupName} · {member.wechatContactId}<br />
            → {describe(team)}<br />{team.reasons.join('、')}
          </p>)}
        </div>
        {error && <Alert role="alert" type="error" title={error} />}
      </Modal>
    </div>;
  }
  return { actions, renderOptions, reset: () => { setChoices({}); setReview(false); },
    payload: selected.map(({ member, team }) => ({
      observedMemberId: member.id, teamId: team.teamId, userId: team.userId, expectedDisplayName: member.displayName
    })) };
}
