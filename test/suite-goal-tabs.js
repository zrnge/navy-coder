// /goal in the background: a goal works in its own chat tab so the chat you
// typed it in stays free; the goal bar follows it from any tab; a card it
// raises while you are elsewhere is not lost; and a goal the window closed
// on is offered back after a restart.

const { fs, path, check, makeContext, sharedMock } = require('./harness.js');

async function goalTabsSuite() {
  console.log('\n/goal in its own tab, and across restarts:');
  const os = require('os');
  const { ctrl } = sharedMock();
  const savedResume = ctrl.config.goalResumeOnStartup;
  let tmp;
  try {
    const { NavyCoderViewProvider, sessionContext } = require('../src/extension.js');
    const { newGoal, restoreGoal, serializeGoal } = require('../src/goal.js');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'navy-goaltabs-'));
    const provider = new NavyCoderViewProvider(makeContext(tmp));
    provider.projectRoot = tmp;
    const posted = [];
    await provider.resolveWebviewView({
      webview: {
        postMessage: (m) => { posted.push(m); return Promise.resolve(true); },
        asWebviewUri: (u) => u, cspSource: 'test-csp', onDidReceiveMessage: () => ({ dispose() {} }),
      },
      onDidDispose: () => {}, onDidChangeVisibility: () => {},
    });
    const chatId = provider.activeSessionId;

    // The engine is what earlier suites test; here only where it runs.
    const engineCalls = [];
    const realEngine = provider._runGoalHere.bind(provider);
    provider._runGoalHere = async function (raw) {
      const where = sessionContext.getStore();
      engineCalls.push({ raw, where });
      if (!/^(resume|clear|status)/.test(raw)) this._session.goal = newGoal(raw);
      if (raw === 'clear') this._session.goal = null;
      return undefined;
    };

    await provider.runGoal('all tests pass');
    const goalId = engineCalls[0]?.where;
    check('start: the goal runs in a new tab, not the chat it was typed in', Boolean(goalId) && goalId !== chatId);
    check('start: ...a tab of the same project', provider.sessions.get(goalId)?.projectRoot === provider.sessions.get(chatId)?.projectRoot);
    check('start: you stay in your chat, and it is free', provider.activeSessionId === chatId && !provider.sessions.get(chatId).isBusy);
    check('start: your chat has no goal of its own', !provider.sessions.get(chatId).goal);
    const bar = posted.filter(m => m.type === 'goalUpdate' && m.sessionId === chatId).pop();
    check('start: the goal bar in your chat shows the goal, with the tab to open',
      bar?.goal?.text === 'all tests pass' && bar.goal.elsewhere === true && bar.goal.sessionId === goalId, JSON.stringify(bar));
    check('start: the tab strip learns of the new tab', posted.some(m => m.type === 'sessionList' && m.sessions.some(s => s.id === goalId)));

    posted.length = 0;
    await provider.runGoal('');
    check('status: answered in your chat, about the goal in its tab',
      posted.some(m => m.type === 'systemNotice' && m.sessionId === chatId && /all tests pass/.test(m.text)));

    engineCalls.length = 0;
    await provider.runGoal('resume');
    check('resume: runs in the goal\'s tab', engineCalls[0]?.raw === 'resume' && engineCalls[0]?.where === goalId);

    await provider.runGoal('a different goal');
    const secondId = engineCalls[engineCalls.length - 1]?.where;
    check('replace: a new goal gets its own tab and the old goal is cleared',
      secondId && secondId !== goalId && !provider.sessions.get(goalId).goal && provider.sessions.get(secondId).goal?.text === 'a different goal');

    await provider.runGoal('clear');
    check('clear: from your chat, the goal in its tab is cleared', !provider.sessions.get(secondId).goal);
    provider._runGoalHere = realEngine;

    // ── A card raised in a tab you are not looking at is not lost.
    const bgId = provider._addBackgroundSession(tmp);
    ctrl.shownInfoCalls = [];
    sessionContext.run(bgId, () => {
      provider.pendingCommandApprovals.set('card-1', { resolve: () => {} });
      provider.view.webview.postMessage({ type: 'pendingCommand', id: 'card-1', command: 'npm test' });
    });
    check('cards: you are told a chat in another tab is waiting', ctrl.shownInfoCalls.some(c => /waiting/.test(c.msg)));
    posted.length = 0;
    await provider.switchSessionTab(bgId);
    check('cards: opening that tab draws the waiting card again',
      posted.some(m => m.type === 'pendingCommand' && m.id === 'card-1' && m.replay === true && m.sessionId === bgId));
    sessionContext.run(bgId, () => provider.resolveCommandApproval('card-1', false));
    await provider.switchSessionTab(chatId);
    posted.length = 0;
    await provider.switchSessionTab(bgId);
    check('cards: an answered card is not drawn again', !posted.some(m => m.type === 'pendingCommand' && m.id === 'card-1'));
    await provider.switchSessionTab(chatId);

    // ── After a restart.
    const saved = serializeGoal({ ...newGoal('ship the release'), status: 'active' });
    const back = restoreGoal(saved);
    check('restart: a goal cut off mid-work comes back paused and marked interrupted', back.status === 'paused' && back.interrupted === true);
    check('restart: ...and stays marked through another save', restoreGoal(serializeGoal(back)).interrupted === true);
    check('restart: a paused goal that was not cut off is not marked', !restoreGoal(serializeGoal({ ...newGoal('x'), status: 'paused' })).interrupted);

    const resumed = [];
    provider._runGoalHere = async function (raw) { resumed.push({ raw, where: sessionContext.getStore() }); };
    const restoredId = provider._addBackgroundSession(tmp);
    provider.sessions.get(restoredId).goal = restoreGoal(saved);
    ctrl.config.goalResumeOnStartup = 'never';
    provider._offerInterruptedGoals(tmp);
    check('restart: "never" leaves it paused', resumed.length === 0);
    ctrl.config.goalResumeOnStartup = 'ask';
    ctrl.shownInfoCalls = [];
    ctrl.nextInfo = 'Resume';
    provider._offerInterruptedGoals(tmp);
    await new Promise(r => setImmediate(r));
    // The mock reads the first button as `options`; the buttons are all of it.
    check('restart: "ask" offers it back', ctrl.shownInfoCalls.some(c => /window closed/.test(c.msg) && [c.options, ...c.items].includes('Resume')));
    check('restart: ...and Resume resumes it in its own tab', resumed.some(r => r.raw === 'resume' && r.where === restoredId));
    resumed.length = 0;
    provider._offerInterruptedGoals(tmp);
    check('restart: it is offered once, not on every load', resumed.length === 0);
    const autoId = provider._addBackgroundSession(tmp);
    provider.sessions.get(autoId).goal = restoreGoal(saved);
    ctrl.config.goalResumeOnStartup = 'auto';
    provider._offerInterruptedGoals(tmp);
    check('restart: "auto" resumes it without asking', resumed.some(r => r.raw === 'resume' && r.where === autoId));
    provider._runGoalHere = realEngine;
  } finally {
    ctrl.config.goalResumeOnStartup = savedResume;
    ctrl.nextInfo = undefined;
    try { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { goalTabsSuite };
