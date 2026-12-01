window.__CTR2_BUILD_INDEX__ = 241;

// AUDIO-001 (ранняя синхронизация): если портал уже знает mute-состояние,
// сохраним его в Module.__PortalDesiredMute до инициализации аудио в WASM.
(function(){
    try {
        if (typeof window !== 'undefined' && window.GameInterface && typeof window.GameInterface.isMuted === 'function') {
            var m = !!window.GameInterface.isMuted();
            if (!window.Module) window.Module = {};
            window.Module.__PortalDesiredMute = m;
        }
    } catch (e) { /* no-op */ }
})();

// === Прогресс загрузки для Famobi API ===
(function() {
    const progress = {
        data: 0,
        wasm: 0,
        loadassets: 0
    };
    
    let lastSentProgress = -1; // Для избежания дублирования

    function updateProgress(file, percent) {
        progress[file] = Math.min(100, Math.max(0, percent));
        
        // Вычисляем прогресс только для загруженных критичных файлов (data + wasm)
        // loadassets может грузиться позже, не учитываем его в основном прогрессе
        const criticalProgress = (progress.data + progress.wasm) / 2;
        // Ограничиваем максимум 99%, чтобы 100% отправлялся только в onLoadingComplete
        const rounded = Math.min(99, Math.floor(criticalProgress));

        // Безопасно обновляем проценты, если элемент существует
        try {
            var label = document.getElementById('x_unity-loading-percent');
            if (label) label.textContent = String(rounded) + '%';
        } catch (_) { /* no-op */ }

        // Не отправляем одинаковый процент дважды
        if (rounded === lastSentProgress) {
            return;
        }
        lastSentProgress = rounded;

        // Обновляем UI лоадер
        try {
            const bar = document.getElementById('x_unity-loading-bar-inner');
            if (bar) bar.style.width = rounded + '%';
        } catch (e) {}

        // Отправляем в Famobi API
        try {
            if (window.GameInterface !== undefined && 
                window.GameInterface.sendPreloadProgress !== undefined) {
                window.GameInterface.sendPreloadProgress(rounded);
            }
        } catch (e) {
            console.warn('[Progress] Failed to send to Famobi:', e);
        }

        console.log('[Progress] ' + file + ': ' + percent + '% | Critical: ' + rounded + '% (data:' + progress.data + ', wasm:' + progress.wasm + ', loadassets:' + progress.loadassets + ')');
    }

    function onLoadingComplete() {
        console.log('[Progress] Loading complete!');
        
        // Проверяем, что 100% ещё не отправлялся
        if (lastSentProgress !== 100) {
            lastSentProgress = 100;
            
            // Обновляем UI на 100%
            try {
                const bar = document.getElementById('x_unity-loading-bar-inner');
                if (bar) bar.style.width = '100%';
            } catch (e) {}

            // Отправляем 100% в Famobi
            try {
                if (window.GameInterface !== undefined && 
                    window.GameInterface.sendPreloadProgress !== undefined) {
                    window.GameInterface.sendPreloadProgress(100);
                    console.log('[Progress] Final 100% sent');
                }
            } catch (e) {}
        }
        
        // Удаляем оверлей
        try {
            const ovl = document.getElementById('x_ovl');
            if (ovl) ovl.remove();
        } catch (e) {
            console.warn('[Progress] Failed to remove overlay:', e);
        }
    }

    window.__ctr2_updateProgress = updateProgress;
    window.__ctr2_onLoadingComplete = onLoadingComplete;
})();

// Очередь для последовательной синхронизации FS.syncfs, чтобы избегать параллельных операций
var __ctr2_syncChain = Promise.resolve();
function syncfsQueued(populate, cb) {
    try {
        __ctr2_syncChain = __ctr2_syncChain.then(function () {
            return new Promise(function (resolve) {
                try {
                    FS.syncfs(!!populate, function (err) { resolve(err || null); });
                } catch (e) {
                    // Если FS.syncfs бросил синхронно, не роняем цепочку
                    resolve(e || true);
                }
            });
        });
        if (typeof cb === 'function') {
            __ctr2_syncChain.then(function (err) { try { cb(err || null); } catch (_) {} });
        }
        return __ctr2_syncChain;
    } catch (_) {
        // В крайнем случае вызовем напрямую, но обернём в try/catch
        try { FS.syncfs(!!populate, function (err) { if (cb) cb(err || null); }); } catch (_) {}
        return Promise.resolve();
    }
}

function idbBase() {
    return '/idb_assets_v' + String(window.__CTR2_BUILD_INDEX__ || 0) + '/';
}

async function openCacheDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('ctr2-cache-' + String(window.__CTR2_BUILD_INDEX__ || 0), 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
        request.onupgradeneeded = (event) => {
            const db = event.target.result;
            if (!db.objectStoreNames.contains('files')) {
                db.createObjectStore('files');
            }
        };
    });
}

async function getCachedFile(url) {
    try {
        const db = await openCacheDB();
        const transaction = db.transaction(['files'], 'readonly');
        const store = transaction.objectStore('files');
        return new Promise((resolve, reject) => {
            const request = store.get(url);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve(request.result);
        });
    } catch (e) {
        console.warn('[Cache] Failed to get cached file:', e);
        return null;
    }
}

async function setCachedFile(url, data) {
    try {
        const db = await openCacheDB();
        const transaction = db.transaction(['files'], 'readwrite');
        const store = transaction.objectStore('files');
        store.put(data, url);
        console.log('[Cache] Cached file:', url);
    } catch (e) {
        console.warn('[Cache] Failed to cache file:', e);
    }
}

async function fetchAndMaybeDecompress(url) {
    // Определяем тип файла для трекинга прогресса
    let progressKey = null;
    if (url.includes('ctr2.data.bin')) progressKey = 'data';
    else if (url.includes('ctr2.wasm.bin')) progressKey = 'wasm';
    else if (url.includes('loadassets.tar.bin')) progressKey = 'loadassets';

    // Проверяем кэш для основных файлов
    if (url.endsWith('.data.bin') || url.endsWith('.wasm.bin')) {
        const cached = await getCachedFile(url);
        if (cached) {
            console.log('[Cache] Using cached file:', url);
            if (progressKey) window.__ctr2_updateProgress(progressKey, 100);
            return cached;
        }
    }

    const r = await fetch(url, {
        cache: 'default'
    });
    if (!r.ok)
        throw new Error('Failed ' + url + ' HTTP ' + r.status);
    
    // Получаем размер для прогресса
    const contentLength = r.headers.get('content-length');
    const total = contentLength ? parseInt(contentLength, 10) : 0;
    
    let loaded = 0;
    const reader = r.body.getReader();
    const chunks = [];
    
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        
        // Обновляем прогресс загрузки (50% от общего прогресса файла)
        if (progressKey && total > 0) {
            const downloadPercent = Math.floor((loaded / total) * 50);
            window.__ctr2_updateProgress(progressKey, downloadPercent);
        }
    }
    
    const bytes = new Uint8Array(chunks.reduce((acc, chunk) => acc + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }

    // Декомпрессия (вторая половина прогресса)
    if (progressKey) window.__ctr2_updateProgress(progressKey, 75);
    const decompressed = BrotliDecode(bytes).buffer;
    if (progressKey) window.__ctr2_updateProgress(progressKey, 100);

    // Кэшируем основные файлы
    if (url.endsWith('.data.bin') || url.endsWith('.wasm.bin')) {
        await setCachedFile(url, decompressed);
    }

    return decompressed;
}

var loadAssetsTarBuffer = null;

function checkDoneFlagAndSet() {
    try {
        if (Module.__LoadAssetsExtractionDone)
            return true;
        let exists = false;
        try {
            exists = FS.analyzePath(idbBase() + '.loadassets_done').exists;
        } catch (_) {}
        if (exists) {
            Module.__LoadAssetsExtractionDone = true;
            Module.__loadAssetsPreRunApplied = true;
            if (typeof maybeStartMainLoopIfReady === 'function')
                maybeStartMainLoopIfReady();
            return true;
        }
    } catch (e) {
        console.warn('[LoadAssets][Release] checkDoneFlagAndSet error', e);
    }
    return false;
}

function untarToFS(arrayBuffer, done) {
    if (!arrayBuffer) {
        if (done)
            done();
        return;
    }
    try {
        const data = new Uint8Array(arrayBuffer);
        let offset = 0;
        function readString(buf, start, len) {
            let s = '';
            for (let i = 0; i < len; i++) {
                const c = buf[start + i];
                if (c === 0)
                    break;
                s += String.fromCharCode(c);
            }
            return s.trim();
        }
        function readOctal(buf, start, len) {
            let s = readString(buf, start, len).replace(/[^0-7]/g, '');
            return s ? parseInt(s, 8) : 0;
        }
        while (offset + 512 <= data.length) {
            let name = readString(data, offset, 100);
            if (!name)
                break;
            if (name.startsWith('LoadAssets/'))
                name = name.substring('LoadAssets/'.length);
            if (!name) {
                const sizeSkip = readOctal(data, offset + 124, 12);
                const blocksSkip = Math.ceil(sizeSkip / 512);
                const contentOffsetSkip = offset + 512;
                offset = contentOffsetSkip + blocksSkip * 512;
                continue;
            }
            const size = readOctal(data, offset + 124, 12);
            const typeflag = data[offset + 156];
            const contentOffset = offset + 512;
            if (name.endsWith('/') || typeflag === 53) {
                try {
                    FS.mkdirTree(idbBase() + name);
                } catch (e) {}
                try {
                    FS.mkdirTree('/assets/' + name);
                } catch (e) {}
            } else {
                const fileData = data.subarray(contentOffset, contentOffset + size);
                const dir = name.includes('/') ? name.substring(0, name.lastIndexOf('/')) : '';
                if (dir) {
                    try {
                        FS.mkdirTree(idbBase() + dir);
                    } catch (e) {}
                }
                FS.writeFile(idbBase() + name, fileData);
                const assetPath = '/assets/' + name;
                const idbPath = idbBase() + name;
                if (dir) {
                    try {
                        FS.mkdirTree('/assets/' + dir);
                    } catch (e) {}
                }
                try {
                    FS.unlink(assetPath);
                } catch (e) {}
                try {
                    FS.symlink(idbPath, assetPath);
                } catch (e) {}
            }
            const blocks = Math.ceil(size / 512);
            offset = contentOffset + blocks * 512;
        }
        syncfsQueued(false, (err) => {
            if (err)
                console.error('[LoadAssets][Release] sync error', err);
            else
                console.log('[LoadAssets][Release] extracted');
            // done flag
            try {
                let exists = false;
                try {
                    exists = FS.analyzePath(idbBase() + '.loadassets_done').exists;
                } catch (_) {}
                if (!exists) {
                    FS.writeFile(idbBase() + '.loadassets_done', 'v1');
                    syncfsQueued(false, e2 => {
                        if (e2)
                            console.warn('[LoadAssets][Release] done-flag sync error', e2);
                        else
                            console.log('[LoadAssets][Release] done flag persisted');
                    });
                }
            } catch (e2) {
                console.warn('[LoadAssets][Release] done flag write failed', e2);
            }
            Module.__LoadAssetsExtractionDone = true;
            Module.__loadAssetsPreRunApplied = true;
            if (Module.__LoadAssetsNeedBlocking && typeof removeRunDependency === 'function')
                removeRunDependency('loadassets');
            if (done)
                done();
            if (typeof maybeStartMainLoopIfReady === 'function')
                maybeStartMainLoopIfReady();
        });
    } catch (e) {
        console.warn('[LoadAssets][Release] untar failed', e);
        if (done)
            done();
    }
}

function maybeStartMainLoopIfReady() {
    if (!Module.__cacheReadyFlag)
        return;
    if (Module.__LoadAssetsNeedBlocking && !Module.__LoadAssetsExtractionDone)
        return;
    if (!Module.__mainLoopStarted && typeof _startMainLoop === 'function') {
        Module.__mainLoopStarted = true;
        
        // Вызываем onLoadingComplete перед запуском главного цикла
        if (typeof window.__ctr2_onLoadingComplete === 'function') {
            window.__ctr2_onLoadingComplete();
        }
        
        _startMainLoop();

        // GAME-001: gameReady after splash fade-in.
        // First play: C++ passes 0 → gameReady(false); playerReady() when level 1 is playable.
        window.__ctr2_notifyFamobiGameReady = function (autoPlayerReady) {
            if (window.__CTR2_FAMOBI_GAME_READY_DONE) return;
            window.__CTR2_FAMOBI_GAME_READY_DONE = true;

            try {
                if (window.GameInterface !== undefined &&
                    typeof window.GameInterface.gameReady === 'function') {
                    if (autoPlayerReady === 0 || autoPlayerReady === false) {
                        window.GameInterface.gameReady(false);
                        console.log('[Famobi] gameReady(false) after fade-in');
                    } else {
                        window.GameInterface.gameReady();
                        console.log('[Famobi] gameReady() after fade-in');
                    }
                }
            } catch (e) {
                console.warn('[Famobi] Failed to call gameReady():', e);
            }

            // GAME-005: register navigation callbacks AFTER gameReady
            try {
                if (window.GameInterface !== undefined) {
                // PAUSE-001: глобальная пауза/резюм из портала (мастер-пауза)
                (function(){
                    function ensureOverlay(){
                        var ov = document.getElementById('x_pause_overlay');
                        if (ov) return ov;
                        var canvas = document.getElementById('canvas');
                        var parent = canvas && canvas.parentNode ? canvas.parentNode : null;
                        ov = document.createElement('div');
                        ov.id = 'x_pause_overlay';
                        ov.style.position = 'absolute';
                        ov.style.left = '0';
                        ov.style.top = '0';
                        ov.style.right = '0';
                        ov.style.bottom = '0';
                        ov.style.background = 'rgba(0,0,0,0.4)';
                        ov.style.zIndex = '1'; // следующий уровень над канвасом
                        ov.style.display = 'none';
                        // ВАЖНО: не перехватываем события, чтобы UI портала оставался кликабельным,
                        // блокировку ввода делаем на самом канвасе при паузе
                        ov.style.pointerEvents = 'none';
                        if (parent) {
                            // гарантируем, что контейнер создаёт контекст позиционирования
                            try {
                                var cs = window.getComputedStyle(parent);
                                if (cs && cs.position === 'static') parent.style.position = 'relative';
                            } catch(_) { parent.style.position = 'relative'; }
                            // вставляем сразу после canvas
                            try {
                                if (canvas && canvas.nextSibling) parent.insertBefore(ov, canvas.nextSibling);
                                else parent.appendChild(ov);
                            } catch(_) { parent.appendChild(ov); }
                        } else {
                            // запасной вариант: добавим в body, но с низким z-index
                            document.body.appendChild(ov);
                        }
                        return ov;
                    }
                    function setCanvasInput(paused){
                        try {
                            var canvas = document.getElementById('canvas');
                            if (!canvas) return;
                            if (paused) {
                                if (canvas.__prevPointerEvents === undefined) {
                                    canvas.__prevPointerEvents = canvas.style.pointerEvents || '';
                                }
                                canvas.style.pointerEvents = 'none';
                            } else {
                                var prev = (canvas.__prevPointerEvents !== undefined) ? canvas.__prevPointerEvents : '';
                                canvas.style.pointerEvents = prev;
                            }
                        } catch(_) {}
                    }
                    function showOverlay(){ var ov = ensureOverlay(); ov.style.display = 'block'; setCanvasInput(true); }
                    function hideOverlay(){ var ov = ensureOverlay(); ov.style.display = 'none'; setCanvasInput(false); }

                    // применяем начальное состояние, если доступно isPaused()
                    try {
                        if (typeof window.GameInterface.isPaused === 'function') {
                            var paused = !!window.GameInterface.isPaused();
                            if (paused) {
                                if (typeof Module._pauseMainLoop === 'function') Module._pauseMainLoop();
                                showOverlay();
                            }
                        }
                    } catch(_) {}

                    if (typeof window.GameInterface.onPauseStateChange === 'function') {
                        window.GameInterface.onPauseStateChange(function(isPaused){
                            if (isPaused) {
                                if (typeof Module._pauseMainLoop === 'function') Module._pauseMainLoop();
                                showOverlay();
                            } else {
                                if (typeof Module._resumeMainLoop === 'function') Module._resumeMainLoop();
                                hideOverlay();
                            }
                        });
                    }
                })();
                // AUDIO-001: синхронизация mute состояния портала
                try {
                    if (typeof window.GameInterface.isMuted === 'function') {
                        var initialMuted = false;
                        try { initialMuted = !!window.GameInterface.isMuted(); } catch(_) {}
                        // Сохраняем желаемое состояние до инициализации звука
                        Module.__PortalDesiredMute = initialMuted;
                        // Если аудио уже инициализировано — применим сразу
                        if (Module.zfAudio && Module.zfAudio.masterGain) {
                            Module.zfAudio._portalMuted = initialMuted;
                            if (initialMuted) {
                                if (typeof Module.zfAudio._portalPrevMaster !== 'number') {
                                    try { Module.zfAudio._portalPrevMaster = Module.zfAudio.masterGain.gain.value; } catch(_) { Module.zfAudio._portalPrevMaster = 1.0; }
                                }
                                try { Module.zfAudio.masterGain.gain.value = 0.0; } catch(_) {}
                            } else {
                                var prev = (typeof Module.zfAudio._portalPrevMaster === 'number') ? Module.zfAudio._portalPrevMaster : 1.0;
                                try { Module.zfAudio.masterGain.gain.value = prev; } catch(_) {}
                                try { if (Module.zfAudio.ctx && Module.zfAudio.ctx.state === 'suspended') Module.zfAudio.ctx.resume(); } catch(_) {}
                            }
                        }
                    }
                } catch (e) {
                    console.warn('[AUDIO-001] initial isMuted sync failed', e);
                }

                if (typeof window.GameInterface.onGoToHome === 'function') {
                    window.GameInterface.onGoToHome(function() {
                        //console.log('[Famobi] onGoToHome triggered');
                        if (typeof Module._famobi_on_gotohome === 'function') {
                            Module._famobi_on_gotohome();
                        }
                    });
                    //console.log('[Famobi] onGoToHome registered');
                }
                
                if (typeof window.GameInterface.onGoToNextLevel === 'function') {
                    window.GameInterface.onGoToNextLevel(function() {
                        //console.log('[Famobi] onGoToNextLevel triggered');
                        if (typeof Module._famobi_on_gotonextlevel === 'function') {
                            Module._famobi_on_gotonextlevel();
                        }
                    });
                    //console.log('[Famobi] onGoToNextLevel registered');
                }
                
                if (typeof window.GameInterface.onGoToLevel === 'function') {
                    window.GameInterface.onGoToLevel(function(level) {
                        //console.log('[Famobi] onGoToLevel triggered, level=' + level);
                        if (typeof Module._famobi_on_gotolevel === 'function') {
                            Module._famobi_on_gotolevel(level);
                        }
                    });
                    //console.log('[Famobi] onGoToLevel registered');
                }

                if (typeof window.GameInterface.onGameOver === 'function') {
                    window.GameInterface.onGameOver(function() {
                        //console.log('[Famobi] onGameOver triggered');
                        if (typeof Module._famobi_on_gameover_event === 'function') {
                            Module._famobi_on_gameover_event();
                        }
                    });
                    //console.log('[Famobi] onGameOver registered');
                }

                if (typeof window.GameInterface.onQuitGame === 'function') {
                    window.GameInterface.onQuitGame(function() {
                        //console.log('[Famobi] onQuitGame triggered');
                        if (typeof Module._famobi_on_quitgame === 'function') {
                            Module._famobi_on_quitgame();
                        }
                    });
                    //console.log('[Famobi] onQuitGame registered');
                }

                if (typeof window.GameInterface.onRestartGame === 'function') {
                    window.GameInterface.onRestartGame(function() {
                        //console.log('[Famobi] onRestartGame triggered');
                        if (typeof Module._famobi_on_restartgame === 'function') {
                            Module._famobi_on_restartgame();
                        }
                    });
                    //console.log('[Famobi] onRestartGame registered');
                }

                // AUDIO-001: подписка на изменения mute
                try {
                    if (typeof window.GameInterface.onMuteStateChange === 'function') {
                        window.GameInterface.onMuteStateChange(function(muted){
                            var wantMute = !!muted;
                            Module.__PortalDesiredMute = wantMute;
                            if (Module.zfAudio && Module.zfAudio.masterGain) {
                                Module.zfAudio._portalMuted = wantMute;
                                if (wantMute) {
                                    if (typeof Module.zfAudio._portalPrevMaster !== 'number') {
                                        try { Module.zfAudio._portalPrevMaster = Module.zfAudio.masterGain.gain.value; } catch(_) { Module.zfAudio._portalPrevMaster = 1.0; }
                                    }
                                    try { Module.zfAudio.masterGain.gain.value = 0.0; } catch(_) {}
                                } else {
                                    var prev = (typeof Module.zfAudio._portalPrevMaster === 'number') ? Module.zfAudio._portalPrevMaster : 1.0;
                                    try { Module.zfAudio.masterGain.gain.value = prev; } catch(_) {}
                                    try { if (Module.zfAudio.ctx && Module.zfAudio.ctx.state === 'suspended') Module.zfAudio.ctx.resume(); } catch(_) {}
                                }
                            }
                        });
                    } else if (typeof window.GameInterface.onAudioStateChange === 'function') {
                        // Fallback: некоторые порталы используют onAudioStateChange
                        window.GameInterface.onAudioStateChange(function(state){
                            var wantMute = !!state;
                            Module.__PortalDesiredMute = wantMute;
                            if (Module.zfAudio && Module.zfAudio.masterGain) {
                                Module.zfAudio._portalMuted = wantMute;
                                if (wantMute) {
                                    if (typeof Module.zfAudio._portalPrevMaster !== 'number') {
                                        try { Module.zfAudio._portalPrevMaster = Module.zfAudio.masterGain.gain.value; } catch(_) { Module.zfAudio._portalPrevMaster = 1.0; }
                                    }
                                    try { Module.zfAudio.masterGain.gain.value = 0.0; } catch(_) {}
                                } else {
                                    var prev = (typeof Module.zfAudio._portalPrevMaster === 'number') ? Module.zfAudio._portalPrevMaster : 1.0;
                                    try { Module.zfAudio.masterGain.gain.value = prev; } catch(_) {}
                                }
                            }
                        });
                    }
                } catch (e) {
                    console.warn('[AUDIO-001] mute change registration failed', e);
                }

                // AUDIO-002: автоматический мут при переключении вкладки браузера
                try {
                    if (typeof window.GameInterface !== 'undefined' && 
                        typeof window.GameInterface.hasFeature === 'function' &&
                        window.GameInterface.hasFeature('visibilitychange')) {
                        
                        function onVisibilityChanged() {
                            try {
                                var isHidden = document.hidden || document.mozHidden || 
                                              document.webkitHidden || document.msHidden;
                                
                                if (!Module.zfAudio || !Module.zfAudio.masterGain) return;
                                
                                // Сохраняем состояние видимости отдельно от портального мута
                                var wasVisibilityMuted = Module.zfAudio._visibilityMuted || false;
                                Module.zfAudio._visibilityMuted = isHidden;
                                
                                if (isHidden && !wasVisibilityMuted) {
                                    // Вкладка скрыта - сохраняем текущую громкость и глушим
                                    if (typeof Module.zfAudio._visibilityPrevMaster !== 'number') {
                                        try {
                                            Module.zfAudio._visibilityPrevMaster = Module.zfAudio.masterGain.gain.value;
                                        } catch(_) {
                                            Module.zfAudio._visibilityPrevMaster = 1.0;
                                        }
                                    }
                                    try {
                                        Module.zfAudio.masterGain.gain.value = 0.0;
                                        //console.log('[Audio] Tab hidden - muted');
                                    } catch(_) {}
                                    
                                    // Приостанавливаем AudioContext
                                    try {
                                        if (Module.zfAudio.ctx && Module.zfAudio.ctx.state === 'running') {
                                            Module.zfAudio.ctx.suspend();
                                        }
                                    } catch(_) {}
                                    
                                } else if (!isHidden && wasVisibilityMuted) {
                                    // Вкладка показана - восстанавливаем громкость только если не замучено порталом
                                    if (!Module.zfAudio._portalMuted) {
                                        var prev = (typeof Module.zfAudio._visibilityPrevMaster === 'number') 
                                            ? Module.zfAudio._visibilityPrevMaster : 1.0;
                                        try {
                                            Module.zfAudio.masterGain.gain.value = prev;
                                            //console.log('[Audio] Tab visible - unmuted (restored to ' + prev + ')');
                                        } catch(_) {}
                                    }
                                    
                                    // Возобновляем AudioContext
                                    try {
                                        if (Module.zfAudio.ctx && Module.zfAudio.ctx.state === 'suspended') {
                                            Module.zfAudio.ctx.resume();
                                        }
                                    } catch(_) {}
                                }
                            } catch (e) {
                                console.warn('[Audio] visibilitychange handler error:', e);
                            }
                        }
                        
                        document.addEventListener('visibilitychange', onVisibilityChanged, false);
                        document.addEventListener('mozvisibilitychange', onVisibilityChanged, false);
                        document.addEventListener('webkitvisibilitychange', onVisibilityChanged, false);
                        document.addEventListener('msvisibilitychange', onVisibilityChanged, false);
                        
                        //console.log('[Audio] visibilitychange handler registered');
                    }
                } catch (e) {
                    console.warn('[AUDIO-002] visibilitychange registration failed', e);
                }
            }
            } catch (e) {
                console.warn('[Famobi] Failed to register navigation callbacks:', e);
            }
        };

        window.__ctr2_notifyFamobiPlayerReady = function () {
            if (window.__CTR2_FAMOBI_PLAYER_READY_DONE) return;
            window.__CTR2_FAMOBI_PLAYER_READY_DONE = true;
            try {
                if (window.GameInterface !== undefined &&
                    typeof window.GameInterface.playerReady === 'function') {
                    window.GameInterface.playerReady();
                    console.log('[Famobi] playerReady()');
                }
            } catch (e) {
                console.warn('[Famobi] Failed to call playerReady():', e);
            }
        };
    }
}

function applyDeferredUntarIfPossible() {
    try {
        if (!Module.__cacheReadyFlag)
            return;
        if (Module.__LoadAssetsExtractionDone)
            return;
        if (loadAssetsTarBuffer && !Module.__loadAssetsPreRunApplied) {
            console.log('[LoadAssets][Release] applying deferred untar');
            untarToFS(loadAssetsTarBuffer);
        }
    } catch (e) {
        console.warn('[LoadAssets][Release] applyDeferredUntarIfPossible error', e);
    }
}

function startLoadAssetsFetch(blocking) {
    if (!blocking && !Module.__cacheReadyFlag) {
        Module.__LoadAssetsLateFetchRequested = true;
        console.log('[LoadAssets][Release] startLoadAssetsFetch: defer (cache not ready)');
        return;
    }
    if (checkDoneFlagAndSet()) {
        console.log('[LoadAssets][Release] startLoadAssetsFetch: done flag -> skip');
        return;
    }
    if (Module.__loadAssetsPreloadStarted || self.__LOADASSETS_FETCH_IN_PROGRESS)
        return;
    Module.__loadAssetsPreloadStarted = true;
    if (blocking)
        Module.__LoadAssetsNeedBlocking = true;
    else
        Module.__LoadAssetsNeedBlocking = Module.__LoadAssetsNeedBlocking || false;
    if (blocking && typeof addRunDependency === 'function')
        addRunDependency('loadassets');
    self.__LOADASSETS_FETCH_IN_PROGRESS = true;
    console.log('[LoadAssets][Release] fetch start (blocking=' + (!!blocking) + ')');
    
    fetch('loadassets.tar.bin', {
        cache: 'default'
    })
    .then(async r => {
        if (!r.ok)
            throw new Error('HTTP ' + r.status);
        
        // Получаем размер для прогресса
        const contentLength = r.headers.get('content-length');
        const total = contentLength ? parseInt(contentLength, 10) : 0;
        
        let loaded = 0;
        const reader = r.body.getReader();
        const chunks = [];
        
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            loaded += value.length;
            
            // Обновляем прогресс загрузки (50% от общего прогресса)
            if (total > 0) {
                const downloadPercent = Math.floor((loaded / total) * 50);
                window.__ctr2_updateProgress('loadassets', downloadPercent);
            }
        }
        
        const bytes = new Uint8Array(chunks.reduce((acc, chunk) => acc + chunk.length, 0));
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.length;
        }
        
        return bytes.buffer;
    })
    .then(buf => {
        window.__ctr2_updateProgress('loadassets', 75);
        loadAssetsTarBuffer = BrotliDecode(new Uint8Array(buf)).buffer;
        window.__ctr2_updateProgress('loadassets', 100);
        console.log('[LoadAssets][Release] downloaded loadassets.tar.bin');
        applyDeferredUntarIfPossible();
    })
    .catch(e => {
        console.warn('[LoadAssets][Release] fetch failed', e);
        if (blocking && typeof removeRunDependency === 'function')
            removeRunDependency('loadassets');
    })
    .finally(() => {
        self.__LOADASSETS_FETCH_IN_PROGRESS = false;
    });
}

function ensureLateLoadAssets() {
    try {
        if (!Module.__cacheReadyFlag) {
            Module.__LoadAssetsLateFetchRequested = true;
            console.log('[LoadAssets][Release] ensureLateLoadAssets: defer (cache)');
            return;
        }
        if (checkDoneFlagAndSet())
            return;
        if (Module.__LoadAssetsExtractionDone)
            return;
        if (!Module.__loadAssetsPreRunApplied) {
            if (!Module.__loadAssetsPreloadStarted && !self.__LOADASSETS_FETCH_IN_PROGRESS) {
                console.log('[LoadAssets][Release] ensureLateLoadAssets: starting late fetch');
                startLoadAssetsFetch(false);
            } else if (loadAssetsTarBuffer) {
                applyDeferredUntarIfPossible();
            }
        }
    } catch (e) {
        console.warn('[LoadAssets][Release] ensureLateLoadAssets error', e);
    }
}

(function () {
    function receiveLate(e) {
        if (!e || !e.data)
            return;
        if (e.data === 'TUTORIAL_COMPLETED') {
            try {
                localStorage.setItem('tutorialCompleted', '1');
            } catch (_) {}
            startLoadAssetsFetch(false);
        }
    }
    if (typeof window !== 'undefined')
        window.addEventListener('message', receiveLate);
})();

let preloadedData = null;
(async() => {
    try {
        preloadedData = await fetchAndMaybeDecompress('ctr2.data.bin');
    } catch (e) {
        console.error('[Release] data preload failed', e);
    }
    const s = document.createElement('script');
    s.src = 'ctr2.js';
    document.body.appendChild(s);
})();

var Module = {
    preRun: [],
    postRun: [],
    print: function () {
        console.log([].slice.call(arguments).join(' '));
    },
    printErr: function () {
        console.error([].slice.call(arguments).join(' '));
    },
    canvas: (function () {
        var c = document.getElementById('canvas');
        c.addEventListener('webglcontextlost', function (e) {
            alert('FIXME: WebGL context lost, reload the page');
            e.preventDefault();
        }, false);
        return c;
    })(),
    setStatus: function () {},
    monitorRunDependencies: function () {},
    locateFile: function (name, dir) {
        return name.endsWith('.wasm') ? dir + 'ctr2.wasm.bin' : name.endsWith('.data') ? dir + 'ctr2.data.bin' : dir + name;
    },
    getPreloadedPackage: function (pkgName, pkgSize) {
        if (!preloadedData)
            throw new Error('preloadedData not ready');
        return preloadedData;
    }
};

if ("function" == typeof WebAssembly.instantiateStreaming) {
    const e = WebAssembly.instantiateStreaming;
    WebAssembly.instantiateStreaming = async function (t, n) {
        let a = await t;
        if ("br" === a.headers.get("content-encoding"))
            return e(Promise.resolve(a), n);
        const r = a.url,
        o = await fetchAndMaybeDecompress(r);
        return WebAssembly.instantiate(o, n)
    }
}
if ("function" == typeof Module.instantiateWasm) {
    Module.instantiateWasm;
    Module.instantiateWasm = async function (e, t) {
        let n = Module.locateFile("ctr2.wasm", ""),
        a = await fetchAndMaybeDecompress(n);
        return WebAssembly.instantiate(a, e).then((e => t(e.instance, e.module))), {}
    }
}
window.onerror = function (e) {
    console.log('onerror: ' + (e && e.message ? e.message : e));
};
Module.instantiateWasm = function (imports, successCallback) {
    fetchAndMaybeDecompress('ctr2.wasm.bin')
    .then(decoded => WebAssembly.instantiate(decoded, imports))
    .then(result => successCallback(result.instance, result.module))
    .catch(e => console.error('WASM instantiation failed:', e));
    return {}; // required dummy return
};