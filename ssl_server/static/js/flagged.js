/**
 * flagged.js — Flagged action-items dropdown
 *
 * Lists every conversation block the user (or an AI callback) flagged as
 * something still to do, ordered by item date, todo priority and subentity
 * weight (sorted by the server). Clicking a row opens the same project/block
 * as a notification click via window.losOpenProjectEntry, without clearing
 * the flag. The badge refreshes live over the existing notification SSE
 * stream (notifications.js re-emits a `flags-changed` DOM event).
 */

(function () {
    'use strict';

    // ── DOM refs ──────────────────────────────────────────────────────────
    const btn   = document.getElementById('flag-btn');
    const badge = document.getElementById('flag-badge');
    const panel = document.getElementById('flag-panel');
    const list  = document.getElementById('flag-list');

    if (!btn || !badge || !panel || !list) return;   // guard for non-dashboard pages

    // ── State ─────────────────────────────────────────────────────────────
    let count        = 0;
    let panelOpen    = false;
    let refreshTimer = null;

    // ── Helpers ───────────────────────────────────────────────────────────
    function escHtml(s) {
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function setCount(n) {
        count = Math.max(0, n || 0);
        if (count > 0) {
            badge.textContent = count > 99 ? '99+' : String(count);
            badge.style.display = 'inline-flex';
            btn.classList.add('flag-has-items');
        } else {
            badge.style.display = 'none';
            btn.classList.remove('flag-has-items');
        }
    }

    function taskIcon(taskType) {
        switch (taskType) {
            case 'todo':     return 'fa-tasks';
            case 'calendar': return 'fa-calendar-alt';
            case 'crontab':  return 'fa-clock';
            case 'entity':   return 'fa-robot';
            default:         return 'fa-folder';
        }
    }

    function formatDate(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (isNaN(d.getTime())) return String(iso).slice(0, 10);
        return d.toLocaleDateString(undefined, {
            year: 'numeric', month: 'short', day: 'numeric'
        });
    }

    // ── Render a single flagged row ───────────────────────────────────────
    function makeRow(item) {
        const row = document.createElement('div');
        row.className = 'notif-item flag-item';

        const title = item.title || item.task_id || 'Untitled';
        const icon  = taskIcon(item.task_type);

        const meta = [];
        if (item.date) {
            meta.push(`<span class="flag-item-chip"><i class="fas fa-calendar-alt"></i> ${escHtml(formatDate(item.date))}</span>`);
        }
        if (item.priority !== null && item.priority !== undefined) {
            meta.push(`<span class="flag-item-chip"><i class="fas fa-flag"></i> P ${escHtml(Number(item.priority).toFixed(1))}</span>`);
        }
        if (item.entity_path) {
            meta.push(`<span class="flag-item-chip"><i class="fas fa-sitemap"></i> ${escHtml(item.entity_path)}</span>`);
        }
        if (item.label) {
            meta.push(`<span class="flag-item-chip">${escHtml(item.label)}</span>`);
        }

        row.innerHTML = `
            <div class="notif-item-top">
                <span class="flag-item-title">
                    <i class="fas ${icon}"></i> ${escHtml(title)}
                </span>
                <button class="flag-clear-btn" title="Clear flag" aria-label="Clear flag">
                    <i class="fas fa-times"></i>
                </button>
            </div>
            <div class="notif-item-snippet">${escHtml(item.snippet || '')}</div>
            ${meta.length ? `<div class="flag-item-meta">${meta.join('')}</div>` : ''}
        `;

        row.addEventListener('click', () => {
            if (typeof window.losOpenProjectEntry === 'function') {
                window.losOpenProjectEntry(item);
            }
            closePanel();
        });

        const clearBtn = row.querySelector('.flag-clear-btn');
        if (clearBtn) {
            clearBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                clearFlag(item, row);
            });
        }
        return row;
    }

    async function clearFlag(item, row) {
        if (!item.task_id || !item.message_id) return;
        row.style.opacity = '0.5';
        try {
            const params = new URLSearchParams({ path: item.entity_path || '' });
            await fetch(`/api/project/${encodeURIComponent(item.task_id)}/history/flag?${params}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: item.message_id, flagged: false })
            });
        } catch (e) {}
        fetchAndRender();
    }

    // ── Render the full list ──────────────────────────────────────────────
    function renderList(items) {
        list.innerHTML = '';
        if (!items || items.length === 0) {
            list.innerHTML = '<div class="notif-empty"><i class="fas fa-check-circle"></i> No flagged items</div>';
            return;
        }
        items.forEach(item => list.appendChild(makeRow(item)));
    }

    // ── Fetch from server ─────────────────────────────────────────────────
    async function fetchAndRender() {
        try {
            const resp = await fetch('/api/flagged');
            if (!resp.ok) return;
            const data = await resp.json();
            const items = data.items || [];
            setCount(data.count !== undefined ? data.count : items.length);
            renderList(items);
        } catch (e) {
            list.innerHTML = '<div class="notif-empty">Error loading flagged items</div>';
        }
    }

    function scheduleRefresh() {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(fetchAndRender, 250);
    }

    // ── Panel open / close ────────────────────────────────────────────────
    function openPanel() {
        panelOpen = true;
        panel.style.display = 'flex';
        btn.setAttribute('aria-expanded', 'true');
        fetchAndRender();
    }

    function closePanel() {
        panelOpen = false;
        panel.style.display = 'none';
        btn.setAttribute('aria-expanded', 'false');
    }

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        panelOpen ? closePanel() : openPanel();
    });

    // Close when clicking outside
    document.addEventListener('click', (e) => {
        if (panelOpen && !panel.contains(e.target) && e.target !== btn) {
            closePanel();
        }
    });

    // ── Live updates ──────────────────────────────────────────────────────
    document.addEventListener('flags-changed', scheduleRefresh);
    // New agent callbacks can also carry a flag; refresh the badge with them.
    document.addEventListener('agent-callback-received', scheduleRefresh);

    // Initial badge count (and list for when the panel opens)
    fetchAndRender();

})();
