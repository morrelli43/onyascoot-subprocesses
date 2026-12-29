const express = require('express');
const axios = require('axios');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ limit: '25mb', extended: true }));
app.use(cors());

// Health check endpoint
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', service: 'nodeifier', version: '1.0.0' });
});

/**
 * Endpoint to receive alerts and forward to external webhooks
 */
app.post('/send-it', async (req, res) => {
    const payload = req.body;

    // Attach subject for n8n webhooks if not already set
    payload.subject = payload.subject || 'new_webform_submission';

    console.log(`\n[Nodeifier] Received push request: ${payload.title || 'No Title'}`);

    // External Webhook URL (e.g. n8n)
    const pushWebhookUrl = process.env.PUSH_WEBHOOK_URL || 'https://hooks.morrelli43media.com/webhook/message-center';

    try {
        const response = await axios.post(pushWebhookUrl, payload, {
            headers: { 'Content-Type': 'application/json' }
        });

        if (response.status >= 200 && response.status < 300) {
            console.log("✅ Alert forwarded to external webhook successfully.");
            return res.status(200).json({ success: true, message: 'Alert forwarded' });
        } else {
            console.error("⚠️ External webhook returned:", response.status);
            return res.status(response.status).json({ success: false, message: 'External webhook error' });
        }
    } catch (error) {
        console.error("❌ Error forwarding alert:", error.message);
        return res.status(500).json({ success: false, message: 'Failed to forward alert', error: error.message });
    }
});

/**
 * Shared helper to register an n8n JSON proxy route with configurable timeout
 */
function forwardToN8n(routePath, webhookUrlResolver, timeoutMs = 20000) {
    app.post(routePath, async (req, res) => {
        const payload = req.body || {};
        const targetUrl = typeof webhookUrlResolver === 'function'
            ? webhookUrlResolver()
            : webhookUrlResolver;

        console.log(`\n[Nodeifier] Forwarding ${routePath} request (${payload.title || 'No Title'}) -> ${targetUrl}`);

        try {
            const response = await axios.post(targetUrl, payload, {
                headers: { 'Content-Type': 'application/json' },
                timeout: timeoutMs
            });

            if (response.status >= 200 && response.status < 300) {
                console.log(`✅ [Nodeifier] ${routePath} forwarded successfully.`);
                return res.status(200).json(response.data);
            } else {
                console.error(`⚠️ [Nodeifier] ${routePath} external webhook returned:`, response.status);
                return res.status(response.status).json({
                    success: false,
                    message: 'External webhook error',
                    route: routePath,
                    status: response.status
                });
            }
        } catch (error) {
            const status = error.response?.status || 500;
            console.error(`❌ [Nodeifier] Error forwarding ${routePath}:`, error.message);
            return res.status(status).json({
                success: false,
                message: `Failed to forward ${routePath}`,
                error: error.message
            });
        }
    });
}

// Existing AI proxy endpoints (backwards-compatible)
forwardToN8n(
    '/ai-escooter-details-searcher',
    () => process.env.N8N_ESCOOTER_DETAILS_URL || 'https://hooks.morrelli43media.com/webhook/ai-escooter-details-searcher',
    20000
);

forwardToN8n(
    '/ai-quote-title-generator',
    () => process.env.N8N_QUOTE_TITLE_URL || 'https://hooks.morrelli43media.com/webhook/ai-quote-title-generator',
    20000
);

forwardToN8n(
    '/ai-enquiry-parser',
    () => process.env.N8N_ENQUIRY_PARSER_URL || 'https://hooks.morrelli43media.com/webhook/ai-enquiry-parser',
    25000
);

// Onboarding & Job AI matcher proxy endpoints
forwardToN8n(
    '/ai-onboarding-triage',
    () => process.env.N8N_ONBOARDING_TRIAGE_URL || 'https://hooks.morrelli43media.com/webhook/ai-onboarding-triage',
    22000
);

forwardToN8n(
    '/ai-escooter-matcher',
    () => process.env.N8N_ESCOOTER_MATCHER_URL || 'https://hooks.morrelli43media.com/webhook/ai-escooter-matcher',
    15000
);

forwardToN8n(
    '/ai-jobs-matcher',
    () => process.env.N8N_JOBS_MATCHER_URL || 'https://hooks.morrelli43media.com/webhook/ai-jobs-matcher',
    15000
);

/**
 * Google OAuth token cache for 2-way Google Tasks + Calendar Reminder sync
 */
const GOOGLE_OAUTH_CONFIG = {
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
    refresh_token: process.env.GOOGLE_REFRESH_TOKEN || ''
};

let cachedGoogleAccessToken = null;
let cachedGoogleAccessTokenExpiresAt = 0;

async function getGoogleAccessToken() {
    if (!GOOGLE_OAUTH_CONFIG.client_id || !GOOGLE_OAUTH_CONFIG.client_secret || !GOOGLE_OAUTH_CONFIG.refresh_token) {
        throw new Error('Google OAuth env vars (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN) are not configured');
    }
    if (cachedGoogleAccessToken && Date.now() < cachedGoogleAccessTokenExpiresAt - 60000) {
        return cachedGoogleAccessToken;
    }
    const params = new URLSearchParams({
        client_id: GOOGLE_OAUTH_CONFIG.client_id,
        client_secret: GOOGLE_OAUTH_CONFIG.client_secret,
        refresh_token: GOOGLE_OAUTH_CONFIG.refresh_token,
        grant_type: 'refresh_token'
    });
    const res = await axios.post('https://oauth2.googleapis.com/token', params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 10000
    });
    cachedGoogleAccessToken = res.data.access_token;
    cachedGoogleAccessTokenExpiresAt = Date.now() + (res.data.expires_in || 3599) * 1000;
    return cachedGoogleAccessToken;
}

async function handleGoogleTasksSyncPayload(rawPayload) {
    let raw = rawPayload || {};
    if (raw.body && typeof raw.body === 'object') {
        raw = raw.body;
    }
    if (raw.body && typeof raw.body === 'object' && (raw.body.action || raw.body.message_uid || raw.body.tasks)) {
        raw = raw.body;
    }

    const accessToken = await getGoogleAccessToken();
    const authHeaders = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
    };

    const action = raw.action || 'upsert';
    const taskListId = raw.google_task_list_id || '@default';
    let googleTaskId = raw.google_task_id || null;
    let googleCalendarEventId = raw.google_calendar_event_id || null;

    if (action === 'poll') {
        const listsRes = await axios.get(
            'https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=50',
            { headers: authHeaders, timeout: 10000 }
        );
        const taskLists = Array.isArray(listsRes.data?.items) && listsRes.data.items.length > 0
            ? listsRes.data.items
            : [{ id: '@default', title: 'Default' }];

        // Prefer the "ToDo" list for outbound notes created in Operations if present, otherwise @default
        const preferredTodoList = taskLists.find(l => (l.title || '').toLowerCase() === 'todo') || taskLists[0];
        const preferredListId = preferredTodoList?.id || '@default';

        const tasks = [];
        for (const lst of taskLists) {
            try {
                const tasksRes = await axios.get(
                    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(lst.id)}/tasks?showCompleted=true&showHidden=true&showDeleted=true&maxResults=100`,
                    { headers: authHeaders, timeout: 10000 }
                );
                const listItems = Array.isArray(tasksRes.data?.items) ? tasksRes.data.items : [];
                for (const item of listItems) {
                    tasks.push({
                        ...item,
                        taskListId: lst.id,
                        taskListTitle: lst.title
                    });
                }
            } catch (e) {}
        }

        const opsUrls = [
            'http://172.17.43.13:3010/api/webhooks/google-tasks',
            'https://portal.onyascoot.com/api/webhooks/google-tasks'
        ];

        let opsRes = null;
        for (const url of opsUrls) {
            try {
                const r = await axios.post(
                    url,
                    { action: 'sync_from_google', taskListId: preferredListId, tasks },
                    { headers: { 'Content-Type': 'application/json' }, timeout: 10000 }
                );
                if (r.data && r.data.success) {
                    opsRes = r.data;
                    break;
                }
            } catch (e) {}
        }

        const unsynced = Array.isArray(opsRes?.unsyncedNotes) ? opsRes.unsyncedNotes : [];
        const mappings = [];

        for (const note of unsynced) {
            try {
                const body = {
                    title: note.title || 'OnyaScoot Note',
                    notes: note.notes || '',
                    status: 'needsAction'
                };
                if (note.due) body.due = note.due;
                const created = await axios.post(
                    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(preferredListId)}/tasks`,
                    body,
                    { headers: authHeaders, timeout: 10000 }
                );
                if (created.data && created.data.id) {
                    mappings.push({
                        message_uid: note.message_uid,
                        google_task_id: created.data.id,
                        google_task_list_id: preferredListId
                    });
                }
            } catch (e) {}
        }

        if (mappings.length > 0) {
            for (const url of opsUrls) {
                try {
                    await axios.post(
                        url,
                        { action: 'record_google_ids', mappings },
                        { headers: { 'Content-Type': 'application/json' }, timeout: 10000 }
                    );
                    break;
                } catch (e) {}
            }
        }

        return {
            success: true,
            action: 'poll',
            fetchedTasks: tasks.length,
            opsResult: opsRes,
            pushedUnsynced: mappings.length
        };
    }

    if (action === 'delete') {
        if (googleTaskId) {
            try {
                await axios.delete(
                    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(googleTaskId)}`,
                    { headers: authHeaders, timeout: 10000 }
                );
            } catch (e) {}
        }
        if (googleCalendarEventId) {
            try {
                await axios.delete(
                    `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(googleCalendarEventId)}`,
                    { headers: authHeaders, timeout: 10000 }
                );
            } catch (e) {}
        }
        return {
            success: true,
            action: 'delete',
            message_uid: raw.message_uid,
            google_task_id: null,
            google_calendar_event_id: null
        };
    }

    // Upsert Google Task
    const taskBody = {
        title: raw.title || 'OnyaScoot Note',
        notes: raw.notes || '',
        status: raw.status === 'completed' ? 'completed' : 'needsAction'
    };
    if (raw.due) {
        taskBody.due = raw.due;
    }

    try {
        if (googleTaskId) {
            try {
                const updatedTask = await axios.patch(
                    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(googleTaskId)}`,
                    taskBody,
                    { headers: authHeaders, timeout: 10000 }
                );
                if (updatedTask.data && updatedTask.data.id) googleTaskId = updatedTask.data.id;
            } catch (patchErr) {
                const createdTask = await axios.post(
                    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks`,
                    taskBody,
                    { headers: authHeaders, timeout: 10000 }
                );
                if (createdTask.data && createdTask.data.id) googleTaskId = createdTask.data.id;
            }
        } else {
            const createdTask = await axios.post(
                `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks`,
                taskBody,
                { headers: authHeaders, timeout: 10000 }
            );
            if (createdTask.data && createdTask.data.id) googleTaskId = createdTask.data.id;
        }
    } catch (taskErr) {
        console.error('Google Tasks API warning:', taskErr.message);
    }

    // Handle Exact-Time Alarm on Google Calendar when reminder_at is present
    if (raw.reminder_at && raw.status !== 'completed') {
        try {
            const startDate = new Date(raw.reminder_at);
            const endDate = new Date(startDate.getTime() + 15 * 60 * 1000);
            const summaryParts = ['🔔 Reminder:', raw.title || 'Note'];
            if (raw.customer_name) summaryParts.push(`(${raw.customer_name})`);

            const eventBody = {
                summary: summaryParts.join(' '),
                description: raw.notes || '',
                start: {
                    dateTime: startDate.toISOString(),
                    timeZone: 'Australia/Melbourne'
                },
                end: {
                    dateTime: endDate.toISOString(),
                    timeZone: 'Australia/Melbourne'
                },
                reminders: {
                    useDefault: false,
                    overrides: [
                        { method: 'popup', minutes: 0 },
                        { method: 'popup', minutes: 10 }
                    ]
                },
                extendedProperties: {
                    private: {
                        ops_message_uid: String(raw.message_uid || '')
                    }
                }
            };

            if (googleCalendarEventId) {
                try {
                    const updatedEv = await axios.put(
                        `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(googleCalendarEventId)}`,
                        eventBody,
                        { headers: authHeaders, timeout: 10000 }
                    );
                    if (updatedEv.data && updatedEv.data.id) googleCalendarEventId = updatedEv.data.id;
                } catch (putErr) {
                    const createdEv = await axios.post(
                        'https://www.googleapis.com/calendar/v3/calendars/primary/events',
                        eventBody,
                        { headers: authHeaders, timeout: 10000 }
                    );
                    if (createdEv.data && createdEv.data.id) googleCalendarEventId = createdEv.data.id;
                }
            } else {
                const createdEv = await axios.post(
                    'https://www.googleapis.com/calendar/v3/calendars/primary/events',
                    eventBody,
                    { headers: authHeaders, timeout: 10000 }
                );
                if (createdEv.data && createdEv.data.id) googleCalendarEventId = createdEv.data.id;
            }
        } catch (calErr) {
            console.error('Google Calendar alarm sync error:', calErr.message);
        }
    } else if (googleCalendarEventId) {
        try {
            await axios.delete(
                `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(googleCalendarEventId)}`,
                { headers: authHeaders, timeout: 10000 }
            );
            googleCalendarEventId = null;
        } catch (e) {
            googleCalendarEventId = null;
        }
    }

    return {
        success: true,
        message_uid: raw.message_uid,
        google_task_id: googleTaskId,
        google_task_list_id: taskListId,
        google_calendar_event_id: googleCalendarEventId
    };
}

/**
 * Endpoint specifically for 2-way Google Tasks + Reminder Calendar sync
 */
app.post('/google-tasks-sync', async (req, res) => {
    const payload = req.body;
    console.log(`\n[Nodeifier] Received Google Tasks sync request: ${payload?.body?.action || payload?.action || 'upsert'}`);

    try {
        const result = await handleGoogleTasksSyncPayload(payload);
        console.log("✅ Google Tasks sync processed successfully:", JSON.stringify(result));
        return res.status(200).json(result);
    } catch (error) {
        console.error("❌ Error processing Google Tasks sync:", error.message);
        return res.status(500).json({ success: false, message: 'Failed to process Google Tasks sync', error: error.message });
    }
});

// Background 2-way poll every 30 seconds (only when Google OAuth env vars are configured)
if (GOOGLE_OAUTH_CONFIG.client_id && GOOGLE_OAUTH_CONFIG.client_secret && GOOGLE_OAUTH_CONFIG.refresh_token) {
    setInterval(async () => {
        try {
            await handleGoogleTasksSyncPayload({ action: 'poll' });
        } catch (err) {
            console.error('[Google Tasks Auto-Poll] Error:', err.message);
        }
    }, 30000);
}


const PORT = process.env.PORT || 4312;
app.listen(PORT, () => {
    console.log(`Nodeifier listening on port ${PORT}`);
    console.log(`Target Webhook: ${process.env.PUSH_WEBHOOK_URL || 'Using default n8n URL'}`);
});