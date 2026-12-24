import { applyCardOrder, setStatusUI, updateAutoPauseStatusUI, updateLogUI, updateRecordingStatusUI, updateReplayStatusUI, updateUI } from './uiUpdater.js';
import { connect, sendMessage } from './websocketClient.js';

let isRecording = false;
let isPaused = false;

// --- DOM Element References ---
const resetButton = document.getElementById('reset-button');
const resumeButton = document.getElementById('resume-session-button');
const recordButton = document.getElementById('record-button');
const pauseButton = document.getElementById('pause-button');
const autoPauseEnabledCheckbox = document.getElementById('auto-pause-enabled');
const autoPauseDelayInput = document.getElementById('auto-pause-delay');
const copyLogButton = document.getElementById('copy-log-button');
const logDisplay = document.getElementById('event-log-display');

// --- URL Parameter Handling ---
const urlParams = new URLSearchParams(window.location.search);
const showParam = urlParams.get('show');

if (showParam === 'left') {
    document.getElementById('right-column').style.display = 'none';
    document.getElementById('column-container').style.justifyContent = 'flex-start';
} else if (showParam === 'right') {
    document.getElementById('left-column').style.display = 'none';
    document.getElementById('column-container').style.justifyContent = 'flex-end';
}

// --- WebSocket Event Listeners (via document) ---
document.addEventListener('ws:open', () => setStatusUI(true));
document.addEventListener('ws:close', () => setStatusUI(false));

document.addEventListener('ws:full_update', (event) => {
    updateUI(event.detail);
});

document.addEventListener('ws:obs_recording_state', (event) => {
    isRecording = event.detail.isRecording;
    isPaused = !!event.detail.isPaused;
    updateRecordingStatusUI(isRecording, isPaused, event.detail.pauseReason || null);
});

document.addEventListener('ws:obs_auto_pause_state', (event) => {
    updateAutoPauseStatusUI(event.detail);
});

document.addEventListener('ws:log_update', (event) => {
    updateLogUI(event.detail);
});

document.addEventListener('ws:layout_apply', (event) => {
    console.log('レイアウト更新を適用:', event.detail);
    applyCardOrder(event.detail);
});

document.addEventListener('ws:obs_replay_state', (event) => {
    updateReplayStatusUI(event.detail);
});


// --- DOM Event Listeners ---
resetButton.addEventListener('click', () => {
    sendMessage('reset_stats');
    console.log('リセット要求を送信しました。');
});

resumeButton.addEventListener('click', () => {
    sendMessage('resume_last_session');
});

recordButton.addEventListener('click', () => {
    const command = isRecording ? 'stop_obs_recording' : 'start_obs_recording';
    sendMessage(command);
    console.log(`${command} 要求を送信しました。`);
});

if (pauseButton) {
    pauseButton.addEventListener('click', () => {
        const command = isPaused ? 'resume_obs_recording' : 'pause_obs_recording';
        sendMessage(command);
        console.log(`${command} 要求を送信しました。`);
    });
}

const sendAutoPauseConfigUpdate = () => {
    const enabled = autoPauseEnabledCheckbox ? autoPauseEnabledCheckbox.checked : true;
    const parsedDelay = autoPauseDelayInput ? parseInt(autoPauseDelayInput.value, 10) : 5;
    const delaySeconds = Number.isNaN(parsedDelay) ? 5 : Math.max(0, parsedDelay);
    sendMessage('update_obs_auto_pause_config', {
        enabled,
        delaySeconds
    });
    console.log('自動ポーズ設定更新を送信しました:', { enabled, delaySeconds });
};

if (autoPauseEnabledCheckbox) {
    autoPauseEnabledCheckbox.addEventListener('change', sendAutoPauseConfigUpdate);
}
if (autoPauseDelayInput) {
    autoPauseDelayInput.addEventListener('change', sendAutoPauseConfigUpdate);
}

copyLogButton.addEventListener('click', () => {
    if (logDisplay.value) {
        const rawLog = logDisplay.value;
        const chapterLog = rawLog
            .split('\n')
            .filter(line => !line.startsWith('*'))
            .map(line => line.replace(/^\[(\d{2}:\d{2}:\d{2})\]\s(?:--\s)?(.+?)(?:\s--)?$/, '$1 - $2'))
            .join('\n');

        navigator.clipboard.writeText(chapterLog)
            .then(() => {
                copyLogButton.textContent = 'Copied！';
                setTimeout(() => { copyLogButton.textContent = 'Copy Log'; }, 2000);
            })
            .catch(err => console.error('コピーに失敗しました:', err));
    }
});

// --- OBS Replay Buffer Event Listeners ---
const replaySaveButton = document.getElementById('replay-save-button');
const replayToggleButton = document.getElementById('replay-toggle-button');
const replaySettingEnabled = document.getElementById('replay-setting-enabled');
const replaySettingDelay = document.getElementById('replay-setting-delay');
const replaySettingExtend = document.getElementById('replay-setting-extend');

if (replaySaveButton) {
    replaySaveButton.addEventListener('click', () => {
        sendMessage('save_obs_replay_buffer');
        console.log('リプレイバッファ保存要求を送信しました。');
    });
}

if (replayToggleButton) {
    replayToggleButton.addEventListener('click', () => {
        sendMessage('toggle_obs_replay_buffer');
        console.log('リプレイバッファ開始/停止切り替え要求を送信しました。');
    });
}

const sendReplayConfigUpdate = () => {
    const enabled = replaySettingEnabled ? replaySettingEnabled.checked : true;
    const delaySeconds = replaySettingDelay ? parseFloat(replaySettingDelay.value) || 3 : 3;
    const multiKillExtend = replaySettingExtend ? replaySettingExtend.checked : true;
    sendMessage('update_obs_replay_config', {
        enabled,
        delaySeconds,
        multiKillExtend
    });
    console.log('リプレイ設定更新を送信しました:', { enabled, delaySeconds, multiKillExtend });
};

if (replaySettingEnabled) {
    replaySettingEnabled.addEventListener('change', sendReplayConfigUpdate);
}
if (replaySettingDelay) {
    replaySettingDelay.addEventListener('change', sendReplayConfigUpdate);
}
if (replaySettingExtend) {
    replaySettingExtend.addEventListener('change', sendReplayConfigUpdate);
}

// --- SortableJS Initialization ---
document.addEventListener('DOMContentLoaded', () => {
    const columns = {
        'left-column': document.getElementById('left-column'),
        'right-column': document.getElementById('right-column')
    };

    const emitOrder = () => {
        const columnsData = {};
        for (const id in columns) {
            columnsData[id] = Array.from(columns[id].querySelectorAll('.card')).map(card => card.dataset.id);
        }
        const collapsed = {};
        document.querySelectorAll('.toggle-checkbox').forEach(checkbox => {
            if (checkbox.id) {
                collapsed[checkbox.id] = !checkbox.checked;
            }
        });
        sendMessage('layout_update', {
            columns: columnsData,
            collapsed: collapsed
        });
    };

    const sortableOptions = {
        group: 'shared',
        animation: 150,
        handle: '.drag-handle',
        ghostClass: 'sortable-ghost',
        chosenClass: 'sortable-chosen',
        onEnd: emitOrder
    };

    for (const id in columns) {
        if (columns[id]) {
            new Sortable(columns[id], sortableOptions);
        }
    }

    document.querySelectorAll('.toggle-checkbox').forEach(checkbox => {
        checkbox.addEventListener('change', emitOrder);
    });

    // Start the WebSocket connection
    connect();
});
