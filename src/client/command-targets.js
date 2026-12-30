import { t, hostMessage } from './i18n.js';

const changed = () => new Error(t('执行目标已变化，请重新选择会话。'));
export const memberKey = item => item.tabKey || item.sessionId;
export const eligible = item => Boolean(item?.sessionId && item.terminalId && !item.blocked && !item.local);

// The roster is window-local. Never infer an identity from a translated label or a host ID.
export function targetKey(item) {
  return JSON.stringify([item.tabKey, item.sessionId, item.hostId, item.paneId, item.terminalId, item.epoch,
    item.label, item.detail, item.environmentKey, item.sensitive, item.blocked]);
}
export const groupKey = targets => JSON.stringify(targets.map(targetKey).sort());

export function selectedTargets(roster, selection, current) {
  if (selection.mode === 'current') return eligible(current) ? [current] : [];
  return roster.filter(item => eligible(item) &&
    (selection.mode === 'all' || selection.keys.includes(memberKey(item))));
}

export function validSnapshot(chosen, roster) {
  if (!chosen.length || chosen.length > 64) return false;
  const seen = new Set(), terminals = new Set();
  return chosen.every(target => {
    const matches = roster.filter(item => item.sessionId === target.sessionId);
    if (seen.has(target.sessionId) || terminals.has(target.terminalId) || matches.length !== 1 || !eligible(target) || !eligible(matches[0])) return false;
    seen.add(target.sessionId);
    terminals.add(target.terminalId);
    return targetKey(matches[0]) === targetKey(target);
  });
}

// Reserve each PTY before yielding: earlier keystrokes finish first, and subsequent
// keys wait for the same batch receipt. A rejected request cannot poison a writer.
export function queueCommand({ api, command, chosen, source, selection, appendReturn, guard, snapshot }) {
  const check = () => {
    const { roster, current, channels } = snapshot();
    if (!guard() || !eligible(current) || targetKey(current) !== targetKey(source) || !validSnapshot(chosen, roster)) throw changed();
    if (selection && groupKey(selectedTargets(roster, selection, current)) !== groupKey(chosen)) throw changed();
    return chosen.map(item => channels.get(item.terminalId));
  };
  const lanes = check();
  if (lanes.some(lane => !lane || lane.sending)) throw changed();
  const result = Promise.all(lanes.map(lane => lane.pendingWrite)).then(async () => {
    if (check().some((lane, index) => lane !== lanes[index])) throw changed();
    const targets = chosen.map(({ sessionId, terminalId }) => ({ sessionId, terminalId }));
    const body = { requestId:crypto.randomUUID(), command, appendReturn, targets, recordHistory:!source.sensitive && !chosen.some(item => item.sensitive) };
    let response;
    try {
      response = await api('/commands/send', { method:'POST', body });
    } catch (err) {
      if (err?.code && err?.rawMessage) throw err;
      throw new Error(t('未取得完整发送回执，请检查各终端后再操作。'));
    }
    const results = response?.results;
    if (!Array.isArray(results) || results.length !== chosen.length || results.some((item, i) =>
      typeof item?.ok !== 'boolean' || item.sessionId !== targets[i].sessionId || item.terminalId !== targets[i].terminalId)) {
      throw new Error(t('未取得完整发送回执，请检查各终端后再操作。'));
    }
    return { results:results.map((item, i) => ({ ...chosen[i], ok:item.ok, historyFailed:item.historyFailed,
      error:item.error && hostMessage(item.error) })) };
  });
  const release = () => { for (const lane of lanes) lane.sending = false; };
  const barrier = result.then(release, release);
  for (const lane of lanes) {
    // Invalidate any login-library lookup that started before this user input.
    lane.inputSequence = (lane.inputSequence || 0) + 1;
    lane.sending = true; lane.pendingWrite = barrier;
  }
  return result;
}
