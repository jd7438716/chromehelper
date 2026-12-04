/* background.js — 只负责让侧栏能被打开。
 * 真正的 agent 运行时已经移进侧栏页（见 sidepanel.js），
 * 这样可以完全避开 MV3 Service Worker 被回收导致的通信故障。
 */
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});
chrome.action.onClicked.addListener(async (tab) => {
  try { await chrome.sidePanel.open({ windowId: tab.windowId }); } catch (_) {}
});
