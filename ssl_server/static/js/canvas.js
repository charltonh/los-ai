/**
 * Canvas Window — History Viewer + Streaming Terminal
 * Shows per-task AI/agent conversation history (expandable pairs) and live streaming output.
 */

(function() {
    'use strict';

    // --- State ---
    let currentTaskId = null;
    let currentEntityPath = '';
    let currentHistory = [];
    let activeStreamId = null;
    let activeEventSource = null;
    let streamOutputBuffer = '';
    let streamThinkingBuffer = '';
    // Track the task the STREAM belongs to (may differ from currentTaskId if user switches tasks)
    let streamTaskId = null;
    let streamEntityPath = '';
    // Label shown in the title bar while the stream runs (e.g. "🦞 hermes")
    let streamLabel = '';
    let canvasMode = 'empty'; // 'empty' | 'history' | 'streaming'
    // Block to flash-highlight after the next render: {messageId, jobId}
    let pendingHighlight = null;
    // One-shot flag: when true the NEXT render pins the view to the newest
    // (bottom) block. Set when opening a task, when new content lands at the
    // bottom, and when one of the bottom two blocks is expanded — every other
    // render preserves the scroll position so the block the user is reading
    // never jumps away.
    let pinToBottom = false;
    // Direct callback — avoids CustomEvent dispatch issues entirely
    let _streamDoneCallback = null;

    // Track which pair indices are expanded
    const expandedPairs = new Set();

    // Duration of the notification flash-highlight (must match the CSS
    // animation on .canvas-pair-highlight)
    const HIGHLIGHT_MS = 3600;

    // How long the green check confirms that a flag was cleared before the
    // role icon returns to the blue person.
    const FLAG_CONFIRM_MS = 3000;

    // Role-icon glyphs — Font Awesome vector icons rather than emoji so they
    // render identically at 1080p and 4K. Emoji depend on the OS emoji font
    // and shrank to unreadable specks in the smaller (<3000px) canvas render.
    const ROLE_ICON_USER  = '<i class="fas fa-user"></i>';
    const ROLE_ICON_FLAG  = '<i class="fas fa-flag"></i>';
    const ROLE_ICON_CHECK = '<i class="fas fa-check"></i>';

    // --- DOM ---
    const canvasWindow  = document.getElementById('additional-window');
    const canvasTitle   = document.getElementById('canvas-title');
    const canvasContent = canvasWindow ? canvasWindow.querySelector('.window-content') : null;

    // Replace the static placeholder with our managed content — once only.
    // Returns true when the markup had to be rebuilt (another view, e.g. the
    // agenda.js file viewer, had replaced .window-content).
    function initCanvas() {
        if (!canvasContent) return false;

        // loadTask() runs on every task/entity switch. Rebuilding the markup on
        // each call would destroy the rendered conversation (and the expanded
        // blocks) even when there is nothing new to load — e.g. re-selecting the
        // task that is already on screen.
        let rebuilt = false;
        if (!document.getElementById('canvas-body')) {
            buildCanvasMarkup();
            bindHistoryEvents();
            rebuilt = true;
        }

        // Title-bar collapse-all / expand-all buttons
        bindTitleBarControls();
        return rebuilt;
    }

    function buildCanvasMarkup() {
        canvasContent.innerHTML = `
            <div id="canvas-body" class="canvas-body">
                <div id="canvas-empty-state" class="canvas-empty">
                    <i class="fas fa-file-alt"></i>
                    <p>Select a task to view its AI conversation history.</p>
                </div>
                <div id="canvas-history" class="canvas-history" style="display:none"></div>
                <div id="canvas-stream" class="canvas-stream" style="display:none">
                    <div id="canvas-stream-thinking" class="canvas-stream-thinking" style="display:none"></div>
                    <div id="canvas-stream-output" class="canvas-stream-output"></div>
                    <div id="canvas-stream-status" class="canvas-stream-status">
                        <span class="canvas-stream-spinner"><i class="fas fa-spinner fa-spin"></i></span>
                        <span id="canvas-stream-status-text">Waiting for response...</span>
                    </div>
                </div>
            </div>
        `;
    }

    // Event delegation for expanding/collapsing pairs + copy/delete buttons
    function bindHistoryEvents() {
        const histEl = document.getElementById('canvas-history');
        if (histEl) {
            histEl.addEventListener('click', function(e) {
                // Handle the role icon: flag/unflag the block without
                // expanding it.
                const flagIcon = e.target.closest('.canvas-pair-role-icon');
                if (flagIcon) {
                    e.preventDefault();
                    e.stopPropagation();
                    toggleFlag(flagIcon);
                    return;
                }

                // Handle copy buttons
                const copyBtn = e.target.closest('.canvas-copy-btn');
                if (copyBtn) {
                    e.stopPropagation();
                    handleCopy(copyBtn);
                    return;
                }

                // Handle delete buttons
                const deleteBtn = e.target.closest('.canvas-delete-btn');
                if (deleteBtn) {
                    e.stopPropagation();
                    handleDelete(deleteBtn);
                    return;
                }

                // Handle header toggle (but not when clicking inside body content)
                const header = e.target.closest('.canvas-pair-header');
                if (!header) return;
                // Don't toggle if the click was on a copy or delete button (already handled above)
                if (e.target.closest('.canvas-copy-btn')) return;
                if (e.target.closest('.canvas-delete-btn')) return;
                const pair = header.closest('.canvas-pair');
                if (!pair) return;
                const idx = parseInt(pair.dataset.pairIdx, 10);
                if (isNaN(idx)) return;
                togglePair(idx);
            });

            // Keyboard access for the role icon (it is focusable and acts as
            // a button) — Enter/Space must flag, not expand the block.
            histEl.addEventListener('keydown', function(e) {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                const flagIcon = e.target.closest('.canvas-pair-role-icon');
                if (!flagIcon) return;
                e.preventDefault();
                e.stopPropagation();
                toggleFlag(flagIcon);
            });
        }
    }

    // --- Public API ---
    window.canvasAPI = {
        /**
         * Show a task's history in the canvas.
         * opts (optional) may carry {messageId, jobId} (or snake_case) taken
         * from a notification click — that block is expanded, scrolled to and
         * flash-highlighted once the history has rendered.
         */
        loadTask: function(taskId, entityPath, opts) {
            // A rebuild means another view (the canvas file viewer) had taken
            // over the window, so the history has to be rendered again below
            // even for the "already shown" no-op.
            const rebuilt = initCanvas();

            // Re-selecting the task that is already on screen while its stream
            // runs is a no-op: don't wipe the expanded blocks or re-fetch.
            const alreadyShown = currentTaskId === taskId &&
                                 (entityPath || '') === (currentEntityPath || '');
            // Switching BACK to a task whose stream is still running must fall
            // through and reload its history — otherwise the canvas keeps
            // showing the task we just came from until the response lands.
            if (activeStreamId && streamTaskId === taskId && alreadyShown && !rebuilt) return;

            // DON'T kill an active stream — let it complete and save in the background.
            // The stream uses streamTaskId (independent of currentTaskId).
            // Only close if the stream is truly orphaned (no stream id but eventSource open).
            if (!activeStreamId && activeEventSource) {
                activeEventSource.close();
                activeEventSource = null;
            }

            currentTaskId = taskId;
            currentEntityPath = entityPath || '';
            expandedPairs.clear();
            pendingHighlight = normalizeHighlight(opts);

            if (!taskId) { showEmpty(); return; }
            // If this task's stream is still running, keep the title's running
            // indicator (the history is shown below it, stream output stays
            // buffered in the background).
            const streamingThisTask = !!(activeStreamId && streamTaskId === taskId);
            updateCanvasTitle(taskId, streamingThisTask,
                streamingThisTask ? streamLabel : null, currentEntityPath);
            // Opening a task starts the view at the newest entry.
            pinToBottom = true;
            loadHistory(taskId, entityPath);
        },

        clearTask: function() {
            stopStream();
            initCanvas();
            currentTaskId = null;
            currentEntityPath = '';
            currentHistory = [];
            expandedPairs.clear();
            pendingHighlight = null;
            showEmpty();
            if (canvasTitle) canvasTitle.innerHTML = '<i class="fas fa-file-alt"></i> Canvas';
        },

        startStream: function(streamId, label, taskId, entityPath, configType, onDone) {
            if (taskId && taskId !== currentTaskId) {
                currentTaskId = taskId;
                currentEntityPath = entityPath || '';
            }
            activeStreamId = streamId;
            // Store the stream's own task context — won't change even if user navigates
            streamTaskId = taskId || currentTaskId;
            streamEntityPath = entityPath || currentEntityPath;
            streamOutputBuffer = '';
            streamThinkingBuffer = '';
            // Store direct callback — bypasses CustomEvent entirely
            _streamDoneCallback = (typeof onDone === 'function') ? onDone : null;

            const icon = configType === 'agent' ? '🦞' : '🧠';
            // Kept so switching back to this task re-shows the running indicator
            streamLabel = label ? `${icon} ${label}` : '';
            // Update title to show streaming — but keep the history visible (don't wipe it)
            updateCanvasTitle(currentTaskId, true, streamLabel, currentEntityPath);
            // Don't call showStream() — history stays visible while the stream runs in background
            connectSSE(streamId, label, configType);
        },

        refreshHistory: function() {
            if (currentTaskId && canvasMode !== 'streaming') {
                loadHistory(currentTaskId, currentEntityPath);
            }
        },

        /**
         * Reload history AND auto-expand the last pair.
         * forTaskId: the task whose history was just saved (from ai.js doneHandler).
         * Only updates the canvas if forTaskId is what the user is currently viewing.
         * Called by ai.js after the assistant response has been saved.
         */
        refreshAndExpandLast: async function(forTaskId) {
            // Always try to refresh the target task if specified
            const targetId   = forTaskId || currentTaskId;
            const targetPath = (forTaskId === currentTaskId || !forTaskId)
                ? currentEntityPath : '';

            if (!targetId) return;

            // Fetch the history for the completed task
            try {
                const params = new URLSearchParams({ path: targetPath });
                const resp = await fetch(`/api/project/${encodeURIComponent(targetId)}/history?${params}`);
                const hist = resp.ok ? await resp.json() : [];

                // Only update the canvas display if the user is still viewing this task
                if (targetId === currentTaskId) {
                    currentHistory = hist;
                    canvasMode = 'history';
                    const pairs = buildPairs(currentHistory);
                    if (pairs.length > 0) {
                        // The newly saved/expanded pair is the bottom block, so
                        // it is fine (and expected) to stay pinned to the bottom.
                        expandedPairs.add(pairs.length - 1);
                        pinToBottom = true;
                    }
                    renderHistory();
                }
            } catch(e) {
                // Silently ignore — history display is non-critical
            }
        },

        getCurrentTaskId: function() { return currentTaskId; },
        getCurrentEntityPath: function() { return currentEntityPath; },

        /**
         * Hide the title-bar collapse/expand buttons. agenda.js calls this when
         * the canvas switches to the file viewer, where they would do nothing.
         */
        hideTitleBarControls: function() { setTitleBarControlsVisible(false); },

        /**
         * Strip the leading tool-activity transcript Hermes prints on stdout
         * (the ``│ path`` / ``│ @@`` / ``│ +`` diff block) from a reply.
         * Shared with ai.js so the AI window shows the same clean text.
         */
        stripAgentActivity: stripAgentActivity,

        /**
         * Remove trailing [[FLAG]] / [[FLAG: note]] marker lines from text
         * for display; the server strips them before saving the reply.
         */
        stripFlagMarker: stripFlagMarker
    };

    // --- History Loading ---
    async function loadHistory(taskId, entityPath) {
        try {
            const params = new URLSearchParams({ path: entityPath || '' });
            const resp = await fetch(`/api/project/${encodeURIComponent(taskId)}/history?${params}`);
            currentHistory = resp.ok ? await resp.json() : [];
        } catch (e) {
            currentHistory = [];
        }
        renderHistory();
    }

    // --- History Rendering (expandable pairs) ---
    function renderHistory() {
        const histEl = document.getElementById('canvas-history');
        if (!histEl) return;

        // Consume the pin request exactly once. Any render that is not a fresh
        // load / new bottom content must preserve the current scroll position.
        const shouldPinToBottom = pinToBottom;
        pinToBottom = false;

        if (!currentHistory || currentHistory.length === 0) {
            pendingHighlight = null;   // nothing to reveal
            showEmpty();
            return;
        }

        showHistoryMode();

        // Build conversation pairs: [{user, assistant}]
        // A "pair" is a user message plus the immediately following assistant message.
        // Orphaned assistant messages (no preceding user) are also shown.
        const pairs = buildPairs(currentHistory);

        // Resolve which pair a notification click asked us to reveal
        let highlightIdx = -1;
        if (pendingHighlight) {
            for (let i = pairs.length - 1; i >= 0; i--) {
                if (pairMatchesHighlight(pairs[i])) { highlightIdx = i; break; }
            }
            // Expand it so the response content is visible, not just the header
            if (highlightIdx >= 0) expandedPairs.add(highlightIdx);
        }

        let html = '';
        let lastDate = '';

        pairs.forEach((pair, idx) => {
            const anchorMsg = pair.user || pair.assistant;
            const ts = anchorMsg && anchorMsg.timestamp ? new Date(anchorMsg.timestamp) : null;
            const dateStr = ts ? ts.toLocaleDateString(undefined, {weekday:'short', year:'numeric', month:'short', day:'numeric'}) : '';

            if (dateStr && dateStr !== lastDate) {
                html += `<div class="canvas-date-separator">${escHtml(dateStr)}</div>`;
                lastDate = dateStr;
            }

            const timeStr = ts ? ts.toLocaleTimeString(undefined, {hour:'2-digit', minute:'2-digit'}) : '';
            const label   = anchorMsg ? (anchorMsg.label || '') : '';
            const ctype   = anchorMsg ? (anchorMsg.type || 'llm') : 'llm';

            // Summary line: first line of user prompt (or assistant content if orphan)
            const summarySource = pair.user ? pair.user.content
                : (pair.assistant ? stripAgentActivity(pair.assistant.content) : '');
            const summaryLine   = (summarySource || '').split('\n')[0].trim();
            const summary       = summaryLine.length > 120 ? summaryLine.substring(0, 120) + '…' : summaryLine;

            const hasResponse  = !!pair.assistant;
            const isExpanded   = expandedPairs.has(idx);
            const toggleArrow  = hasResponse ? `<span class="canvas-pair-arrow">${isExpanded ? '▲' : '▼'}</span>` : '';
            const labelBadge   = label ? `<span class="canvas-label-badge">${escHtml(label)}</span>` : '';

            // The role icon doubles as the flag toggle for this block. A block
            // counts as flagged when either its prompt or its reply is flagged
            // (AI callbacks flag their own response).
            const flagNote = (pair.user && pair.user.flag_note) || (pair.assistant && pair.assistant.flag_note) || '';
            const isFlagged = !!((pair.user && pair.user.flagged) || (pair.assistant && pair.assistant.flagged));
            const flagTitle = isFlagged
                ? ('Flagged' + (flagNote ? ': ' + flagNote : '') + ' — click to clear')
                : 'Flag this action item';
            const roleIcon  = isFlagged
                ? `<span class="canvas-pair-role-icon canvas-pair-role-icon-flagged" role="button" tabindex="0" title="${escAttr(flagTitle)}">${ROLE_ICON_FLAG}</span>`
                : `<span class="canvas-pair-role-icon" role="button" tabindex="0" title="Flag this action item">${ROLE_ICON_USER}</span>`;

            // ── Header (always visible, clickable if there's a response) ──
            // When expanded with a user prompt, show the full prompt in the header
            const deleteBtn = isExpanded
                ? `<button class="canvas-delete-btn" data-delete-idx="${idx}" title="Delete this entry"><i class="fas fa-trash"></i></button>`
                : '';
            const headerPrompt = isExpanded && pair.user && pair.user.content
                ? `<span class="canvas-pair-summary canvas-pair-summary-expanded">${formatContent(pair.user.content)}</span>
                   <button class="canvas-copy-btn" data-copy-idx="${idx}" data-copy-role="user" title="Copy prompt">📋 Copy</button>`
                : `<span class="canvas-pair-summary">${escHtml(summary)}</span>`;

            html += `
                <div class="canvas-pair${isExpanded ? ' canvas-pair-expanded' : ''}${idx === highlightIdx ? ' canvas-pair-highlight' : ''}" data-pair-idx="${idx}">
                    <div class="canvas-pair-header${hasResponse ? ' canvas-pair-clickable' : ''}">
                        ${roleIcon}
                        ${headerPrompt}
                        ${!isExpanded ? labelBadge : ''}
                        <span class="canvas-pair-time">${escHtml(timeStr)}</span>
                        ${toggleArrow}
                        ${deleteBtn}
                    </div>
            `;

            // ── Expanded body ──
            if (isExpanded) {
                html += `<div class="canvas-pair-body">`;

                // Full assistant response (user prompt is now in the header)
                if (pair.assistant) {
                    const aIcon  = ctype === 'agent' ? '🦞' : '🧠';
                    const aLabel = pair.assistant.label || label;
                    const rc     = pair.assistant.returncode;
                    const rcBadge = (rc != null && rc !== 0)
                        ? `<span class="canvas-rc-error">exit ${rc}</span>` : '';

                    html += `
                        <div class="canvas-pair-section canvas-pair-section-assistant">
                            <div class="canvas-pair-section-label">
                                ${aIcon} AI Response
                                ${aLabel ? `<span class="canvas-label-badge" style="margin-left:0.3rem">${escHtml(aLabel)}</span>` : ''}
                                ${rcBadge}
                                <button class="canvas-copy-btn" data-copy-idx="${idx}" data-copy-role="assistant" title="Copy response">📋 Copy</button>
                            </div>
                            <div class="canvas-pair-section-content canvas-response-text">${formatContent(stripAgentActivity(pair.assistant.content))}</div>
                        </div>
                    `;
                } else if (!pair.user) {
                    html += `<div class="canvas-pair-pending">⏳ Response pending…</div>`;
                }

                html += `</div>`; // canvas-pair-body
            }

            html += `</div>`; // canvas-pair
        });

        histEl.innerHTML = html;

        // Collapse-all / expand-all availability follows the rendered blocks
        syncTitleBarButtons();

        // If no pairs expanded yet, auto-expand the last one
        if (expandedPairs.size === 0 && pairs.length > 0) {
            // Don't auto-expand — let the user click
        }

        if (highlightIdx >= 0) {
            // Bring the requested block into view; the CSS animation on
            // .canvas-pair-highlight fades the highlight out on its own.
            const target = histEl.querySelector(`.canvas-pair[data-pair-idx="${highlightIdx}"]`);
            if (target) {
                // scrollIntoView with block:'center' works for both the canvas
                // scroll container and the page, so the block is always visible.
                try {
                    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
                } catch (e) {
                    target.scrollIntoView();
                }
                // Drop the class once the flash animation has finished so a
                // later re-render (e.g. SSE refresh) starts clean.
                window.setTimeout(function() {
                    target.classList.remove('canvas-pair-highlight');
                }, HIGHLIGHT_MS);
            }
        } else if (shouldPinToBottom) {
            // Fresh history load (or new content at the bottom): start at the
            // newest block. Every other re-render leaves the view untouched.
            histEl.scrollTop = histEl.scrollHeight;
        }

        // The highlight applies to this render only
        pendingHighlight = null;
    }

    /**
     * Normalise a highlight request coming from a notification click.
     * Accepts camelCase or snake_case keys; returns null when nothing to match.
     */
    function normalizeHighlight(opts) {
        if (!opts || typeof opts !== 'object') return null;
        const messageId = opts.messageId || opts.message_id || '';
        const jobId     = opts.jobId || opts.job_id || '';
        if (!messageId && !jobId) return null;
        return { messageId: String(messageId), jobId: String(jobId) };
    }

    /** True if either message of a pair matches the pending highlight. */
    function pairMatchesHighlight(pair) {
        if (!pendingHighlight) return false;
        return [pair.user, pair.assistant].some(function(m) {
            if (!m) return false;
            if (pendingHighlight.messageId && m.id === pendingHighlight.messageId) return true;
            if (pendingHighlight.jobId && m.job_id === pendingHighlight.jobId) return true;
            return false;
        });
    }

    // Build pairs from flat history array
    function buildPairs(history) {
        const pairs = [];
        let i = 0;
        while (i < history.length) {
            const msg = history[i];
            if (msg.role === 'user') {
                const pair = { user: msg, assistant: null };
                if (i + 1 < history.length && history[i + 1].role === 'assistant') {
                    pair.assistant = history[i + 1];
                    i += 2;
                } else {
                    i += 1;
                }
                pairs.push(pair);
            } else if (msg.role === 'assistant') {
                // Orphaned assistant response
                pairs.push({ user: null, assistant: msg });
                i += 1;
            } else {
                i += 1;
            }
        }
        return pairs;
    }

    // Map a rendered pair index back to its position in the flat history
    // array. Mirrors buildPairs(): a user prompt takes the following assistant
    // reply with it, orphaned assistant messages stand alone, and other roles
    // are skipped. Returns {startIdx, count} or null when not found.
    function locatePairInHistory(idx) {
        if (!currentHistory) return null;
        let pairIdx = 0;
        let i = 0;
        while (i < currentHistory.length) {
            const msg = currentHistory[i];
            if (msg.role === 'user') {
                const hasAssistant = i + 1 < currentHistory.length &&
                                     currentHistory[i + 1].role === 'assistant';
                if (pairIdx === idx) {
                    return { startIdx: i, count: hasAssistant ? 2 : 1 };
                }
                i += hasAssistant ? 2 : 1;
                pairIdx++;
            } else if (msg.role === 'assistant') {
                if (pairIdx === idx) return { startIdx: i, count: 1 };
                i += 1;
                pairIdx++;
            } else {
                i += 1;
            }
        }
        return null;
    }

    // Reflect a block's flagged state on its role icon. Clearing a flag shows
    // a short green check before the icon returns to the blue person; that
    // transient state is never persisted.
    function setRoleIconState(iconEl, flagged, opts) {
        if (!iconEl) return;
        opts = opts || {};

        if (iconEl._flagConfirmTimer) {
            clearTimeout(iconEl._flagConfirmTimer);
            iconEl._flagConfirmTimer = null;
        }

        iconEl.classList.toggle('canvas-pair-role-icon-flagged', !!flagged);
        iconEl.classList.remove('canvas-pair-role-icon-confirm');

        if (flagged) {
            iconEl.innerHTML = ROLE_ICON_FLAG;
            iconEl.title = 'Flagged — click to clear';
            return;
        }

        if (opts.confirm) {
            iconEl.innerHTML = ROLE_ICON_CHECK;
            iconEl.title = 'Flag cleared';
            iconEl.classList.add('canvas-pair-role-icon-confirm');
            iconEl._flagConfirmTimer = window.setTimeout(function() {
                iconEl._flagConfirmTimer = null;
                // A re-render may have replaced this node; the fresh render
                // already shows the blue person, so there is nothing to do.
                if (!iconEl.isConnected) return;
                iconEl.classList.remove('canvas-pair-role-icon-confirm');
                iconEl.innerHTML = ROLE_ICON_USER;
                iconEl.title = 'Flag this action item';
            }, FLAG_CONFIRM_MS);
            return;
        }

        iconEl.innerHTML = ROLE_ICON_USER;
        iconEl.title = 'Flag this action item';
    }

    // Toggle the flag on a block's anchor message. Invoked from the role icon;
    // the click handler returns before the header toggle so the block never
    // expands. The marker is stored as `flagged: true` on the history entry.
    async function toggleFlag(iconEl) {
        if (!currentHistory || !currentTaskId || !iconEl) return;
        if (iconEl.dataset.flagBusy === '1') return;

        const pairEl = iconEl.closest('.canvas-pair');
        if (!pairEl) return;
        const idx = parseInt(pairEl.dataset.pairIdx, 10);
        if (isNaN(idx)) return;

        const pairs = buildPairs(currentHistory);
        if (idx < 0 || idx >= pairs.length) return;

        // A block is anchored by its user prompt, or by the orphaned assistant
        // reply when there is no prompt.
        const pair = pairs[idx];
        const anchorMsg = pair.user || pair.assistant;
        if (!anchorMsg) return;

        const location = locatePairInHistory(idx);
        if (!location) return;

        // A block can be flagged on its anchor message (manual flag) or on the
        // assistant reply (AI/agent callback flag). Collect whichever entries
        // are flagged so clearing removes them all in one request.
        const pairMembers = [pair.user, pair.assistant].filter(Boolean);
        const flaggedMembers = pairMembers.filter(function(m) { return !!m.flagged; });
        const wasFlagged = flaggedMembers.length > 0;
        const willFlag = !wasFlagged;
        const snapshot = pairMembers.map(function(m) {
            return { msg: m, flagged: !!m.flagged, note: m.flag_note };
        });

        // Optimistic update: the icon and local history change immediately,
        // then the server write confirms it.
        if (willFlag) {
            anchorMsg.flagged = true;
            delete anchorMsg.flag_note;
        } else {
            flaggedMembers.forEach(function(m) {
                delete m.flagged;
                delete m.flag_note;
            });
        }
        setRoleIconState(iconEl, willFlag, { confirm: !willFlag });

        iconEl.dataset.flagBusy = '1';
        try {
            const params = new URLSearchParams({ path: currentEntityPath || '' });
            const payload = { flagged: willFlag };
            if (willFlag) {
                payload.id = anchorMsg.id || null;
                payload.index = location.startIdx;
            } else {
                const memberIds = flaggedMembers.map(function(m) { return m.id; }).filter(Boolean);
                if (memberIds.length) {
                    payload.ids = memberIds;
                } else {
                    payload.id = (flaggedMembers[0] && flaggedMembers[0].id) || anchorMsg.id || null;
                    payload.index = location.startIdx;
                }
            }
            const resp = await fetch(`/api/project/${encodeURIComponent(currentTaskId)}/history/flag?${params}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await resp.json().catch(function() { return {}; });
            if (!resp.ok || !data.success) {
                throw new Error(data.error || resp.statusText || 'Server error');
            }
        } catch (err) {
            // Roll the local state and the icon back to what they were.
            snapshot.forEach(function(s) {
                if (s.flagged) {
                    s.msg.flagged = true;
                    if (s.note) s.msg.flag_note = s.note;
                } else {
                    delete s.msg.flagged;
                    delete s.msg.flag_note;
                }
            });
            setRoleIconState(iconEl, wasFlagged, { confirm: false });
            console.error('[canvas] flag update failed:', err);
            alert('Failed to update flag: ' + (err.message || 'Server error'));
        } finally {
            delete iconEl.dataset.flagBusy;
        }
    }

    // Toggle expand/collapse of a pair by re-rendering.
    // The view is anchored to the toggled block so expanding/collapsing it never
    // yanks the user down to the bottom of the canvas — with one exception:
    // opening one of the bottom two blocks reveals content below the fold, so
    // that case follows it down and stays pinned to the bottom.
    function togglePair(idx) {
        const histEl = document.getElementById('canvas-history');
        // Remember where the block sits on screen before the re-render
        let anchorTop = null;
        if (histEl) {
            const before = histEl.querySelector(`.canvas-pair[data-pair-idx="${idx}"]`);
            if (before) anchorTop = before.getBoundingClientRect().top;
        }

        const willExpand = !expandedPairs.has(idx);
        if (willExpand) {
            expandedPairs.add(idx);
        } else {
            expandedPairs.delete(idx);
        }

        // Only expanding one of the bottom two blocks re-locks the view to the
        // bottom — those are the two whose content lands at/below the fold.
        const pairs = currentHistory ? buildPairs(currentHistory) : [];
        const isBottomBlock = pairs.length > 0 && idx >= pairs.length - 2;
        const shouldPin = willExpand && isBottomBlock;
        pinToBottom = shouldPin;
        renderHistory();

        // Otherwise put the block back exactly where it was (collapsing content
        // above it or clamping the scroll offset can otherwise shift it).
        if (!shouldPin && histEl && anchorTop !== null) {
            const after = histEl.querySelector(`.canvas-pair[data-pair-idx="${idx}"]`);
            if (after) histEl.scrollTop += after.getBoundingClientRect().top - anchorTop;
        }
    }

    // --- Title-bar controls (collapse all / expand all) ---

    // Re-render without losing the reader's place: remember where the first
    // visible block sits on screen and put it back in the same spot. Same
    // anchoring idea togglePair() uses for a single block.
    function renderAnchoredToFirstVisible() {
        const histEl = document.getElementById('canvas-history');
        let anchorIdx = null;
        let anchorTop = 0;
        if (histEl) {
            const boxTop = histEl.getBoundingClientRect().top;
            const blocks = histEl.querySelectorAll('.canvas-pair');
            for (let i = 0; i < blocks.length; i++) {
                const rect = blocks[i].getBoundingClientRect();
                if (rect.bottom > boxTop + 1) {
                    anchorIdx = blocks[i].dataset.pairIdx;
                    anchorTop = rect.top;
                    break;
                }
            }
        }

        pinToBottom = false;
        renderHistory();

        if (histEl && anchorIdx !== null) {
            const after = histEl.querySelector(`.canvas-pair[data-pair-idx="${anchorIdx}"]`);
            if (after) histEl.scrollTop += after.getBoundingClientRect().top - anchorTop;
        }
    }

    // Collapse every conversation block. Only headers are left afterwards, so
    // show the compacted list from the top instead of chasing a scroll offset
    // that no longer points at anything meaningful.
    function collapseAllPairs() {
        if (!currentHistory || currentHistory.length === 0) return;
        if (expandedPairs.size === 0) return;   // nothing open — nothing to do
        expandedPairs.clear();
        pinToBottom = false;
        renderHistory();
        const histEl = document.getElementById('canvas-history');
        if (histEl) histEl.scrollTop = 0;
    }

    // Expand every block that actually has a response to reveal — pending
    // prompts stay collapsed, exactly like the per-block toggle affordance.
    function expandAllPairs() {
        if (!currentHistory || currentHistory.length === 0) return;
        let changed = false;
        buildPairs(currentHistory).forEach(function(pair, idx) {
            if (pair.assistant && !expandedPairs.has(idx)) {
                expandedPairs.add(idx);
                changed = true;
            }
        });
        if (!changed) return;
        renderAnchoredToFirstVisible();
    }

    // The collapse-all / expand-all buttons only exist while the canvas shows
    // conversation blocks: hidden on an empty canvas and while the canvas file
    // viewer (agenda.js) has a file open, where they would have nothing to act on.
    function syncTitleBarButtons() {
        const hasBlocks = !!(currentHistory && currentHistory.length > 0 &&
                             buildPairs(currentHistory).length > 0);
        setTitleBarControlsVisible(hasBlocks);
    }

    function setTitleBarControlsVisible(visible) {
        const boxes = document.querySelectorAll('#additional-window .canvas-title-controls');
        for (let i = 0; i < boxes.length; i++) {
            boxes[i].classList.toggle('canvas-title-controls-visible', !!visible);
        }
    }

    // initCanvas() can run repeatedly, so only bind each handler once.
    function bindTitleBarControls() {
        const collapseBtn = document.getElementById('canvas-collapse-all-btn');
        if (collapseBtn && !collapseBtn.dataset.controlsBound) {
            collapseBtn.dataset.controlsBound = '1';
            collapseBtn.addEventListener('click', collapseAllPairs);
        }
        const expandBtn = document.getElementById('canvas-expand-all-btn');
        if (expandBtn && !expandBtn.dataset.controlsBound) {
            expandBtn.dataset.controlsBound = '1';
            expandBtn.addEventListener('click', expandAllPairs);
        }
        syncTitleBarButtons();
    }

    // Delete a conversation pair from history after confirmation
    async function handleDelete(btn) {
        const idx = parseInt(btn.dataset.deleteIdx, 10);
        if (isNaN(idx) || !currentHistory || !currentTaskId) return;

        const pairs = buildPairs(currentHistory);
        if (idx >= pairs.length) return;

        const pair = pairs[idx];
        const summaryLine = (pair.user ? pair.user.content : (pair.assistant ? pair.assistant.content : '')).split('\n')[0].trim();
        const preview = summaryLine.length > 60 ? summaryLine.substring(0, 60) + '…' : summaryLine;

        if (!confirm(`Delete this conversation entry?\n\n"${preview}"\n\nThis cannot be undone.`)) {
            return;
        }

        // Compute the start index and count in the flat history array
        const location = locatePairInHistory(idx);
        if (!location) {
            console.warn('[canvas] Could not locate pair in flat history');
            return;
        }
        const startIdx = location.startIdx;
        const count = location.count;

        try {
            const params = new URLSearchParams({ path: currentEntityPath || '' });
            const resp = await fetch(`/api/project/${encodeURIComponent(currentTaskId)}/history/entry?${params}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ start_idx: startIdx, count: count })
            });
            const data = await resp.json();
            if (!resp.ok || !data.success) {
                console.error('[canvas] delete failed:', data.error || resp.statusText);
                alert('Failed to delete entry: ' + (data.error || 'Server error'));
                return;
            }
            // Remove from local state and re-render
            currentHistory.splice(startIdx, count);
            expandedPairs.delete(idx);
            // Adjust expanded indices above the deleted pair
            const newExpanded = new Set();
            expandedPairs.forEach(function(oldIdx) {
                if (oldIdx < idx) {
                    newExpanded.add(oldIdx);
                } else if (oldIdx > idx) {
                    newExpanded.add(oldIdx - 1);
                }
            });
            expandedPairs.clear();
            newExpanded.forEach(function(v) { expandedPairs.add(v); });
            renderHistory();
        } catch (e) {
            console.error('[canvas] delete error:', e);
            alert('Failed to delete entry. See console for details.');
        }
    }

    // Copy raw text from a prompt/response section to clipboard
    function handleCopy(btn) {
        const idx  = parseInt(btn.dataset.copyIdx, 10);
        const role = btn.dataset.copyRole; // 'user' or 'assistant'
        if (isNaN(idx) || !currentHistory) return;

        const pairs = buildPairs(currentHistory);
        if (idx >= pairs.length) return;

        const pair = pairs[idx];
        let rawText = '';
        if (role === 'user' && pair.user && pair.user.content) {
            rawText = pair.user.content;
        } else if (role === 'assistant' && pair.assistant && pair.assistant.content) {
            // Copy the answer only — not the agent's internal activity transcript.
            rawText = stripAgentActivity(pair.assistant.content);
        }

        if (!rawText) return;

        navigator.clipboard.writeText(rawText).then(function() {
            const orig = btn.innerHTML;
            btn.innerHTML = '✅ Copied!';
            btn.style.color = '#47b881';
            btn.style.fontWeight = '600';
            setTimeout(function() {
                btn.innerHTML = orig;
                btn.style.color = '';
                btn.style.fontWeight = '';
            }, 1500);
        }).catch(function(err) {
            console.warn('[canvas] copy failed:', err);
            btn.innerHTML = '❌ Failed';
            setTimeout(function() { btn.innerHTML = '📋 Copy'; }, 1500);
        });
    }

    // Format message content for display (markdown-lite)
    function formatContent(text) {
        if (!text) return '<em style="opacity:0.4">(empty)</em>';
        let escaped = escHtml(text);
        // Fenced code blocks
        escaped = escaped.replace(/```([^`]*?)```/gs, '<pre class="canvas-code">$1</pre>');
        // Inline code
        escaped = escaped.replace(/`([^`\n]+)`/g, '<code>$1</code>');
        // Bold **text**
        escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        // Line breaks
        escaped = escaped.replace(/\n/g, '<br>');
        return escaped;
    }

    // Hermes prefixes its reply with the tool-activity transcript it rendered
    // while working — files written and their diffs — each line behind a
    // box-drawing gutter ("│ path", "│ @@ ... @@", "│ + ...").  New responses
    // are cleaned in aicall.py, but entries already in history.json still
    // carry that block, so drop it here too and only ever show the answer.
    // Mirrors _strip_agent_activity() in aicall/aicall.py.
    const AGENT_ACTIVITY_GUTTER = '\u2502';
    const AGENT_ACTIVITY_MIN_GUTTER_RATIO = 0.75;
    const AGENT_ACTIVITY_MIN_LINES = 4;

    function stripAgentActivity(text) {
        if (!text) return '';
        const lines = String(text).split('\n');
        let first = -1;
        let last = -1;
        let count = 0;
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].replace(/^\s+/, '').startsWith(AGENT_ACTIVITY_GUTTER)) {
                if (first < 0) first = i;
                last = i;
                count++;
            }
        }
        // Not a leading activity block: leave the text untouched.
        if (count < AGENT_ACTIVITY_MIN_LINES || first !== 0) return text;
        const block = lines.slice(0, last + 1);
        const head = block[0].replace(/^\s+/, '').slice(AGENT_ACTIVITY_GUTTER.length).trim();
        // Hermes opens the block with the file it touched (a path) and the
        // block carries diff hunks.  Require both, so an answer that merely
        // starts with a table (even one holding a path) is left alone.
        if (head.indexOf('/') < 0 || !block.some(function(l) { return l.indexOf('@@') >= 0; })) {
            return text;
        }
        if (count / (last + 1) < AGENT_ACTIVITY_MIN_GUTTER_RATIO) return text;
        const remainder = lines.slice(last + 1);
        while (remainder.length && !remainder[0].trim()) remainder.shift();
        return remainder.join('\n').trim();
    }

    // --- Streaming ---
    function connectSSE(streamId, label, configType) {
        if (activeEventSource) activeEventSource.close();

        const outEl    = document.getElementById('canvas-stream-output');
        const thinkEl  = document.getElementById('canvas-stream-thinking');
        const statusEl = document.getElementById('canvas-stream-status-text');

        if (outEl) outEl.innerHTML = '';
        if (thinkEl) { thinkEl.style.display = 'none'; thinkEl.innerHTML = ''; }
        if (statusEl) statusEl.textContent = 'Connecting...';

        const es = new EventSource(`/api/ai/stream/${streamId}`);
        activeEventSource = es;

        es.addEventListener('open', function() {
            console.log('[canvas] SSE opened | streamId=', streamId);
        });

        let outputEventCount = 0;
        es.addEventListener('output', function(e) {
            outputEventCount++;
            console.log('[canvas] output event #' + outputEventCount + ' | len=', e.data.length, '| data=', e.data.substring(0, 60));
            const line = e.data.replace(/\\n/g, '\n');
            streamOutputBuffer += line + '\n';
            if (outEl) {
                // Hide the trailing [[FLAG]] marker line until the server saves
                // the response (where it is stripped and stored as flagged).
                const displayLine = stripFlagMarker(line);
                if (displayLine.length || !line.trim()) {
                    const span = document.createElement('span');
                    span.className = 'canvas-stream-line';
                    span.textContent = displayLine;
                    outEl.appendChild(span);
                    outEl.appendChild(document.createElement('br'));
                    outEl.scrollTop = outEl.scrollHeight;
                }
            }
            if (statusEl) statusEl.textContent = 'Receiving output…';
        });

        es.addEventListener('thinking', function(e) {
            // Buffer debug/thinking output but don't display it in the canvas
            // (debug logs go to aicall.log — visible in AI window if 'Show Thinking' is on)
            const line = e.data.replace(/\\n/g, '\n');
            streamThinkingBuffer += line + '\n';
        });

        es.addEventListener('done', function(e) {
            const returncode = parseInt(e.data, 10);
            if (statusEl) {
                statusEl.textContent = returncode === 0 ? '✓ Complete' : `⚠ Exited (code ${returncode})`;
            }
            const spinner = document.querySelector('.canvas-stream-spinner');
            if (spinner) spinner.style.display = 'none';

            es.close();
            activeEventSource = null;
            activeStreamId = null;

            // Use streamTaskId — the task this stream belongs to, even if user navigated away
            const doneForTask   = streamTaskId;
            const doneForPath   = streamEntityPath;
            streamTaskId    = null;
            streamEntityPath = '';
            streamLabel     = '';

            console.log('[canvas] stream done | rc=', returncode,
                '| bufLen=', streamOutputBuffer.length,
                '| taskId=', doneForTask,
                '| hasCb=', !!_streamDoneCallback);

            // PRIMARY: call direct callback (avoids CustomEvent timing issues entirely)
            if (_streamDoneCallback) {
                const cb = _streamDoneCallback;
                _streamDoneCallback = null;
                cb(streamOutputBuffer, streamThinkingBuffer, returncode, doneForTask, doneForPath);
            } else {
                // FALLBACK: CustomEvent for any legacy listeners
                document.dispatchEvent(new CustomEvent('canvas-stream-done', {
                    detail: {
                        output: streamOutputBuffer,
                        thinking: streamThinkingBuffer,
                        returncode: returncode,
                        taskId: doneForTask,
                        entityPath: doneForPath
                    }
                }));
            }

            // Update title for the current view (might be different from the completed stream's task)
            updateCanvasTitle(currentTaskId, false, null, currentEntityPath);
        });

        es.addEventListener('error', function(e) {
            const msg = e.data ? e.data.replace(/\\n/g, '\n') : 'Connection error';
            if (statusEl) statusEl.textContent = `Error: ${msg}`;
            const spinner = document.querySelector('.canvas-stream-spinner');
            if (spinner) spinner.style.display = 'none';
            es.close();
            activeEventSource = null;
            activeStreamId = null;
            streamLabel = '';
        });

        es.onerror = function() {
            // This fires on connection-level errors (not named 'error' SSE events).
            // If the connection closed prematurely and we have buffered output, still save it.
            if (es.readyState === EventSource.CLOSED) {
                console.warn('[canvas] EventSource closed unexpectedly | bufLen=', streamOutputBuffer.length);
                if (statusEl) statusEl.textContent = 'Connection closed';
                const hadOutput = streamOutputBuffer.length > 0;
                const savedForTask = streamTaskId;
                const savedForPath = streamEntityPath;
                activeEventSource = null;
                activeStreamId = null;
                streamTaskId = null;
                streamEntityPath = '';
                streamLabel = '';

                if (hadOutput) {
                    // Fire callback (or CustomEvent fallback) with buffered output
                    const cb = _streamDoneCallback;
                    _streamDoneCallback = null;
                    if (cb) {
                        cb(streamOutputBuffer, streamThinkingBuffer, -1, savedForTask, savedForPath);
                    } else {
                        document.dispatchEvent(new CustomEvent('canvas-stream-done', {
                            detail: {
                                output: streamOutputBuffer,
                                thinking: streamThinkingBuffer,
                                returncode: -1,
                                taskId: savedForTask,
                                entityPath: savedForPath
                            }
                        }));
                    }
                }
                updateCanvasTitle(currentTaskId, false, null, currentEntityPath);
            }
        };

        if (statusEl) statusEl.textContent = 'Streaming…';
    }

    function stopStream() {
        if (activeEventSource) { activeEventSource.close(); activeEventSource = null; }
        activeStreamId = null;
        streamLabel = '';
    }

    // --- Mode Switching ---
    function showEmpty() {
        canvasMode = 'empty';
        el('canvas-empty-state',  'flex');
        el('canvas-history',      'none');
        el('canvas-stream',       'none');
        hideCanvasHeaderControls();
        syncTitleBarButtons();
    }

    function showHistoryMode() {
        canvasMode = 'history';
        el('canvas-empty-state',  'none');
        el('canvas-history',      'block');
        el('canvas-stream',       'none');
        hideCanvasHeaderControls();
    }

    function showStream() {
        canvasMode = 'streaming';
        el('canvas-empty-state',  'none');
        el('canvas-history',      'none');
        el('canvas-stream',       'flex');
        const spinner = document.querySelector('.canvas-stream-spinner');
        if (spinner) spinner.style.display = 'inline';
        hideCanvasHeaderControls();
    }

    function hideCanvasHeaderControls() {
        const controls = document.querySelector('.canvas-header-controls');
        if (controls) controls.style.visibility = 'hidden';
    }

    function el(id, display) {
        const e = document.getElementById(id);
        if (e) e.style.display = display;
    }

    // --- Title ---
    function updateCanvasTitle(taskId, isStreaming, streamLabel, entityPath) {
        if (!canvasTitle) return;
        if (!taskId) {
            canvasTitle.innerHTML = '<i class="fas fa-file-alt"></i> Canvas';
            return;
        }
        const shortId = taskId.length > 42 ? taskId.substring(0, 42) + '…' : taskId;
        const entityPart = entityPath ? ` <span class="canvas-title-entity">[${escHtml(entityPath)}]</span>` : '';
        if (isStreaming && streamLabel) {
            canvasTitle.innerHTML = `<span class="canvas-title-project">project/${escHtml(shortId)}</span>${entityPart}<span class="canvas-title-running"> ${escHtml(streamLabel)} <i class="fas fa-spinner fa-spin"></i></span>`;
        } else {
            canvasTitle.innerHTML = `<span class="canvas-title-project">project/${escHtml(shortId)}</span>${entityPart}`;
        }
    }

    // --- Helpers ---
    function escHtml(text) {
        const d = document.createElement('div');
        d.textContent = String(text);
        return d.innerHTML;
    }

    function escAttr(text) {
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    // AI replies can carry a trailing [[FLAG]] / [[FLAG: note]] marker line.
    // The server strips it before saving; hide it from the live stream and
    // AI-window output in the meantime.
    const FLAG_MARKER_RE = /^\s*\[\[FLAG(?::\s*(.*?))?\]\]\s*$/i;
    function stripFlagMarker(text) {
        if (!text) return text;
        return String(text).split('\n')
            .filter(function(line) { return !FLAG_MARKER_RE.test(line); })
            .join('\n');
    }

    // --- Listen for task events from editor.js / notifications.js ---
    document.addEventListener('canvas-task-selected', function(e) {
        const d = e.detail || {};
        // Pass the whole detail as opts so a notification click can ask for a
        // specific block to be revealed and flash-highlighted.
        window.canvasAPI.loadTask(d.taskId, d.entityPath, d);
    });

    document.addEventListener('canvas-task-cleared', function() {
        window.canvasAPI.clearTask();
    });

    // --- Init ---
    document.addEventListener('DOMContentLoaded', function() {
        initCanvas();
        showEmpty();
    });

})();
