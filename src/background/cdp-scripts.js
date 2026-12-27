const CdpScripts = {
    getSanityCheckScript: () => `
        (function() {
            console.log("%c[Overwolf DevCools] Connection Verified!", "color: #00ff00; font-weight: bold; font-size: 12px;");
            return "Sanity Check OK - " + new Date().toISOString();
        })()
    `,

    getClickScript: (selector) => `
        (function() {
            const btn = document.querySelector(${JSON.stringify(selector)});
            if (btn) {
                btn.click();
                return { success: true };
            }
            return { error: "Button not found: " + ${JSON.stringify(selector)} };
        })()
    `,

    getScraperScript: () => `
        (function() {
            function getBase64FromImg(img) {
                // Packages uses a transparent pixel when an app has no icon.
                if (!img || img.naturalWidth <= 1) return '';
                try {
                    const canvas = document.createElement('canvas');
                    canvas.width = img.naturalWidth;
                    canvas.height = img.naturalHeight;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0);
                    return canvas.toDataURL();
                } catch(e) {
                    return '';
                }
            }

            const apps = [];
            const items = document.querySelectorAll('.package-item');
            
            for (const item of items) {
                const titleEl = item.querySelector('.item-title');
                const uidEl = item.querySelector('.item-uid a');
                
                if (titleEl && uidEl) {
                    const name = titleEl.innerText;
                    const id = uidEl.innerText;
                    
                    // New Metadata
                    const imgEl = item.querySelector('.item-thumbnail');
                    const icon = getBase64FromImg(imgEl);

                    const author = item.querySelector('.item-creator')?.innerText.replace('By', '').trim() || '';
                    const version = item.querySelector('.item-version')?.innerText.replace('Version', '').trim() || '';
                    const pathEl = item.querySelector('.path-on-disk a');
                    const path = pathEl ? pathEl.innerText : null;

                    const buttons = [];

                    // 1. Launch / Relaunch Button
                    const actionBtn = item.querySelector('.footer-actions button.btn-secondary-small');
                    if (actionBtn) {
                        buttons.push({ 
                            text: actionBtn.innerText, 
                            enabled: !actionBtn.disabled,
                            type: 'button'
                        });
                    }

                    // 2. Enable / Disable Toggle
                    const toggleInput = item.querySelector('.ow-toggle input');
                    let isBuiltIn = false;
                    let isEnabled = false;
                    if (toggleInput) {
                        isEnabled = toggleInput.checked;
                        const isDisabled = toggleInput.disabled;
                        
                        // Check for custom label text (e.g. "GEP activated")
                        const labelSpan = item.querySelector('.ow-toggle label span');
                        const labelText = labelSpan ? labelSpan.innerText : '';
                        
                        if (isDisabled || labelText.includes('GEP')) {
                            isBuiltIn = true;
                        }

                        buttons.push({ 
                            text: isEnabled ? "Disable" : "Enable", 
                            enabled: !isDisabled,
                            type: 'toggle'
                        });
                    }

                    // 3. Uninstall Button
                    const deleteBtn = item.querySelector('button.delete');
                    if (deleteBtn) {
                        buttons.push({
                            text: "Uninstall",
                            enabled: true,
                            type: 'delete'
                        });
                    }

                    // 4. App Windows (Inspect)
                    const appWindows = [];
                    const windowsContainer = item.querySelector('.item-windows');
                    if (windowsContainer) {
                        // The structure is Inspect:<button>name</button>...
                        // We want the buttons that contain the window names
                        const winBtns = windowsContainer.querySelectorAll('button:not(.external-window)');
                        winBtns.forEach(btn => {
                            const wName = btn.innerText.trim();
                            if (wName) appWindows.push(wName);
                        });
                    }

                    apps.push({ id, name, icon, author, version, path, buttons, appWindows, isBuiltIn, isEnabled });
                }
            }

            // Scrape Settings
            const builtInCheckbox = document.getElementById('built-in-packages');
            const trayCheckbox = document.getElementById('dev-items-in-tray-menu');
            
            const settings = {
                showBuiltInPackages: builtInCheckbox ? builtInCheckbox.checked : false,
                showDevOptionsInTray: trayCheckbox ? trayCheckbox.checked : false
            };

            return { apps, settings };
        })()
    `,

    getManifestFetchScript: (appId) => `
        (async function() {
            try {
                const r = await fetch(${JSON.stringify(`overwolf-extension://${appId}/manifest.json`)});
                if (!r.ok) throw new Error('HTTP ' + r.status);
                const json = await r.json();
                return json;
            } catch(e) {
                return { error: e.toString() };
            }
        })()
    `,

    getControlScript: (appId, actionName) => `
        (function() {
            const appId = ${JSON.stringify(appId)};
            const actionName = ${JSON.stringify(actionName)};
            try {
                // Find the app item by ID
                const uidLinks = Array.from(document.querySelectorAll('.item-uid a'));
                const idLink = uidLinks.find(a => a.innerText === appId);
                if (!idLink) {
                    return "App ID not found";
                }
                
                const item = idLink.closest('.package-item');
                if (!item) {
                    return "Package item container not found";
                }

                // Handle Enable/Disable (Toggle)
                if (actionName === "Enable" || actionName === "Disable") {
                    const toggleInput = item.querySelector('.ow-toggle input');
                    if (!toggleInput || toggleInput.disabled) return "Toggle unavailable";
                    if (toggleInput.checked === (actionName === "Enable")) return "Already in requested state";
                    toggleInput.click();
                    return "Clicked Toggle Input";
                }

                // Handle Buttons (Launch/Relaunch)
                const actionBtns = Array.from(item.querySelectorAll('.footer-actions button.btn-secondary-small'));
                const targetBtn = actionBtns.find(btn => btn.innerText.trim() === actionName);
                
                if (targetBtn) {
                    targetBtn.click();
                    return "Clicked " + actionName;
                }

                // Handle Uninstall
                if (actionName === "Uninstall") {
                    const deleteBtn = item.querySelector('button.delete');
                    if (deleteBtn) {
                        deleteBtn.click();
                        return "Clicked Uninstall";
                    }
                    return "Uninstall button not found";
                }
                
                return actionName + " button not found";
            } catch (e) {
                return e.toString();
            }
        })()
    `,

    getOpenFolderScript: (path) => `
        (function() {
            const a = document.createElement('a');
            a.href = ${JSON.stringify('folder://' + path)};
            a.click();
        })()
    `,

    getIdentityScript: () => `
        (function() {
            return new Promise((resolve) => {
                let isResolved = false;
                function finalResolve(val) {
                    if (!isResolved) {
                        isResolved = true;
                        resolve(val);
                    }
                }

                function processResult(res) {
                    try {
                        if (typeof res === 'string') {
                            try { res = JSON.parse(res); } catch(e) {}
                        }
                        if (res && res.window && res.window.name) {
                            finalResolve(res.window.name);
                            return;
                        }
                    } catch(e) {
                    }
                }

                try {
                    if (typeof overwolf === 'undefined' || !overwolf.windows || !overwolf.windows.getCurrentWindow) {
                        finalResolve(null);
                        return;
                    }

                    // Robust identification strategy:
                    // Try Promise style (0 args), if that fails or isn't a promise, try Callback style.
                    let ret;
                    let failedZeroArgs = false;

                    try {
                        ret = overwolf.windows.getCurrentWindow();
                    } catch (e) {
                        failedZeroArgs = true;
                    }

                    if (failedZeroArgs) {
                        try {
                            overwolf.windows.getCurrentWindow((res) => processResult(res));
                        } catch(e) { finalResolve(null); }
                    } else {
                        if (ret && typeof ret.then === 'function') {
                            ret.then(res => processResult(res))
                               .catch(() => {
                                   finalResolve(null);
                               });
                        } else {
                            try {
                                overwolf.windows.getCurrentWindow((res) => processResult(res));
                            } catch(e) { finalResolve(null); }
                        }
                    }
                    
                    // Fallback timeout
                    setTimeout(() => {
                        finalResolve(null);
                    }, 2000);

                } catch (e) {
                    finalResolve(null);
                }
            });
        })()
    `
};
