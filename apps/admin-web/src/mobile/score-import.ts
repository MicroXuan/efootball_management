import type { CompetitionParticipantSummary } from '@efm/contracts';
import { canDecideAdvancement, teamName, type Fixture } from './mobile-data';

export const pending = ({ competition, match }: Fixture) =>
  ['IN_PROGRESS', 'COMPLETED'].includes(competition.status) && !match.advancement && !match.officialResult
  && (!match.status || ['SCHEDULED', 'AWAITING_RESULT'].includes(match.status))
  && ![match.homeParticipant, match.awayParticipant].some(t => t.teamLifecycleStatus === 'ARCHIVED');

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const aliases = (team: CompetitionParticipantSummary) => new Set(
  [team.teamName, team.teamShortName, team.displayName, teamName(team), team.teamNumber != null ? team.teamNumber + '号' : '']
    .filter((name): name is string => !!name?.trim()).map(normalize)
);
type Choice = { fixture: Fixture; home: string; away: string; reversed: boolean };
export type ImportIssue = { line: string; message: string; choices: Choice[] };
const timestamp = /^(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+)?(?:上午|下午|晚上)?\d{1,2}:\d{2}(?::\d{2})?$/;

function indexFixtures(list: Fixture[]) {
  return list.map(fixture => ({
    fixture, home: aliases(fixture.match.homeParticipant), away: aliases(fixture.match.awayParticipant)
  }));
}

function candidates(raw: string, index: ReturnType<typeof indexFixtures>) {
  const line = raw.normalize('NFKC').trim().replace(/[。!！]+$/, '');
  if (line.length > 300 || /[\r\n]/.test(line)) return [];
  // Strip only recognizable chat headers. Never infer a team by substring or fuzzy similarity.
  const clean = line.replace(/^(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+)?[\[【]?(?:上午|下午|晚上)?\d{1,2}:\d{2}(?::\d{2})?[\]】]?\s+/, '');
  const body = clean.replace(/^[^:]{1,50}\s+\d{1,2}:\d{2}(?::\d{2})?\s+(?=.*\d\s*[:比\-–—]\s*\d)/, '')
    .replace(/^[^:]{1,48}:\s*(?=.*\d\s*[:比\-–—]\s*\d)/, '')
    .replace(/^(?:报分|比分)\s*/, '').trim();
  const round = /^第\s*(\d+)\s*轮\s*/.exec(body);
  const input = body.slice(round?.[0].length ?? 0);
  const parts = /^(.+?)\s*(\d{1,2})\s*[:比\-–—]\s*(\d{1,2})\s*(.+)$/.exec(input);
  if (!parts) return [];
  const [,left,a,b,right] = parts;
  const x = normalize(left), y = normalize(right);
  const out: Choice[] = [];
  for (const { fixture, home, away } of index) {
    if (round && fixture.match.roundNumber !== Number(round[1])) continue;
    if (home.has(x) && away.has(y)) out.push({ fixture, home: String(+a), away: String(+b), reversed: false });
    if (home.has(y) && away.has(x)) out.push({ fixture, home: String(+b), away: String(+a), reversed: true });
  }
  return out;
}

function rejection({ fixture, home, away }: Choice) {
  const { match } = fixture;
  if (match.officialResult) return `已有赛果 ${match.officialResult.homeScore} : ${match.officialResult.awayScore}，请从赛程修正。`;
  if (match.advancement) return '已裁定晋级，请从赛程核对。';
  if (!pending(fixture)) return '已在确认或争议流程中，或当前不可录分。';
  if (canDecideAdvancement(fixture) && home === away) return '淘汰赛需要分出胜负，请核对比分。';
  return '';
}

function parseLine(line: string, index: ReturnType<typeof indexFixtures>) {
  const found = candidates(line, index);
  if (!found.length) return { error: '未找到对阵，请检查队名和比分。', choices: [] };
  if (found.length > 1) return { error: '匹配到多场比赛或同名球队，请指定场次。', choices: found.filter(c => !rejection(c)) };
  const error = rejection(found[0]);
  return error ? { error, choices: [] } : found[0];
}

export function parseFixtureScore(text: string, list: Fixture[]) {
  return parseLine(text, indexFixtures(list));
}

export function parseScoreBatch(text: string, list: Fixture[]) {
  const index = indexFixtures(list);
  const issues: ImportIssue[] = [];
  const grouped = new Map<string, { line: string; choices: Choice[] }>();
  let duplicates = 0;
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line || timestamp.test(line.normalize('NFKC')) || /^[^：:]{1,48}[:：]$/.test(line)) continue;
    const result = parseLine(line, index);
    if ('error' in result) {
      issues.push({ line, message: result.error, choices: result.choices });
      continue;
    }
    const id = result.fixture.match.id;
    const group = grouped.get(id);
    if (!group) grouped.set(id, { line, choices: [result] });
    else if (group.choices.some(c => c.home === result.home && c.away === result.away)) duplicates++;
    else { group.line += ' / ' + line; group.choices.push(result); }
  }
  const ready: Choice[] = [];
  for (const group of grouped.values()) {
    if (group.choices.length === 1) ready.push(group.choices[0]);
    else issues.push({ ...group, message: '同一场存在不同比分，请核对后选择。' });
  }
  return { ready, issues, duplicates };
}
