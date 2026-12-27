// Older versions could save a delay that overflows the browser's interval timer.
function getPollingRate(rate) {
    return Number.isInteger(rate) && rate >= 500 && rate <= 2147483647 ? rate : 2000;
}

// Chromium already encodes entities in /json/list titles. Preserve those entities.
function escapeDebuggerTitle(title) {
    return String(title).replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function escapeHtml(text) {
    return escapeDebuggerTitle(String(text).replace(/&/g, '&amp;'));
}

function getRuleUrl(url) {
    try {
        const parsed = new URL(url);
        parsed.search = '';
        parsed.hash = '';
        return parsed.href;
    } catch {
        return url.split('?')[0].split('#')[0];
    }
}

function isRuleMatch(rule, title, url) {
    if (rule.urlPattern && rule.urlPattern !== getRuleUrl(url)) return false;
    if (!rule.titlePattern || rule.titlePattern === title) return true;
    return title.includes('://') && rule.titlePattern.includes('://')
        && getRuleUrl(title) === getRuleUrl(rule.titlePattern);
}
