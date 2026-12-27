// Background Service Worker
// Handles CDP connections and Tab management

importScripts('cdp-scripts.js');

const DASHBOARD_URL = 'http://localhost:54284/';
let changelogClaimed = false;
let packagesSocket = null;
let packagesTargetId = null;
let appState = [];
let packagesSettings = {};
const openedTargets = new Map(); // targetId -> { tabId, title, url, devToolsUrl }
const openingTargets = new Set();
const dismissedTargets = new Set();
let lingeringTabs = []; // DevTools kept open after the target disappeared
let pendingManifestRequests = new Map(); // reqId -> resolve
let nextManifestId = 10000;
let autoOpenRules = []; // Global rules array
let hiddenRules = [];
let hiddenAppRules = [];
let targetIdentityCache = new Map(); // targetId -> windowName
let identifyingTargets = new Set(); // targetId

// A tab ID can outlive the inspector that occupied it. Release it on navigation too.
function untrackTab(tabId, newUrl) {
    const abandoned = info => info.tabId === tabId && info.devToolsUrl !== newUrl;
    lingeringTabs = lingeringTabs.filter(info => !abandoned(info));
    for (const [targetId, info] of openedTargets) {
        if (!abandoned(info)) continue;
        openedTargets.delete(targetId);
        if (autoOpenRules.some(rule => rule.autoOpen && isRuleMatch(rule, info.title, info.url))) {
            dismissedTargets.add(targetId);
            chrome.storage.local.set({ dismissedTargets: [...dismissedTargets] });
        }
        broadcastOpenedTargets();
        if (!newUrl) focusMainTab();
        break;
    }
}

chrome.tabs.onRemoved.addListener(tabId => untrackTab(tabId));

// Listen for storage changes (e.g. from Popup/Content)
chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace === 'local') {
        if (changes.autoOpenRules) {
            autoOpenRules = changes.autoOpenRules.newValue || [];
        }
        if (changes.hiddenRules) {
            hiddenRules = changes.hiddenRules.newValue || [];
        }
        if (changes.hiddenAppRules) {
            hiddenAppRules = changes.hiddenAppRules.newValue || [];
        }
        if (changes.settings) {
            const newSettings = changes.settings.newValue || {};
            if (newSettings.pollingRate) {
                pollingRate = newSettings.pollingRate;
                startPolling();
            }
        }
    }
});

// Load rules and settings on startup
let pollingIntervalId = null;
let pollingRate = 2000;
let focusLockUntil = 0;

// Load rules and settings on startup
chrome.storage.local.get(['autoOpenRules', 'hiddenRules', 'hiddenAppRules', 'settings', 'dismissedTargets'], (result) => {
    for (const id of result.dismissedTargets || []) dismissedTargets.add(id);
    if (result.autoOpenRules) autoOpenRules = result.autoOpenRules;
    if (result.hiddenRules) hiddenRules = result.hiddenRules;
    if (result.hiddenAppRules) hiddenAppRules = result.hiddenAppRules;
    
    if (result.settings && result.settings.pollingRate) {
        pollingRate = result.settings.pollingRate;
    }
    startPolling();
});

function startPolling() {
    if (pollingIntervalId) clearInterval(pollingIntervalId);
    
    // Initial run
    findAndConnectToPackages();
    scrapeApps();

    pollingIntervalId = setInterval(() => {
        findAndConnectToPackages();
        scrapeApps();
    }, pollingRate);
}

// Poll for the Packages window and connect if found
async function findAndConnectToPackages() {
    try {
        const response = await fetch('http://localhost:54284/json/list');
        const targets = await response.json();
        
        // 1. Handle Packages Window Connection
        const packagesTarget = targets.find(t => t.url.includes('overwolf://packages') || t.title === 'Packages');

        if (packagesTarget) {
            if (packagesTargetId !== packagesTarget.id) {
                connectToPackages(packagesTarget.webSocketDebuggerUrl);
                packagesTargetId = packagesTarget.id;
            }
        } else {
            if (packagesTargetId) {
                packagesSocket?.close();
                packagesSocket = null;
                packagesTargetId = null;
                appState = []; // Clear state
                broadcastState();
            }
        }

        // 2. Handle Auto-Open Rules & Auto-Close
        checkAutoOpenRules(targets);

        // 3. Identify Overwolf Windows
        identifyOverwolfWindows(targets);

    } catch (err) {
        if (packagesTargetId || packagesSocket) {
            packagesSocket?.close();
            packagesSocket = null;
            packagesTargetId = null;
            appState = [];
            broadcastState();
        }
    }
}

// Overwolf reports a frontend URL on chrome-devtools-frontend.appspot.com, but browsers block that
// page's WebSocket to localhost (page CSP and Local Network Access). Open Overwolf's bundled copy instead.
function getDevToolsUrl(devtoolsFrontendUrl) {
    const { pathname, search } = new URL(devtoolsFrontendUrl, 'http://localhost:54284');
    return 'http://localhost:54284/devtools/' + pathname.split('/').pop() + search;
}

async function openDevToolsTab(target, active) {
    const { id, title, url, devtoolsFrontendUrl } = target;
    if (openingTargets.has(id)) return;
    openingTargets.add(id);
    try {
        const devToolsUrl = getDevToolsUrl(devtoolsFrontendUrl);
        let [tab] = await chrome.tabs.query({ url: devToolsUrl });
        if (!tab) {
            const [dashboard] = await chrome.tabs.query({ url: DASHBOARD_URL });
            tab = await chrome.tabs.create({ url: devToolsUrl, active, windowId: dashboard?.windowId });
        } else if (active) {
            await chrome.tabs.update(tab.id, { active: true });
        }
        if (active) chrome.windows.update(tab.windowId, { focused: true });
        openedTargets.set(id, { tabId: tab.id, title, url, devToolsUrl });
        broadcastOpenedTargets();
    } finally {
        openingTargets.delete(id);
    }
}

function getRuleUrl(url) {
    try {
        const urlObj = new URL(url);
        urlObj.search = '';
        urlObj.hash = '';
        return urlObj.href;
    } catch (e) {
        return url.split('?')[0].split('#')[0];
    }
}

function isRuleMatch(rule, title, url) {
    let titleMatch = true;
    if (rule.titlePattern) {
        if (title === rule.titlePattern) {
            titleMatch = true;
        } else {
            const isTitleUrl = title.includes('://');
            const isRuleTitleUrl = rule.titlePattern.includes('://');
            if (isTitleUrl && isRuleTitleUrl) {
                titleMatch = getRuleUrl(title) === getRuleUrl(rule.titlePattern);
            } else {
                titleMatch = false;
            }
        }
    }
    
    const targetUrl = getRuleUrl(url);
    const urlMatch = rule.urlPattern ? (targetUrl === rule.urlPattern) : true;
    
    return titleMatch && urlMatch;
}

function checkAutoOpenRules(targets) {
    const currentTargetIds = new Set(targets.map(t => t.id));

    // Only remember dismissals for this instance of an Overwolf window.
    const previousSize = dismissedTargets.size;
    for (const id of dismissedTargets) {
        if (!currentTargetIds.has(id)) dismissedTargets.delete(id);
    }
    if (dismissedTargets.size !== previousSize) {
        chrome.storage.local.set({ dismissedTargets: [...dismissedTargets] });
    }

    const actions = { close: [], open: [] };
    let changed = false;
    for (const [targetId, info] of openedTargets) {
        if (currentTargetIds.has(targetId)) continue;
        openedTargets.delete(targetId);
        changed = true;
        const rule = autoOpenRules.find(rule => isRuleMatch(rule, info.title, info.url));
        if (rule?.autoClose) actions.close.push(info.tabId);
        else lingeringTabs.push(info);
    }
    if (changed) broadcastOpenedTargets();

    targets.forEach(target => {
        if (openedTargets.has(target.id) || dismissedTargets.has(target.id)) return;

        // Check if hidden by specific rule
        const isHiddenByRule = hiddenRules.some(rule => isRuleMatch(rule, target.title, target.url));
        if (isHiddenByRule) return;

        // Check if hidden by App ID
        const appMatch = target.url.match(/overwolf-extension:\/\/([^\/]+)\//);
        if (appMatch && appMatch[1]) {
            const appId = appMatch[1];
            if (hiddenAppRules.some(r => (typeof r === 'string' ? r : r.id) === appId)) return;
        }

        // Check against rules
        const matchingRule = autoOpenRules.find(rule => isRuleMatch(rule, target.title, target.url));

        if (matchingRule && matchingRule.autoOpen) {
            actions.open.push({ target, rule: matchingRule });
        }
    });

    // Avoid switching back to the dashboard while replacing a focused inspector.
    const willAutoFocus = actions.open.some(a => a.rule.autoFocus);
    if (willAutoFocus) {
        focusLockUntil = Date.now() + 3000; // 3 seconds lock
    }

    if (actions.close.length) {
        chrome.tabs.remove(actions.close, () => void chrome.runtime.lastError);
        focusMainTab();
    }
    for (const { target, rule } of actions.open) {
        lingeringTabs = lingeringTabs.filter(info => {
            if (!isRuleMatch(rule, info.title, info.url)) return true;
            chrome.tabs.remove(info.tabId, () => void chrome.runtime.lastError);
            return false;
        });
        openDevToolsTab(target, !!rule.autoFocus);
    }
}

function connectToPackages(wsUrl) {
    if (packagesSocket) {
        packagesSocket.close();
    }

    const socket = new WebSocket(wsUrl);
    packagesSocket = socket;

    socket.onopen = () => {
        // Send Sanity Check
        const sanityScript = CdpScripts.getSanityCheckScript();
        socket.send(JSON.stringify({
            id: 9001,
            method: "Runtime.evaluate",
            params: { expression: sanityScript, returnByValue: true }
        }));

        scrapeApps();
    };

    socket.onmessage = (event) => {
        const data = JSON.parse(event.data);
        
        // Scraping result
        if (data.id === 1001) { 
            if (data.result && data.result.result && data.result.result.value) {
                const result = data.result.result.value;
                if (result.apps) {
                    appState = result.apps;
                    packagesSettings = result.settings || {};
                } else {
                    // Fallback for old script version or direct array return
                    appState = result;
                }
                broadcastState();
            }
        }
        
        // Control App result
        if (data.id === 2001) {
            if (data.error) console.error("CDP Error:", data.error);
            if (data.result && data.result.exceptionDetails) console.error("Script Exception:", data.result.exceptionDetails);

            // Force immediate re-scrape to update UI
            setTimeout(scrapeApps, 100);
        }

        // Sanity Check result
        if (data.id === 9001) {
            // Silent
        }

        // Manifest Fetch result
        if (pendingManifestRequests.has(data.id)) {
            const resolve = pendingManifestRequests.get(data.id);
            pendingManifestRequests.delete(data.id);
            if (data.result && data.result.result && data.result.result.value) {
                resolve(data.result.result.value);
            } else {
                resolve({ error: "Failed to retrieve value" });
            }
        }
    };

    socket.onclose = () => {
        // A replaced socket closes late and must not clear the state of its successor
        if (packagesSocket !== socket) return;
        packagesSocket = null;
        packagesTargetId = null;
        appState = [];
        broadcastState();
    };
}

function scrapeApps() {
    if (!packagesSocket || packagesSocket.readyState !== WebSocket.OPEN) return;

    const scraperScript = CdpScripts.getScraperScript();

    const msg = {
        id: 1001,
        method: "Runtime.evaluate",
        params: {
            expression: scraperScript,
            returnByValue: true
        }
    };
    packagesSocket.send(JSON.stringify(msg));
}

function broadcastState() {
    chrome.tabs.query({url: DASHBOARD_URL}, (tabs) => {
        for (const tab of tabs) {
            chrome.tabs.sendMessage(tab.id, {
                type: "APP_STATE", 
                data: appState,
                connected: !!packagesSocket,
                settings: packagesSettings,
                identities: Array.from(targetIdentityCache.entries()),
                identifying: Array.from(identifyingTargets)
            }, () => {
                // Ignore errors if the content script is not ready
                if (chrome.runtime.lastError) {
                    // Content script not ready
                }
            });
        }
    });
}

function broadcastOpenedTargets() {
    const targets = Array.from(openedTargets.keys());
    chrome.tabs.query({url: DASHBOARD_URL}, (tabs) => {
        for (const tab of tabs) {
            chrome.tabs.sendMessage(tab.id, {
                type: "OPENED_TARGETS_UPDATE", 
                data: targets
            }, () => {
                // Ignore errors if the content script is not ready
                if (chrome.runtime.lastError) {
                    // Content script not ready
                }
            });
        }
    });
}

// Handle messages from Content Script
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.type === "GET_STATE") {
        sendResponse({ 
            data: appState, 
            connected: !!packagesSocket, 
            settings: packagesSettings,
            identities: Array.from(targetIdentityCache.entries()),
            identifying: Array.from(identifyingTargets)
        });
    }
    if (request.type === "GET_OPENED_TARGETS") {
        sendResponse(Array.from(openedTargets.keys()));
    }
    if (request.type === "OPEN_POPUP") {
        // Try to open the popup
        // Note: This requires Chrome 99+ and a user gesture chain.
        try {
            if (chrome.action && chrome.action.openPopup) {
                chrome.action.openPopup().catch(err => {
                    console.error("Failed to open popup via action.openPopup:", err);
                    // Fallback to window creation
                    chrome.windows.create({
                        url: chrome.runtime.getURL("src/popup/popup.html"),
                        type: "popup",
                        width: 400,
                        height: 700
                    });
                });
            } else {
                // Fallback for older browsers or if API is missing
                 chrome.windows.create({
                    url: chrome.runtime.getURL("src/popup/popup.html"),
                    type: "popup",
                    width: 400,
                    height: 700
                });
            }
        } catch (e) {
            console.error("Failed to open popup (sync error):", e);
             // Fallback if openPopup throws
             chrome.windows.create({
                url: chrome.runtime.getURL("src/popup/popup.html"),
                type: "popup",
                width: 400,
                height: 700
            });
        }
    }
    if (request.type === "CLOSE_DEVTOOLS_TAB") {
        const info = openedTargets.get(request.targetId);
        if (info) chrome.tabs.remove(info.tabId, () => void chrome.runtime.lastError);
    }
    if (request.type === "OPEN_DEVTOOLS") {
        openDevToolsTab({ ...request, id: request.targetId }, true);
    }
    if (request.type === "RELAUNCH_APP") {
        controlApp(request.appId, "Relaunch");
    }
    if (request.type === "CONTROL_APP") {
        controlApp(request.appId, request.action);
    }
    if (request.type === "INSTALL_OPK") {
        clickPackageButton('.file-upload.opk button');
    }
    if (request.type === "LOAD_UNPACKED") {
        clickPackageButton('.file-upload.load button');
    }
    if (request.type === "PACK_EXTENSION") {
        clickPackageButton('.file-upload.pack button');
    }
    if (request.type === "UPDATE_PACKAGES") {
        clickPackageButton('button[data-tooltip="Update packages now"]');
    }
    if (request.type === "OPEN_TASK_MANAGER") {
        clickPackageButton('.task-manager');
    }
    if (request.type === "OPEN_OW_SETTINGS") {
        clickPackageButton('.settings');
    }
    if (request.type === "TOGGLE_BUILT_IN_PACKAGES") {
        clickPackageButton('#built-in-packages');
        setTimeout(scrapeApps, 200);
    }
    if (request.type === "TOGGLE_TRAY_DEV_OPTIONS") {
        clickPackageButton('#dev-items-in-tray-menu');
        setTimeout(scrapeApps, 200);
    }
    if (request.type === "REFRESH_APP") {
        const app = appState.find(a => a.id === request.appId);
        if (app) {
            const toggleBtn = app.buttons.find(b => b.type === 'toggle');
            if (toggleBtn) {
                if (toggleBtn.text === 'Disable') {
                    // App is currently Enabled. Cycle it.
                    controlApp(request.appId, "Disable");
                    setTimeout(() => {
                        controlApp(request.appId, "Enable");
                    }, 100);
                } else {
                    // App is currently Disabled. Just Enable it.
                    controlApp(request.appId, "Enable");
                }
            }
        }
    }
    if (request.type === "OPEN_FOLDER") {
        openFolder(request.path);
    }
    if (request.type === "OPEN_URL") {
        chrome.tabs.create({ url: request.url });
    }
    // Explicitly enabling Auto-Open again overrides a previous manual close.
    if ((request.type === "SET_AUTO_FOCUS" || (request.type === "TOGGLE_RULE_FLAG" && request.flag === 'autoOpen'))
        && request.value && dismissedTargets.delete(request.targetId)) {
        chrome.storage.local.set({ dismissedTargets: [...dismissedTargets] });
    }
    if (request.type === "TOGGLE_RULE_FLAG") {
        const { titlePattern, urlPattern, flag, value } = request;
        let ruleIndex = autoOpenRules.findIndex(r => isRuleMatch(r, titlePattern, urlPattern));
        
        if (ruleIndex === -1) {
            // Create new rule
            const newRule = { titlePattern, urlPattern, autoOpen: false, autoClose: false };
            newRule[flag] = value;
            autoOpenRules.push(newRule);
        } else {
            autoOpenRules[ruleIndex][flag] = value;
            // Turning off Auto-Open also turns off Auto-Focus
            if (flag === 'autoOpen' && !value) autoOpenRules[ruleIndex].autoFocus = false;
        }
        chrome.storage.local.set({autoOpenRules});
    }
    if (request.type === "SET_AUTO_FOCUS") {
        const { titlePattern, urlPattern, value } = request;
        
        // If enabling focus, disable it for everyone else first
        if (value) {
            autoOpenRules.forEach(r => r.autoFocus = false);
        }

        let rule = autoOpenRules.find(r => isRuleMatch(r, titlePattern, urlPattern));
        if (!rule) {
            rule = { titlePattern, urlPattern, autoOpen: true, autoClose: false, autoFocus: value };
            autoOpenRules.push(rule);
        } else {
            rule.autoOpen = true; // Ensure it's open
            rule.autoFocus = value;
        }
        chrome.storage.local.set({autoOpenRules});
    }
    if (request.type === "GET_RULES") {
        sendResponse(autoOpenRules);
    }
    if (request.type === "GET_TARGET_INFO") {
        const { targetId } = request;
        
        // We need to fetch the targets list to find the URL of this targetId
        fetch('http://localhost:54284/json/list')
            .then(r => r.json())
            .then(async targets => {
                const target = targets.find(t => t.id === targetId);
                if (target) {
                    // Extract App ID
                    const appMatch = target.url.match(/overwolf-extension:\/\/([^\/]+)\//);
                    if (appMatch && appMatch[1]) {
                        const appId = appMatch[1];
                        const app = appState.find(a => a.id === appId);
                        
                        const result = {
                            icon: app ? app.icon : null,
                            appName: app ? app.name : appId,
                            appId: appId,
                            windowName: null
                        };

                        // 1. Try to get window name from Identity Cache (Best)
                        if (targetIdentityCache.has(targetId)) {
                            result.windowName = targetIdentityCache.get(targetId);
                        }

                        // 2. Fallback: Try to get window name from manifest (Heuristic)
                        if (!result.windowName) {
                            try {
                                const manifestData = await fetchManifestViaCDP(appId);
                                if (manifestData && !manifestData.error) {
                                    const windows = manifestData.windows || manifestData.data?.windows || {};
                                    const urlObj = new URL(target.url);
                                    const path = urlObj.pathname.startsWith('/') ? urlObj.pathname.substring(1) : urlObj.pathname;
                                    
                                    for (const [name, def] of Object.entries(windows)) {
                                        if (def.file === path) {
                                            result.windowName = name;
                                            break;
                                        }
                                    }
                                }
                            } catch (e) {
                                console.error("Error resolving window name:", e);
                            }
                        }

                        sendResponse(result);
                        return;
                    }
                }
                sendResponse({ icon: null });
            })
            .catch(e => {
                console.error("Error fetching target info:", e);
                sendResponse({ icon: null });
            });
            
        return true; // Async response
    }
    if (request.type === "GET_CHANGELOG") {
        // Several dashboards can see the update flag before the first fetch finishes.
        if (request.automatic && changelogClaimed) {
            sendResponse(null);
            return;
        }
        changelogClaimed = true;
        fetch(chrome.runtime.getURL('CHANGELOG.md'))
            .then(r => r.text())
            .then(sendResponse);
        return true; // Async response
    }
    if (request.type === "FETCH_MANIFEST") {
        const { appId } = request;
        fetchManifestViaCDP(appId).then(data => {
             if (data.error) sendResponse({ success: false, error: data.error });
             else sendResponse({ success: true, data: data });
        });
        return true; // Keep channel open for async response
    }
});

function fetchManifestViaCDP(appId) {
    return new Promise(resolve => {
        if (!packagesSocket || packagesSocket.readyState !== WebSocket.OPEN) {
            resolve({ error: "Socket not connected or not open" });
            return;
        }

        const reqId = nextManifestId++;
        pendingManifestRequests.set(reqId, resolve);

        const script = CdpScripts.getManifestFetchScript(appId);

        packagesSocket.send(JSON.stringify({
            id: reqId,
            method: "Runtime.evaluate",
            params: { 
                expression: script, 
                awaitPromise: true, 
                returnByValue: true 
            }
        }));
        
        // Timeout safety
        setTimeout(() => {
            if (pendingManifestRequests.has(reqId)) {
                pendingManifestRequests.delete(reqId);
                resolve({ error: "Timeout" });
            }
        }, 5000);
    });
}

function clickPackageButton(selector) {
    if (!packagesSocket || packagesSocket.readyState !== WebSocket.OPEN) return;
    
    const script = CdpScripts.getClickScript(selector);
    
    packagesSocket.send(JSON.stringify({
        id: 4001,
        method: "Runtime.evaluate",
        params: {
            expression: script,
            returnByValue: true
        }
    }));
}

function controlApp(appId, actionName) {
    if (!packagesSocket || packagesSocket.readyState !== WebSocket.OPEN) {
        console.error("Cannot control app: Socket not connected");
        return;
    }
    
    const script = CdpScripts.getControlScript(appId, actionName);
    
    packagesSocket.send(JSON.stringify({
        id: 2001,
        method: "Runtime.evaluate",
        params: { expression: script, returnByValue: true }
    }));
}

function openFolder(path) {
    if (!packagesSocket || packagesSocket.readyState !== WebSocket.OPEN) return;
    
    const script = CdpScripts.getOpenFolderScript(path);
    
    packagesSocket.send(JSON.stringify({
        id: 3001,
        method: "Runtime.evaluate",
        params: { expression: script }
    }));
}

function focusMainTab() {
    // If we are in a "Focus Lock" period (e.g. just opened a DevTools window),
    // do not steal focus back to the main tab.
    if (Date.now() < focusLockUntil) return;

    chrome.tabs.query({url: DASHBOARD_URL}, (tabs) => {
        if (tabs.length > 0) {
            const tab = tabs[0];
            chrome.tabs.update(tab.id, { active: true });
            chrome.windows.update(tab.windowId, { focused: true });
        }
    });
}

function identifyOverwolfWindows(targets) {
    // Cleanup cache for closed targets
    const currentTargetIds = new Set(targets.map(t => t.id));
    for (const id of targetIdentityCache.keys()) {
        if (!currentTargetIds.has(id)) {
            targetIdentityCache.delete(id);
        }
    }

    targets.forEach(target => {
        // Only interested in Overwolf Extension pages
        if (target.type !== 'page' || !target.url.startsWith('overwolf-extension://')) return;
        
        // Skip if already identified or currently identifying
        if (targetIdentityCache.has(target.id)) {
            return;
        }
        if (identifyingTargets.has(target.id)) {
            return;
        }

        identifyingTargets.add(target.id);
        broadcastState(); // Notify frontend of identifying state
        
        // Connect and identify
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        
        ws.onopen = () => {
            const script = CdpScripts.getIdentityScript();
            ws.send(JSON.stringify({
                id: 1,
                method: "Runtime.evaluate",
                params: { 
                    expression: script, 
                    awaitPromise: true, 
                    returnByValue: true 
                }
            }));
        };

        ws.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);
                if (data.id === 1 && data.result && data.result.result) {
                    const name = data.result.result.value;
                    // Cache the result (even if empty) to prevent endless loop
                    targetIdentityCache.set(target.id, name || "");
                    broadcastState(); // Notify frontend
                }
            } catch (e) {
                // Ignore
            }
            ws.close();
            identifyingTargets.delete(target.id);
            broadcastState(); // Notify frontend
        };

        ws.onerror = (e) => {
            identifyingTargets.delete(target.id);
            broadcastState(); // Notify frontend
        };
        
        // Timeout safety
        setTimeout(() => {
            if (ws.readyState !== WebSocket.CLOSED) {
                ws.close();
                identifyingTargets.delete(target.id);
                broadcastState(); // Notify frontend
            }
        }, 2500); // Increased slightly to allow script timeout to fire first
    });
}

// Show Release Notes on Update
chrome.runtime.onInstalled.addListener(async (details) => {
    if (details.reason !== 'update') return;
    if (details.previousVersion !== chrome.runtime.getManifest().version) {
        await chrome.storage.local.set({ showChangelog: true });
    }
    // Both extension reloads and updates disconnect existing dashboards.
    const tabs = await chrome.tabs.query({url: DASHBOARD_URL});
    for (const tab of tabs) {
        updateActionPopup(tab.id, tab.url);
        chrome.tabs.reload(tab.id, () => void chrome.runtime.lastError);
    }
});

// --- Action Button Logic ---

chrome.action.onClicked.addListener(() => {
    chrome.tabs.query({ url: DASHBOARD_URL }, ([dashboardTab]) => {
        if (dashboardTab) {
            chrome.tabs.update(dashboardTab.id, { active: true });
            chrome.windows.update(dashboardTab.windowId, { focused: true });
        } else {
            chrome.tabs.create({ url: DASHBOARD_URL });
        }
    });
});

function updateActionPopup(tabId, url) {
    // A closing tab can disappear between activation and setting its popup.
    const popup = url === DASHBOARD_URL ? 'src/popup/popup.html' : '';
    chrome.action.setPopup({ tabId, popup }, () => void chrome.runtime.lastError);
}

chrome.tabs.onUpdated.addListener((tabId, { url }) => {
    if (!url) return;
    untrackTab(tabId, url);
    updateActionPopup(tabId, url);
});

chrome.tabs.onActivated.addListener((activeInfo) => {
    chrome.tabs.get(activeInfo.tabId, (tab) => {
        if (chrome.runtime.lastError) return;
        updateActionPopup(activeInfo.tabId, tab.url);
    });
});
