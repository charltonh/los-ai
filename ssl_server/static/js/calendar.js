/**
 * Calendar functionality for the Productivity Dashboard
 */

// DOM Elements
const calendarEl = document.getElementById('calendar');
const eventModal = document.getElementById('event-modal');
const eventForm = document.getElementById('event-form');
const eventTitleInput = document.getElementById('event-title');
const eventStartInput = document.getElementById('event-start');
const eventEndInput = document.getElementById('event-end');
const eventColorInput = document.getElementById('event-color');
const eventDescriptionInput = document.getElementById('event-description');
const eventIdInput = document.getElementById('event-id');
const eventModalTitleText = document.getElementById('event-modal-title-text');
const eventEntitySelect = document.getElementById('event-entity-path');
const deleteEventBtn = document.getElementById('delete-event');
const closeModalBtns = document.querySelectorAll('.close-modal, .cancel-btn');

// Calendar instance
let calendar;
let currentCalendarPath = ''; // Store the path for the current calendar view

// Entity where the event currently open in the edit dialog lives (null when creating)
let editingEventEntityPath = null;

// State for double-click detection
let lastClickTime = 0;
let lastClickTarget = null; // Can be a date string or event ID
const DOUBLE_CLICK_THRESHOLD = 400; // milliseconds

// State for modal visibility tracking
let isEventModalOpen = false;

// Custom FullCalendar styles for event content wrapping
const calendarStyles = `
    .fc-event-main {
        white-space: normal !important;
        overflow: hidden !important;
        height: 100%;
    }
    .fc-v-event .fc-event-main {
        flex-grow: 1;
        flex-shrink: 1;
        min-height: 0;
    }
    .fc-event-content-wrapper {
        height: 100%;
    }
`;

// Initialize Calendar
document.addEventListener('DOMContentLoaded', () => {
    initCalendar();
    setupEventHandlers();
    setupRefreshHandlers();
    window.reloadCalendarData = reloadCalendarData; // Expose reload function

    // Listen for calendar updates from editor
    document.addEventListener('calendar-updated', (e) => {
        if (calendar) {
            calendar.refetchEvents();
        }
    });
});

function initCalendar() {
    // Inject custom styles
    const styleEl = document.createElement('style');
    styleEl.textContent = calendarStyles;
    document.head.appendChild(styleEl);

    calendar = new FullCalendar.Calendar(calendarEl, {
        initialView: 'dayGridMonth',
        headerToolbar: {
            left: 'prev,next today',
            center: 'title',
            right: 'dayGridMonth,timeGridWeek,timeGridDay'
        },
        height: '100%',
        selectable: true, // date range selection
        editable: true,  // drag-and-drop editing
        events: function(fetchInfo, successCallback, failureCallback) {
            // Use the stored path to fetch events
            const apiUrl = `/api/calendar?path=${encodeURIComponent(currentCalendarPath)}`;
            fetch(apiUrl)
                .then(response => {
                    if (!response.ok) {
                        throw new Error(`HTTP error! status: ${response.status}`);
                    }
                    return response.json();
                })
                .then(data => {
                    successCallback(data);
                })
                .catch(error => {
                    console.error('Error fetching calendar events:', error);
                    failureCallback(error);
                });
        },
        eventTimeFormat: {
            hour: '2-digit',
            minute: '2-digit',
            hour12: true // Keep this for modal formatting if needed
        },
        eventDisplay: 'block', // Display events as blocks without time text
        
        dateClick: handlePotentialDateDoubleClick, // Use built-in date click handler
        eventClick: handlePotentialEventDoubleClick, // Use built-in event click handler

        // ── Drag-to-entity: register with DragTransfer when FC drag starts ──
        eventDragStart: function(info) {
            if (!window.DragTransfer) return;
            const ep = info.event.extendedProps || {};
            if (ep.source === 'cron') return; // cron events have no persistent file
            const entityPath = (ep.entity_rel_path !== undefined && ep.entity_rel_path !== null)
                ? ep.entity_rel_path : currentCalendarPath;
            window.DragTransfer.startCalendarWatch({
                type               : 'calendar',
                id                 : info.event.id,
                title              : info.event.title || '(untitled)',
                source_entity_path : entityPath,
                source_file        : null,
            });
        },

        // ── If dropped over the sidebar → let DragTransfer handle it ────────
        eventDragStop: function(info) {
            if (!window.DragTransfer) return;
            const handled = window.DragTransfer.checkCalendarDrop(info.jsEvent);
            if (handled) {
                // DragTransfer already moved the item; revert the FC placement
                info.revert();
            }
        },

        eventDrop: function(info) {
            // If a calendar-watch is still active when eventDrop fires it means
            // the drop landed on a valid calendar slot (not the sidebar).
            // Cancel the watch and proceed with the normal date-change save.
            if (window.DragTransfer) window.DragTransfer.stopCalendarWatch();
            handleEventDrop(info);
        },

        eventResize: handleEventResize,
        select: handleDateSelect, // Keep select for range selection if needed
        viewDidMount: handleViewChange, // Add handler for view changes
        datesSet: function(info) {
            // Re-inject the end-of-day 12am marker after every date navigation / view render
            setTimeout(injectEndOfDayLabel, 0);
            // Re-measure where the current hour sits in the (re-rendered) grid
            setTimeout(updateNowBand, 0);
        },
        eventContent: function(arg) { // Custom render function for event content
            // Show title and description if available
            let title = arg.event.title || '';
            let description = arg.event.extendedProps.description || '';
            let status = arg.event.extendedProps.status || '';

            let contentEl = document.createElement('div');
            contentEl.className = 'fc-event-content-wrapper';

            let html = `<div class="fc-event-title"><b>${title}</b></div>`;
            // Only show description inline for non-cron events
            // Cron events show title only in calendar; details visible on click
            let isCronEvent = arg.event.extendedProps.source === 'cron';
            if (description && !isCronEvent) {
                html += `<div class="fc-event-description">${description}</div>`;
            }

            // Add status indicator
            if (status === 'done') {
                html += `<div class="fc-event-status-indicator status-done">✔</div>`;
            } else if (status === 'cancelled') {
                html += `<div class="fc-event-status-indicator status-cancelled">✘</div>`;
            }

            contentEl.innerHTML = html;
            return { domNodes: [contentEl] };
        }
    });

    calendar.render();

    // Keep the current-hour highlight in sync while the tab stays open: the
    // interval catches hour boundaries, the resize hook re-measures after
    // layout changes (window resize, canvas focus toggle, ...).
    setInterval(updateNowBand, 60 * 1000);

    let nowBandTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(nowBandTimer);
        nowBandTimer = setTimeout(updateNowBand, 200);
    });
}
function setupEventHandlers() {
    // Custom dblclick listener removed - using double-click detection on dateClick/eventClick

    // Close modal - find the cancel button specifically in the event modal
    const eventModalCancelBtn = eventModal.querySelector('.cancel-btn');
    const eventModalCloseBtn = eventModal.querySelector('.close-modal');

    if (eventModalCancelBtn) {
        eventModalCancelBtn.addEventListener('click', () => {
            // Immediately hide modal and set as closed for click handling
            eventModal.classList.remove('visible');
            eventModal.style.display = 'none'; // Force hide
            isEventModalOpen = false;

            // Reset double-click state
            lastClickTime = 0;
            lastClickTarget = null;
        });
    }

    if (eventModalCloseBtn) {
        eventModalCloseBtn.addEventListener('click', () => {
            // Immediately hide modal and set as closed for click handling
            eventModal.classList.remove('visible');
            eventModal.style.display = 'none'; // Force hide
            isEventModalOpen = false;

            // Reset double-click state
            lastClickTime = 0;
            lastClickTarget = null;
        });
    }

    // Submit event form
    eventForm.addEventListener('submit', handleEventSubmit);

    // Delete event
    deleteEventBtn.addEventListener('click', handleEventDelete);
}

function setupRefreshHandlers() {
    const refreshCalendarBtn = document.getElementById('refresh-calendar');
    if (refreshCalendarBtn) {
        refreshCalendarBtn.addEventListener('click', () => {
            console.log('Manual refresh calendar button clicked');
            reloadCalendarData(currentCalendarPath);
        });
    } else {
        console.warn('Refresh calendar button not found');
    }
}

// --- Double-Click Detection Handlers ---

// Called by FullCalendar's dateClick
function handlePotentialDateDoubleClick(info) {
    console.log('=== DATE CLICK START ===');
    console.log('Date click detected:', info.dateStr);
    console.log('Modal visible?', document.getElementById('event-modal').classList.contains('visible'));

    // Ignore clicks when modal is visible to prevent interference
    if (isEventModalOpen) {
        console.log('Modal is open (flag check), ignoring click');
        console.log('=== DATE CLICK END (IGNORED) ===');
        return;
    }

    const now = new Date().getTime();
    const targetDateStr = info.dateStr; // Use dateStr for consistent comparison

    console.log(`Click time: ${now}, lastClickTime: ${lastClickTime}, lastClickTarget: ${lastClickTarget}`);
    console.log(`Time diff: ${now - lastClickTime}, threshold: ${DOUBLE_CLICK_THRESHOLD}`);

    if (now - lastClickTime < DOUBLE_CLICK_THRESHOLD && lastClickTarget === targetDateStr) {
        // Double click detected
        console.log('Double click detected!');
        console.log('=== DATE CLICK END (DOUBLE_CLICK) ===');
        // Reset last click info IMMEDIATELY to prevent stuck state if modal fails
        lastClickTime = 0;
        lastClickTarget = null;

        try {
            handleNewEvent(info.date); // Pass the actual Date object to the handler
        } catch (e) {
            console.error("Error handling new event:", e);
        }
    } else {
        // Single click, record it
        console.log('Single click, recording');
        console.log('=== DATE CLICK END (SINGLE_CLICK) ===');
        lastClickTime = now;
        lastClickTarget = targetDateStr;
    }
}

// Called by FullCalendar's eventClick
function handlePotentialEventDoubleClick(info) {
    const now = new Date().getTime();
    const targetEventId = info.event.id;

    // Prevent default browser action (if the event is a link)
    info.jsEvent.preventDefault();

    // Subtle highlight: remove highlight from all events, add to clicked
    document.querySelectorAll('.fc-event-highlighted').forEach(el => {
        el.classList.remove('fc-event-highlighted');
    });
    info.el.classList.add('fc-event-highlighted');

    if (now - lastClickTime < DOUBLE_CLICK_THRESHOLD && lastClickTarget === targetEventId) {
        // Double click detected
        // Reset last click info IMMEDIATELY to prevent stuck state if modal fails
        lastClickTime = 0;
        lastClickTarget = null;
        
        try {
            handleEditEvent(info.event); // Pass the event object
        } catch (e) {
            console.error("Error handling edit event:", e);
        }
    } else {
        // Single click, record it
        lastClickTime = now;
        lastClickTarget = targetEventId;

        // Load into editor on single click as well
        const event = info.event;
        if (typeof loadCalendarEventForEditor === 'function') {
            const _ep1 = event.extendedProps || {};
            const eventDataForEditor = {
                id: event.id,
                title: event.title,
                start: event.startStr,
                end: event.endStr,
                allDay: event.allDay,
                backgroundColor: event.backgroundColor,
                borderColor: event.borderColor,
                extendedProps: JSON.parse(JSON.stringify(_ep1)),
                // Use per-event entity path stamped by the API; fall back to current view path
                entityPath: (_ep1.entity_rel_path !== undefined && _ep1.entity_rel_path !== null)
                    ? _ep1.entity_rel_path
                    : currentCalendarPath
            };
            loadCalendarEventForEditor(eventDataForEditor);
        }
    }
}


// --- Modal/Form Handlers (Now called by double-click detectors) ---


// Handle creating a new event (called on date double-click)
function handleNewEvent(date) { // Accepts a Date object
    console.log("Handling new event for date:", date);
    
    // Set default times (use the exact clicked time, do not round)
    const startDate = new Date(date);
    // If it was an all-day click (midnight), set to current hours/minutes or default to 9 AM
    if (startDate.getHours() === 0 && startDate.getMinutes() === 0 && startDate.getSeconds() === 0) {
        const now = new Date();
        // If clicked day is today, use current time
        if (startDate.toDateString() === now.toDateString()) {
            startDate.setHours(now.getHours());
            startDate.setMinutes(Math.ceil(now.getMinutes() / 15) * 15); // Round to nearest 15m
        } else {
            // Otherwise default to 9 AM
            startDate.setHours(9, 0, 0);
        }
    }
    
    const endDate = new Date(startDate);
    endDate.setHours(endDate.getHours() + 1);
    
    // Reset and populate form (wrap in try-catch inside to be safe)
    try {
        resetEventForm();
        eventStartInput.value = formatDateTimeForInput(startDate);
        eventEndInput.value = formatDateTimeForInput(endDate);

        // New tasks default to whichever entity is selected in the agenda
        // sidebar; the dropdown lets the user pick any entity / sub-entity.
        populateEventEntitySelect(getSelectedEntityPath());
        if (eventEntitySelect) {
            eventEntitySelect.disabled = false;
            eventEntitySelect.title = 'Entity / sub-entity to create this task in';
        }

        // Show modal
        showEventModal('Create Task in');
    } catch (e) {
        console.error("Error setting up event form:", e);
    }
}

// Handle editing an event (called on event double-click)
function handleEditEvent(event) { // Accepts a FullCalendar Event object
    const ep = event.extendedProps || {};
    // Use the per-event entity path stamped by the API; fall back to current view path
    const eventEntityPath = (ep.entity_rel_path !== undefined && ep.entity_rel_path !== null)
        ? ep.entity_rel_path
        : currentCalendarPath;

    // Populate event modal form with event data
    eventTitleInput.value = event.title;
    eventStartInput.value = formatDateTimeForInput(event.start);
    eventEndInput.value = formatDateTimeForInput(event.end || event.start);
    eventColorInput.value = event.backgroundColor || '#3788d8';
    eventDescriptionInput.value = ep.description || '';
    eventIdInput.value = event.id;

    // Remember where this event lives so the save handler can keep it there
    // (or move it when the user picks another entity).
    editingEventEntityPath = eventEntityPath;

    // Show event's current entity in the "Edit Task : <entity>" dropdown.
    populateEventEntitySelect(eventEntityPath);
    const isCronEvent = ep.source === 'cron';
    if (eventEntitySelect) {
        // Cron occurrences are virtual — they belong to the entity that defines them.
        eventEntitySelect.disabled = isCronEvent;
        eventEntitySelect.title = isCronEvent
            ? 'Cron occurrences stay in the entity that defines them'
            : 'Entity / sub-entity this task belongs to';
    }

    // Show event modal with delete button
    showEventModal('Edit Task :');
    deleteEventBtn.style.display = 'block';

    // Also load this event into the main task editor
    if (typeof loadCalendarEventForEditor === 'function') {
        // Pass a copy of the event object to avoid direct modification issues
        // and include the currentCalendarPath for context.
        const eventDataForEditor = {
            id: event.id,
            title: event.title,
            start: event.startStr, // Use ISO string
            end: event.endStr,     // Use ISO string
            allDay: event.allDay,
            backgroundColor: event.backgroundColor,
            borderColor: event.borderColor,
            extendedProps: JSON.parse(JSON.stringify(event.extendedProps || {})), // Deep copy
            // Use per-event entity path stamped by the API; fall back to current view path
            entityPath: ((event.extendedProps || {}).entity_rel_path !== undefined && (event.extendedProps || {}).entity_rel_path !== null)
                ? event.extendedProps.entity_rel_path
                : currentCalendarPath
        };
        loadCalendarEventForEditor(eventDataForEditor);
    } else {
        console.warn("loadCalendarEventForEditor function not found in editor.js or not yet loaded.");
    }
}

// Date range was selected
function handleDateSelect(info) {
    // If it's a date click (not a range selection), just return
    if (!info.end || info.start.getTime() === info.end.getTime()) {
        return;
    }
    
    // Logic to open modal on date range selection removed.
    // Double-click is now the only way to open the create/edit modal.
    
    // Optionally, keep the selection visually highlighted until the user clicks elsewhere
    // or explicitly clear it:
    // calendar.unselect();
    
    // Clear selection
    calendar.unselect();
}

// Handle view change to update the active button indicator
function handleViewChange(info) {
    // Add depressed class to active button for visual indication
    document.querySelectorAll('.fc-button-active').forEach(button => {
        button.classList.add('fc-button-depressed');
    });
}

// Event was dragged to a new date/time
function handleEventDrop(info) {
    const event = info.event;
    // Use the event's own entity path (stamped by the API) so that events
    // belonging to a sub-entity are updated in the correct file even when
    // the root entity view is active.
    const ep = event.extendedProps || {};
    const eventEntityPath = (ep.entity_rel_path !== undefined && ep.entity_rel_path !== null)
        ? ep.entity_rel_path
        : currentCalendarPath;
    
    updateEvent({
        id: event.id,
        title: event.title,
        start: event.start.toISOString(),
        end: event.end ? event.end.toISOString() : null,
        backgroundColor: event.backgroundColor,
        // Preserve existing extendedProps, including status
        extendedProps: JSON.parse(JSON.stringify(ep))
    }, eventEntityPath).catch(() => {
        info.revert(); // Revert the drag if the update fails
    });
}

// Event duration was changed by resizing
function handleEventResize(info) {
    const event = info.event;
    // Use the event's own entity path so resizes also update the correct file
    const ep = event.extendedProps || {};
    const eventEntityPath = (ep.entity_rel_path !== undefined && ep.entity_rel_path !== null)
        ? ep.entity_rel_path
        : currentCalendarPath;
    
    updateEvent({
        id: event.id,
        title: event.title,
        start: event.start.toISOString(),
        end: event.end.toISOString(),
        backgroundColor: event.backgroundColor,
        // Preserve existing extendedProps, including status
        extendedProps: JSON.parse(JSON.stringify(ep))
    }, eventEntityPath).catch(() => {
        info.revert(); // Revert the resize if the update fails
    });
}

// Event form was submitted
async function handleEventSubmit(e) {
    e.preventDefault();

    // Entity / sub-entity picked in the modal title (defaults to the event's
    // current entity when editing, or the selected entity when creating).
    const targetEntityPath = eventEntitySelect ? eventEntitySelect.value : currentCalendarPath;

    // Collect form data
    const eventData = {
        title: eventTitleInput.value,
        start: new Date(eventStartInput.value).toISOString(),
        end: new Date(eventEndInput.value).toISOString(),
        backgroundColor: eventColorInput.value,
        borderColor: eventColorInput.value,
        // Ensure extendedProps is an object and include description and a default status
        extendedProps: {
            description: eventDescriptionInput.value,
            // If editing, preserve existing status, otherwise default.
            // The main editor will handle more complex status changes.
            status: eventIdInput.value && calendar.getEventById(eventIdInput.value)?.extendedProps?.status 
                    ? calendar.getEventById(eventIdInput.value).extendedProps.status 
                    : 'tentative' 
        }
    };
    
    // Set when the task was relocated, so the Task Editor can be re-bound
    let movedToEntityPath = null;

    try {
        if (eventIdInput.value) {
            // Update existing event
            eventData.id = eventIdInput.value;
            if (editingEventEntityPath !== null && targetEntityPath !== editingEventEntityPath) {
                // The user picked a different entity → use the shared move API,
                // which relocates the item *and* its data/project/<id> directory
                // (notes, AI history, attachments) to the new entity.
                const moveResponse = await fetch('/api/item/move', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        type               : 'calendar',
                        id                 : eventData.id,
                        source_entity_path : editingEventEntityPath,
                        target_entity_path : targetEntityPath,
                    })
                });

                if (moveResponse.ok) {
                    // The move relocates the stored event, so apply the edits
                    // made in this dialog to the moved copy.
                    await updateEvent(eventData, targetEntityPath);
                    movedToEntityPath = targetEntityPath;
                } else {
                    const moveError = await moveResponse.json().catch(() => ({}));
                    if (moveResponse.status === 404) {
                        // Event not found under that path (stale entity path) →
                        // fall back to the old copy-then-delete move.
                        await createEvent(eventData, targetEntityPath);
                        try {
                            await deleteEvent(eventData.id, editingEventEntityPath);
                        } catch (deleteError) {
                            console.warn('Task saved to the new entity, but the old copy could not be removed:', deleteError);
                        }
                        movedToEntityPath = targetEntityPath;
                    } else {
                        // 409 = data/project/<id> already exists in the target
                        // entity; nothing was moved, so just surface the reason.
                        throw new Error(moveError.error || `Move failed (HTTP ${moveResponse.status})`);
                    }
                }
            } else {
                await updateEvent(eventData, targetEntityPath);
            }
        } else {
            // Create new event in the chosen entity / sub-entity
            eventData.id = generateEventId(eventData.start);
            await createEvent(eventData, targetEntityPath);
        }
        
        // Close modal and refresh calendar
        eventModal.classList.remove('visible');
        eventModal.style.display = 'none'; // Force hide
        // Reset modal flag and click state after successful submission
        isEventModalOpen = false;
        lastClickTime = 0;
        lastClickTarget = null;
        calendar.refetchEvents();

        // Keep the Task Editor pointing at the new entity (and the moved notes),
        // otherwise a later editor save would write the task back to the old one.
        if (movedToEntityPath !== null && typeof loadCalendarEventForEditor === 'function') {
            loadCalendarEventForEditor({
                id: eventData.id,
                title: eventData.title,
                start: eventData.start,
                end: eventData.end,
                allDay: false,
                backgroundColor: eventData.backgroundColor,
                borderColor: eventData.borderColor,
                extendedProps: Object.assign({}, eventData.extendedProps, {
                    entity_rel_path: movedToEntityPath
                }),
                entityPath: movedToEntityPath
            });
        }
        
    } catch (error) {
        console.error('Error saving event:', error);
        alert(error && error.message
            ? `Failed to save event: ${error.message}`
            : 'Failed to save event. Please try again.');
    }
}

// Delete event button was clicked
async function handleEventDelete() {
    const eventId = eventIdInput.value;
    
    if (!eventId) return;

    // Delete from the entity shown in the modal (the one the task lives in)
    const targetEntityPath = eventEntitySelect ? eventEntitySelect.value : currentCalendarPath;
    
    if (confirm('Are you sure you want to delete this event?')) {
        try {
            await deleteEvent(eventId, targetEntityPath);
            
            // Close modal and refresh calendar
            eventModal.classList.remove('visible');
            eventModal.style.display = 'none'; // Force hide
            isEventModalOpen = false;
            lastClickTime = 0;
            lastClickTarget = null;
            calendar.refetchEvents();
            
        } catch (error) {
            console.error('Error deleting event:', error);
            alert('Failed to delete event. Please try again.');
        }
    }
}

// API Functions
async function createEvent(eventData, entityPath) {
    // Save the event into the entity / sub-entity chosen in the modal
    // (falls back to the entity currently displayed in the calendar).
    const pathToUse = (entityPath !== undefined && entityPath !== null) ? entityPath : currentCalendarPath;
    const apiUrl = `/api/calendar?path=${encodeURIComponent(pathToUse)}`;
    const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(eventData)
    });
    
    if (!response.ok) {
        throw new Error('Failed to create event');
    }
    
    return response.json();
}

async function updateEvent(eventData, entityPath) {
    // Include the event's own entity path in the request so sub-entity events
    // are saved to the correct file. Falls back to currentCalendarPath.
    const pathToUse = (entityPath !== undefined && entityPath !== null) ? entityPath : currentCalendarPath;
    const apiUrl = `/api/calendar?path=${encodeURIComponent(pathToUse)}`;
    const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(eventData)
    });
    
    if (!response.ok) {
        throw new Error('Failed to update event');
    }
    
    return response.json();
}

async function deleteEvent(eventId, entityPath) {
    // Delete from the event's own entity (falls back to the current view path)
    const pathToUse = (entityPath !== undefined && entityPath !== null) ? entityPath : currentCalendarPath;
    const apiUrl = `/api/calendar/${eventId}?path=${encodeURIComponent(pathToUse)}`;
    const response = await fetch(apiUrl, {
        method: 'DELETE'
    });
    
    if (!response.ok) {
        throw new Error('Failed to delete event');
    }
    
    return response.json();
}

// Helper Functions
function showEventModal(title) {
    // Check if modal element exists
    if (!eventModal) {
        console.error('ERROR: eventModal element not found!');
        return;
    }

    // Update the modal title text ("Create Task in <entity dropdown>")
    if (eventModalTitleText) {
        eventModalTitleText.textContent = title;
    }

    // Show/hide delete button
    deleteEventBtn.style.display = eventIdInput.value ? 'block' : 'none';

    // Set modal as open before showing it
    isEventModalOpen = true;

    // Show modal - use both class and direct style for reliability
    eventModal.classList.add('visible');
    eventModal.style.display = 'flex'; // Force display: flex for reliability
}

function resetEventForm() {
    eventForm.reset();
    eventIdInput.value = '';
    eventColorInput.value = '#3788d8';
    editingEventEntityPath = null;
}

/**
 * The entity currently selected in the agenda sidebar (root = '').
 * Falls back to the path of the calendar view when the sidebar isn't ready.
 */
function getSelectedEntityPath() {
    if (typeof window.getCurrentEntityPath === 'function') {
        const path = window.getCurrentEntityPath();
        if (typeof path === 'string') return path;
    }
    return currentCalendarPath || '';
}

/**
 * Collect every entity / sub-entity path, in the order the agenda tree shows
 * them (depth-first: money, money/invest, money/hunt, ...).
 *
 * The tree is read straight from the rendered sidebar, so the list always
 * matches the entities the user actually sees. Returns [] when the tree hasn't
 * been rendered yet.
 */
function getEntityOptionsFromTree() {
    const treeContainer = document.getElementById('agenda-tree');
    if (!treeContainer) return [];

    const options = [];
    treeContainer.querySelectorAll('li.entity-node[data-path]').forEach(li => {
        const path = li.dataset.path || '';
        // The node's own label (the root node is labelled with the username)
        const nameSpan = li.querySelector('.entity-node-content span');
        const label = path || (nameSpan ? nameSpan.textContent : '') || 'root';
        options.push({ path: path, label: label });
    });
    return options;
}

/**
 * Fallback: ask the API for the full entity tree when the sidebar tree isn't
 * available yet, and flatten it in the same depth-first order.
 */
async function fetchEntityOptionsFromApi() {
    try {
        const response = await fetch('/api/agenda/tree');
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        const treeData = await response.json();
        const options = [];

        (function walk(nodes) {
            (nodes || []).forEach(node => {
                options.push({ path: node.path || '', label: node.path || node.name || 'root' });
                if (node.children && node.children.length > 0) {
                    walk(node.children);
                }
            });
        })(treeData);

        return options;
    } catch (error) {
        console.error('Error fetching entity tree for the task modal:', error);
        return [];
    }
}

/**
 * Fill the "Create/Edit Task in <entity>" dropdown.
 * `selectedPath` stays selected even if it isn't part of the tree list.
 */
function renderEventEntityOptions(options, selectedPath) {
    if (!eventEntitySelect) return;

    const chosen = (selectedPath !== undefined && selectedPath !== null) ? selectedPath : '';
    const seen = new Set();

    eventEntitySelect.innerHTML = '';
    (options || []).forEach(opt => {
        if (!opt || typeof opt.path !== 'string' || seen.has(opt.path)) return;
        seen.add(opt.path);
        const optionEl = document.createElement('option');
        optionEl.value = opt.path;
        optionEl.textContent = opt.label || opt.path || 'root';
        eventEntitySelect.appendChild(optionEl);
    });

    if (!seen.has(chosen)) {
        const optionEl = document.createElement('option');
        optionEl.value = chosen;
        optionEl.textContent = chosen || 'root';
        eventEntitySelect.appendChild(optionEl);
    }

    eventEntitySelect.value = chosen;
}

/**
 * Populate the entity dropdown, defaulting to `selectedPath` (or the entity
 * that was just picked, so a manual choice isn't lost on a refresh).
 */
function populateEventEntitySelect(selectedPath) {
    if (!eventEntitySelect) return;

    const chosen = (selectedPath !== undefined && selectedPath !== null)
        ? selectedPath
        : eventEntitySelect.value;

    const treeOptions = getEntityOptionsFromTree();
    if (treeOptions.length > 0) {
        renderEventEntityOptions(treeOptions, chosen);
        return;
    }

    // Sidebar tree not rendered (yet): show the requested entity only, then
    // load the full list in the background.
    renderEventEntityOptions([{ path: chosen, label: chosen || 'root' }], chosen);
    fetchEntityOptionsFromApi().then(options => {
        if (options.length === 0) return;
        renderEventEntityOptions(options, eventEntitySelect.value);
    });
}

// Function to reload calendar data for a specific path
function reloadCalendarData(entityPath = currentCalendarPath) {
    console.log(`Reloading calendar data for path: "${entityPath}"`);
    currentCalendarPath = entityPath || ''; // Update the stored path
    if (calendar) {
        calendar.refetchEvents(); // Refetch events using the updated path in the events function
        calendar.updateSize(); // Ensure calendar re-renders correctly if it was hidden
    }
}

// Highlight a calendar event by ID, scroll it into view, and load it into the editor
function highlightCalendarEventById(eventId) {
    if (!calendar || !eventId) return;
    // Remove existing highlights
    document.querySelectorAll('.fc-event-highlighted').forEach(el => {
        el.classList.remove('fc-event-highlighted');
    });

    const fcEvent = calendar.getEventById(eventId);
    if (!fcEvent) return;

    // Find and highlight the DOM element
    const eventEls = document.querySelectorAll('.fc-event');
    for (const el of eventEls) {
        const eventContent = el.querySelector('.fc-event-title');
        if (eventContent && eventContent.textContent.includes(fcEvent.title)) {
            el.classList.add('fc-event-highlighted');
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            break;
        }
    }

    // Also load the event into the Task Editor (just like a single click would)
    if (typeof loadCalendarEventForEditor === 'function') {
        const _ep = fcEvent.extendedProps || {};
        const eventDataForEditor = {
            id: fcEvent.id,
            title: fcEvent.title,
            start: fcEvent.start ? fcEvent.start.toISOString() : '',
            end: fcEvent.end ? fcEvent.end.toISOString() : '',
            allDay: fcEvent.allDay,
            backgroundColor: fcEvent.backgroundColor,
            borderColor: fcEvent.borderColor,
            extendedProps: JSON.parse(JSON.stringify(_ep)),
            entityPath: (_ep.entity_rel_path !== undefined && _ep.entity_rel_path !== null)
                ? _ep.entity_rel_path
                : currentCalendarPath
        };
        loadCalendarEventForEditor(eventDataForEditor);
    }
}
window.highlightCalendarEventById = highlightCalendarEventById;

function formatDateTimeForInput(date) {
    if (!date) return '';
    
    const d = new Date(date);
    
    // Format as YYYY-MM-DDTHH:MM (required format for datetime-local input)
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    
    return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function generateEventId(startDate) {
    // Generate a timestamp-based ID with cal_ prefix and date/time info
    const now = new Date();
    const date = startDate ? new Date(startDate) : now;
    
    // Format: cal_YYYYMMDD_HHMMSS_timestamp
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const seconds = String(date.getSeconds()).padStart(2, '0');
    
    return `cal_${year}${month}${day}_${hours}${minutes}${seconds}_${Date.now()}`;
}

/**
 * Inject a "12am" end-of-day label row at the bottom of the timeGrid week/day views.
 * The row gets a double-top-border to mirror the midnight double-line at the top of the grid.
 * Called via datesSet so it re-runs on every navigation / view switch.
 */
function injectEndOfDayLabel() {
    if (!calendar) return;
    const view = calendar.view;
    if (!view || !view.type.startsWith('timeGrid')) return;

    // Remove any previously injected markers (avoid duplicates after navigation)
    calendarEl.querySelectorAll('.fc-end-of-day-marker').forEach(el => el.remove());

    // Find the slots table – we need its pixel height *before* appending the 12am row.
    const slotsTableBody = calendarEl.querySelector('.fc-timegrid-slots table tbody');
    if (!slotsTableBody) return;
    const slotsTable = slotsTableBody.closest('table');

    // Measure the current bottom of the last slot (= top of the future 12am row).
    const separatorTop = slotsTable ? slotsTable.offsetHeight : null;

    // 1. Add the "12am" label row to the narrow time-axis column (left side).
    const tr = document.createElement('tr');
    tr.className = 'fc-end-of-day-marker';
    tr.setAttribute('data-time', '24:00:00');
    const td = document.createElement('td');
    td.className = 'fc-timegrid-slot fc-timegrid-slot-label fc-scrollgrid-shrink';
    td.setAttribute('data-time', '24:00:00');
    td.innerHTML =
        '<div class="fc-timegrid-slot-label-frame fc-scrollgrid-shrink-frame">' +
        '<span class="fc-timegrid-slot-label-cushion fc-scrollgrid-shrink-cushion">12am</span>' +
        '</div>';
    tr.appendChild(td);
    slotsTableBody.appendChild(tr);

    // 2. Inject a full-width separator into .fc-timegrid-body (position:relative),
    //    pinned via the measured pixel offset so it spans both the time-axis and
    //    event-columns areas at exactly the 12am mark.
    if (separatorTop !== null) {
        const timegridBody = calendarEl.querySelector('.fc-timegrid-body');
        if (timegridBody) {
            const sep = document.createElement('div');
            sep.className = 'fc-end-of-day-marker fc-end-of-day-separator';
            sep.style.top = separatorTop + 'px';

            // Mirror the exact border color FullCalendar is using for its own grid lines
            // so the separator follows the active theme automatically.
            const sampleSlot = calendarEl.querySelector('.fc-timegrid-slot');
            if (sampleSlot) {
                const liveColor = getComputedStyle(sampleSlot).borderTopColor;
                // Only apply if it's a real visible colour (not transparent)
                if (liveColor && liveColor !== 'rgba(0, 0, 0, 0)' && liveColor !== 'transparent') {
                    sep.style.borderTopColor = liveColor;
                }
            }

            timegridBody.appendChild(sep);
        }
    }
}

/**
 * Highlight only the *current hour* on today's column in the time-grid
 * (week / day) views, instead of tinting the whole day.
 *
 * FullCalendar renders the hour rows (`.fc-timegrid-slot-lane`) once, in the
 * time-axis table, so a row can't simply be styled. Instead we measure where
 * the current hour starts and ends, relative to today's column, and publish
 * those as percentages of that column's height via two CSS custom properties
 * on #calendar (--fc-now-band-top / --fc-now-band-height). style.css paints
 * that band as a background gradient on `td.fc-timegrid-col.fc-day-today`,
 * which keeps it behind the events and needs no injected DOM.
 *
 * The row heights of the slots table are synced with the day columns, so the
 * percentages line up across the grid. Re-run on every render, on resize and
 * on an interval so the band follows the clock.
 */
function updateNowBand() {
    if (!calendar || !calendarEl) return;

    const view = calendar.view;
    if (!view || view.type.indexOf('timeGrid') !== 0) {
        // Month view: the whole-cell "today" tint is handled by CSS alone.
        clearNowBand();
        return;
    }

    const slotsTable = calendarEl.querySelector('.fc-timegrid-slots table');
    if (!slotsTable) return;

    // Today's column is the element the band is painted on, so measure against
    // it directly (this also ignores the extra 12am marker row that
    // injectEndOfDayLabel() appends to the slots table). Nothing to do when
    // today isn't part of the rendered range.
    const col = calendarEl.querySelector('.fc-timegrid-col.fc-day-today');
    if (!col) {
        clearNowBand();
        return;
    }

    const colRect = col.getBoundingClientRect();
    if (!colRect.height) return;

    // Pixel geometry of every rendered slot, relative to the top of the column.
    const slots = [];
    slotsTable.querySelectorAll('.fc-timegrid-slot-lane[data-time]').forEach(cell => {
        const minutes = parseSlotTime(cell.dataset.time);
        if (minutes === null) return;
        const rect = cell.getBoundingClientRect();
        slots.push({ minutes: minutes, top: rect.top - colRect.top, height: rect.height });
    });
    if (slots.length < 2) return;

    // The hour the clock is currently in, e.g. 14:37 -> 14:00.
    const now = new Date();
    const hourStart = now.getHours() * 60;
    const hourEnd = hourStart + 60;
    const nowMinutes = hourStart + now.getMinutes();

    // First slot of the current hour; if the slots don't line up with the hour
    // (custom slot alignment) fall back to the slot containing "now".
    let startIndex = slots.findIndex(s => s.minutes === hourStart);
    if (startIndex < 0) {
        startIndex = slots.filter(s => s.minutes <= nowMinutes).length - 1;
    }
    if (startIndex < 0) {
        // The current hour isn't rendered at all (slotMinTime / slotMaxTime).
        clearNowBand();
        return;
    }

    const startSlot = slots[startIndex];

    // End of the band: the slot that starts the next hour, else a full hour of
    // measured row heights (also covers the 24:00 bottom edge of the grid).
    const endSlot = slots.find(s => s.minutes === hourEnd);
    let bandBottom;
    if (endSlot) {
        bandBottom = endSlot.top;
    } else {
        const slotMinutes = slots[1].minutes - slots[0].minutes;
        const hourRows = slotMinutes > 0 ? Math.max(1, Math.round(60 / slotMinutes)) : 1;
        bandBottom = startSlot.top + startSlot.height * hourRows;
    }

    const topPct = Math.max(0, Math.min(100, startSlot.top / colRect.height * 100));
    const heightPct = Math.max(0, Math.min(100 - topPct, (bandBottom - startSlot.top) / colRect.height * 100));

    calendarEl.style.setProperty('--fc-now-band-top', topPct.toFixed(2) + '%');
    calendarEl.style.setProperty('--fc-now-band-height', heightPct.toFixed(2) + '%');
}

/**
 * Remove the current-hour highlight (used outside the time-grid views and when
 * the current hour isn't part of the rendered grid).
 */
function clearNowBand() {
    if (!calendarEl) return;
    calendarEl.style.removeProperty('--fc-now-band-top');
    calendarEl.style.removeProperty('--fc-now-band-height');
}

/**
 * Parse FullCalendar's slot time format ("HH:MM:SS") into minutes past
 * midnight; returns null when the value can't be parsed.
 */
function parseSlotTime(timeStr) {
    if (!timeStr) return null;
    const parts = timeStr.split(':');
    if (parts.length < 2) return null;
    const hours = parseInt(parts[0], 10);
    const minutes = parseInt(parts[1], 10);
    if (isNaN(hours) || isNaN(minutes)) return null;
    return hours * 60 + minutes;
}

