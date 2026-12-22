// Navy Coder test suite — run with `npm test`.
// No framework: each suite asserts and pushes failures; exit 1 if any fail.
//
// This file is the running ORDER and nothing else. The assertions live in
// test/suite-*.js, the shared machinery in test/harness.js. It was one 495KB
// file with 54 suites in it, which is the same problem src/extension.js has
// and just as hard to review.
//
// Order is load-bearing in one respect: sharedMock hands every suite the same
// mock instance and resets it between them, so a suite that leaves state
// behind is felt by whichever runs next. Keep new suites at the end unless
// there is a reason not to.

const { uninstallVscodeMock, report } = require('./harness.js');

// A suite that awaits something nothing will ever settle - a command waiting on
// an approval nobody gives, say - leaves Node with no work, and Node then
// exits with code 0 mid-run, without the report. That reads as a pass. Any
// exit before the report is a failure, and says where the run got to.
let reported = false;
process.on('exit', () => {
  if (reported) return;
  console.error('\nTEST RUN ENDED EARLY: the process exited before the suites finished - one of them is waiting on something that never settles (see the last suite printed above).');
  process.exitCode = 1;
});
const { pureSuites } = require('./suite-pure.js');
const { undoRedoSuite, missingPathHintSuite, syntaxCheckSuite, cardRecordSuite, rewindSuite } = require('./suite-files.js');
const { retrievalSuite, semanticSearchSuite, retrievalUpgradesSuite, embedIndexSuite, contextBudgetSuite, contextBudgetLearningSuite } = require('./suite-retrieval.js');
const { sandboxSuite, persistentBgProcessSuite, shellSelectionSuite, nativeSandboxSuite, sandboxImageSuite } = require('./suite-process.js');
const { multiRootSuite, sessionIsolationSuite, sessionTaggingSuite, projectCacheEvictionSuite, sessionCacheEvictionSuite, projectRulesSuite, projectFolderSuite, globalProjectCatalogSuite, fileWatcherSuite, chatPersistenceSuite } = require('./suite-session.js');
const { robustnessSuite, queueCancelSuite, writeLoopGuardSuite, reducedToolsetSuite, hallucinationSuite, toolLedgerSuite, historyDigestSuite, delegateResearchSuite, delegationFanOutSuite, toolBatchingSuite, planSuite, compactContextSuite, specialistSuite } = require('./suite-turn.js');
const { costEstimateSuite, providerFallbackSuite, cachingFallbackSuite, adaptiveThinkingFallbackSuite, geminiSuite, providerSelfTestSuite, providerEndpointSuite, pricingSuite } = require('./suite-providers.js');
const { gatewayProviderSuite } = require('./suite-gateways.js');
const { mcpSuite, mcpHttpSuite, mcpExtrasSuite } = require('./suite-mcp.js');
const { approvalCancelSuite, approvalScopeSuite, settingsDefaultsSuite, diagnosticsSuite } = require('./suite-approval.js');
const { dictationSuite, reviewRegressionSuite, slashCommandSuite, skillSuite, supplyChainSuite, webviewExitSuite } = require('./suite-ui.js');
const { browserSuite, browserControlSuite } = require('./suite-browser.js');
const { pngSuite } = require('./suite-visual.js');
const { a11ySuite } = require('./suite-a11y.js');
const { exportSuite } = require('./suite-export.js');
const { transcriptCardsSuite } = require('./suite-cards.js');
const { completionsSuite } = require('./suite-completions.js');
const { lexicalIndexSuite } = require('./suite-index.js');
const { cliSuite } = require('./suite-cli.js');
const { forgetProjectsSuite } = require('./suite-projects.js');
const { navyDataDirSuite } = require('./suite-datadir.js');
const { thinkingLevelsSuite } = require('./suite-thinking.js');
const { screenshotsSuite } = require('./suite-screenshots.js');
const { askUserSuite } = require('./suite-questions.js');
const { turnHistorySuite, turnReviewSuite } = require('./suite-turns.js');
const { problemsSuite } = require('./suite-problems.js');
const { goalPureSuite, goalTurnSuite, goalReviewPureSuite, goalReviewTurnSuite } = require('./suite-goal.js');
const { compactPureSuite, compactTurnSuite } = require('./suite-compact.js');
const { reviewPureSuite, reviewTurnSuite } = require('./suite-review.js');
const { securityPureSuite, securityTurnSuite, securityCliSuite, deliveryAndTaskAgentSuite } = require('./suite-security.js');
const { goalTabsSuite } = require('./suite-goal-tabs.js');

// The pure-function and jsdom checks first: they need no mock and no temp
// filesystem, so a failure there is the cheapest possible signal.
pureSuites();

undoRedoSuite()
  .then(cardRecordSuite)
  .then(slashCommandSuite)
  .then(supplyChainSuite)
  .then(skillSuite)
  .then(retrievalSuite)
  .then(semanticSearchSuite)
  .then(retrievalUpgradesSuite)
  .then(sandboxSuite)
  .then(missingPathHintSuite)
  .then(persistentBgProcessSuite)
  .then(multiRootSuite)
  .then(sessionIsolationSuite)
  .then(sessionTaggingSuite)
  .then(projectCacheEvictionSuite)
  .then(sessionCacheEvictionSuite)
  .then(projectRulesSuite)
  .then(syntaxCheckSuite)
  .then(robustnessSuite)
  .then(writeLoopGuardSuite)
  .then(queueCancelSuite)
  .then(reducedToolsetSuite)
  .then(hallucinationSuite)
  .then(toolLedgerSuite)
  .then(costEstimateSuite)
  .then(historyDigestSuite)
  .then(delegateResearchSuite)
  .then(providerFallbackSuite)
  .then(cachingFallbackSuite)
  .then(adaptiveThinkingFallbackSuite)
  .then(geminiSuite)
  .then(mcpSuite)
  .then(mcpHttpSuite)
  .then(contextBudgetSuite)
  .then(embedIndexSuite)
  .then(fileWatcherSuite)
  .then(providerSelfTestSuite)
  .then(providerEndpointSuite)
  .then(gatewayProviderSuite)
  .then(dictationSuite)
  .then(projectFolderSuite)
  .then(globalProjectCatalogSuite)
  .then(reviewRegressionSuite)
  .then(approvalCancelSuite)
  .then(approvalScopeSuite)
  .then(toolBatchingSuite)
  .then(shellSelectionSuite)
  .then(nativeSandboxSuite)
  .then(sandboxImageSuite)
  .then(contextBudgetLearningSuite)
  .then(pricingSuite)
  .then(diagnosticsSuite)
  .then(delegationFanOutSuite)
  .then(settingsDefaultsSuite)
  .then(planSuite)
  .then(specialistSuite)
  .then(rewindSuite)
  .then(mcpExtrasSuite)
  .then(browserSuite)
  .then(browserControlSuite)
  .then(webviewExitSuite)
  .then(chatPersistenceSuite)
  .then(compactContextSuite)
  .then(pngSuite)
  .then(a11ySuite)
  .then(exportSuite)
  .then(transcriptCardsSuite)
  .then(completionsSuite)
  .then(lexicalIndexSuite)
  .then(cliSuite)
  .then(forgetProjectsSuite)
  .then(navyDataDirSuite)
  .then(thinkingLevelsSuite)
  .then(screenshotsSuite)
  .then(askUserSuite)
  .then(turnHistorySuite)
  .then(turnReviewSuite)
  .then(problemsSuite)
  .then(goalPureSuite)
  .then(goalTurnSuite)
  .then(goalReviewPureSuite)
  .then(goalReviewTurnSuite)
  .then(compactPureSuite)
  .then(compactTurnSuite)
  .then(reviewPureSuite)
  .then(reviewTurnSuite)
  .then(securityPureSuite)
  .then(securityTurnSuite)
  .then(securityCliSuite)
  .then(deliveryAndTaskAgentSuite)
  .then(goalTabsSuite)
  .then(() => {
    uninstallVscodeMock();
    reported = true;
    report();
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
