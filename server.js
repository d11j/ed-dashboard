// Elite: Dangerous Real-time Dashboard - Server
import crypto from 'crypto';
import express from 'express';
import http from 'http';
import { Low } from 'lowdb';
import { JSONFile } from 'lowdb/node';
import { EventSubscription, OBSWebSocket } from 'obs-websocket-js';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { AUTO_PAUSE_DELAY_SECONDS, MAX_OBS_RETRIES, PORT } from './src/constants.js';
import JournalProcessor from './src/journalProcessor.js';
import { ObsAutoPauseManager } from './src/obsAutoPauseManager.js';
import { ObsReplayManager } from './src/obsReplayManager.js';
import { getInitialState } from './src/utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// --- DBのセットアップ ---
const defaultData = {
    layout: {
        columns: {
            'left-column': ['ship-status', 'rank-progression', 'mission', 'event-log', 'obs-replay'],
            'right-column': ['combat', 'trading', 'exploration', 'material']
        },
        collapsed: {}
    },
    replayConfig: {
        enabled: true,
        delaySeconds: 3,
        multiKillExtend: true
    },
    autoPauseConfig: {
        enabled: true,
        delaySeconds: AUTO_PAUSE_DELAY_SECONDS
    },
    history: []
};
const adapter = new JSONFile('db.json');
const db = new Low(adapter, defaultData);
await db.read(); // 既存のdb.jsonからデータを読み込む

// db.jsonが空オブジェクトや旧構造の場合にデフォルト値を適用する
db.data = { ...defaultData, ...db.data };
if (!db.data.layout || !db.data.layout.columns) {
    db.data.layout = defaultData.layout;
}
db.data.history = db.data.history || [];
db.data.replayConfig = { ...defaultData.replayConfig, ...db.data.replayConfig };
db.data.autoPauseConfig = { ...defaultData.autoPauseConfig, ...db.data.autoPauseConfig };

// --- OBS Replay Manager / Auto Pause Manager の初期化 ---
const obsReplayManager = new ObsReplayManager(db.data.replayConfig);
const obsAutoPauseManager = new ObsAutoPauseManager(db.data.autoPauseConfig);

// --- グローバル状態変数 ---
let initialState = getInitialState(); // デフォルトの初期状態

// DBの履歴から最新のセッションデータのランク情報のみを取得し、初期状態として設定する
if (db.data.history && db.data.history.length > 0) {
    console.log('DBから最新のランク情報を復元します。');
    const lastSession = db.data.history[db.data.history.length - 1];

    // lastSessionにprogressプロパティが存在する場合、それだけを復元する
    if (lastSession && lastSession.progress) {
        initialState.progress = JSON.parse(JSON.stringify(lastSession.progress));
    }
}

/** イベントログの更新を全クライアントに通知する */
function broadcastLogUpdate(eventLog) {
    const payload = JSON.stringify({ type: 'log_update', payload: eventLog });
    wss.clients.forEach(client => {
        if (client.readyState === client.OPEN) {
            client.send(payload);
        }
    });
}

const broadcastUpdate = (state) => {
    const payload = JSON.stringify({ type: 'full_update', payload: makePayload(state) });
    wss.clients.forEach((client) => {
        if (client.readyState === client.OPEN) {
            client.send(payload);
        }
    });
};

/** OBSの録画を停止する */
const stopRecording = async () => {
    // OBSに接続されていない場合は何もしない
    if (!obs.identified) {
        return;
    }
    try {
        const { outputActive } = await obs.call('GetRecordStatus');
        if (outputActive) {
            console.log('セッション終了を検知し、録画を自動停止します。');
            await obs.call('StopRecord');
        }
    } catch (e) {
        // GetRecordStatusが利用できない場合(OBS未接続など)はエラーになるが、無視して良い
        if (e.code !== 'NotConnected') {
            console.error('録画の自動停止中にエラー:', e);
        }
    }
};

// --- ExpressサーバーとWebSocketサーバーのセットアップ ---
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// --- JournalProcessorのインスタンス化 ---
const journalProcessor = new JournalProcessor(initialState);
journalProcessor.on('update', broadcastUpdate);
journalProcessor.on('logUpdate', broadcastLogUpdate);
journalProcessor.on('sessionEnd', stopRecording);

journalProcessor.startMonitoring();

wss.on('connection', (ws) => {
    ws.id = crypto.randomUUID(); // 各クライアントに一意のIDを割り当て
    console.log(`クライアントが接続しました。 ID: ${ws.id}`);
    ws.send(JSON.stringify({ type: 'full_update', payload: makePayload(journalProcessor.state) }));
    ws.send(JSON.stringify({ type: 'log_update', payload: journalProcessor.eventLog })); // 接続時に現在のログを送信
    ws.send(JSON.stringify({ type: 'layout_apply', payload: db.data.layout })); // 接続時にDBから読み込んだ順序を送信
    ws.send(JSON.stringify({
        type: 'obs_recording_state',
        payload: {
            ...journalProcessor.getRecordingState(),
            pauseReason: obsAutoPauseManager.getPauseReason()
        }
    })); // 接続時に録画状態を送信
    ws.send(JSON.stringify({ type: 'obs_replay_state', payload: obsReplayManager.getState() })); // 接続時にリプレイバッファ状態を送信
    ws.send(JSON.stringify({ type: 'obs_auto_pause_state', payload: obsAutoPauseManager.getState() })); // 接続時に自動ポーズ設定・状態を送信

    ws.on('message', async (message) => {
        try {
            const data = JSON.parse(message);
            if (data.type === 'reset_stats') {
                console.log('リセット要求を受信しました。統計情報を初期化します。');
                await persistSessionData(); // 状態をリセットする前に現在のセッションを保存
                journalProcessor.resetState(getInitialState());
            } else if (data.type === 'start_obs_recording') {
                await obs.call('StartRecord');
            } else if (data.type === 'stop_obs_recording') {
                await obs.call('StopRecord');
            } else if (data.type === 'pause_obs_recording') {
                obsAutoPauseManager.onManualPauseRequested();
                await obs.call('PauseRecord');
            } else if (data.type === 'resume_obs_recording') {
                obsAutoPauseManager.onManualResumeRequested();
                await obs.call('ResumeRecord');
            } else if (data.type === 'toggle_pause_obs_recording') {
                const { isPaused } = journalProcessor.getRecordingState();
                if (isPaused) {
                    obsAutoPauseManager.onManualResumeRequested();
                } else {
                    obsAutoPauseManager.onManualPauseRequested();
                }
                await obs.call('ToggleRecordPause');
            } else if (data.type === 'update_obs_auto_pause_config') {
                obsAutoPauseManager.updateConfig(data.payload);
                db.data.autoPauseConfig = { ...db.data.autoPauseConfig, ...obsAutoPauseManager.getState().config };
                await db.write();
            } else if (data.type === 'start_obs_replay_buffer') {
                await obsReplayManager.startReplayBuffer();
            } else if (data.type === 'stop_obs_replay_buffer') {
                await obsReplayManager.stopReplayBuffer();
            } else if (data.type === 'toggle_obs_replay_buffer') {
                await obsReplayManager.toggleReplayBuffer();
            } else if (data.type === 'save_obs_replay_buffer') {
                await obsReplayManager.triggerManualSave();
            } else if (data.type === 'update_obs_replay_config') {
                obsReplayManager.updateConfig(data.payload);
                db.data.replayConfig = { ...db.data.replayConfig, ...obsReplayManager.getState().config };
                await db.write();
            } else if (data.type === 'layout_update') {
                db.data.layout = data.payload;
                await db.write(); // DBにレイアウトを保存
                // 送信元以外の全クライアントに更新を通知
                wss.clients.forEach(client => {
                    if (client.id !== ws.id && client.readyState === client.OPEN) {
                        client.send(JSON.stringify({ type: 'layout_apply', payload: db.data.layout }));
                    }
                });
            } else if (data.type === 'resume_last_session') {
                console.log('最後のセッションの再開要求を受信しました。');
                const lastSession = db.data.history?.[db.data.history.length - 1];
                if (lastSession && journalProcessor.isResumable()) {
                    journalProcessor.resumeState(lastSession);
                } else {
                    console.warn('復元可能なセッションがないか、復元不可能なタイミングのため要求を拒否しました。');
                }
            } else if (data.type === 'get_history') {
                // 履歴データの要求に応じて、DBから読み込んだデータを送信
                ws.send(JSON.stringify({ type: 'history_data', payload: db.data.history || [] }));
            }
        } catch (e) {
            console.error('受信メッセージの処理中にエラー:', e);
        }
    });
});

// --- OBS WebSocketクライアントのセットアップ ---
const obs = new OBSWebSocket();
async function connectToOBSAtStartup() {
    for (let i = 0; i < MAX_OBS_RETRIES; i++) {
        try {
            console.log(`OBS WebSocketへの接続を試みます... (試行 ${i + 1}/${MAX_OBS_RETRIES})`);
            // OBS接続部分
            await obs.connect(
                process.env.OBS_WEBSOCKET_URL || 'ws://localhost:4455',
                process.env.OBS_WEBSOCKET_PASSWORD, // 環境変数からパスワードを読み込む
                { eventSubscriptions: EventSubscription.Outputs }
            );
            console.log('OBS WebSocketに接続しました。');
            obsReplayManager.setObs(obs);
            obsAutoPauseManager.setObs(obs);
            try {
                const replayStatus = await obs.call('GetReplayBufferStatus');
                obsReplayManager.setActive(replayStatus.outputActive);
            } catch {
                // GetReplayBufferStatus失敗は無視
            }
            try {
                const { outputActive, outputPaused } = await obs.call('GetRecordStatus');
                if (outputActive) {
                    if (outputPaused) {
                        journalProcessor.handleRecordingStarted(new Date());
                        journalProcessor.handleRecordingPaused(new Date());
                    } else {
                        journalProcessor.handleRecordingStarted(new Date());
                    }
                    obsAutoPauseManager.onRecordingStateChanged({ isRecording: true, isPaused: !!outputPaused });
                    const obsStatePayload = {
                        type: 'obs_recording_state',
                        payload: {
                            ...journalProcessor.getRecordingState(),
                            pauseReason: obsAutoPauseManager.getPauseReason()
                        }
                    };
                    wss.clients.forEach(client => {
                        if (client.readyState === client.OPEN) {
                            client.send(JSON.stringify(obsStatePayload));
                        }
                    });
                }
            } catch {
                // GetRecordStatus失敗は無視
            }
            return; // 接続に成功したので関数を終了
        } catch (error) {
            if (i < MAX_OBS_RETRIES - 1) {
                // 最後でないなら5秒待機
                await new Promise(resolve => setTimeout(resolve, 5000));
            }
        }
    }
    // ループが完了しても接続できなかった場合
    console.error('OBSへの接続に失敗しました。OBS連携機能は無効になります。');
}

obs.on('ConnectionClosed', () => {
    // 接続が切れたことを通知するのみで、再接続は試みない
    console.error('OBS WebSocketとの接続が切れました。');
    obsReplayManager.setActive(false);
    obsAutoPauseManager.onRecordingStateChanged({ isRecording: false, isPaused: false });
});

obs.on('RecordStateChanged', (data) => {
    console.log(`RecordStateChanged: ${JSON.stringify(data)}`);
    const { outputActive, outputState } = data;

    // 遷移途中の状態（STARTING, STOPPING, PAUSING, RESUMING）は確定状態を待つ
    if ([
        'OBS_WEBSOCKET_OUTPUT_STARTING',
        'OBS_WEBSOCKET_OUTPUT_STOPPING',
        'OBS_WEBSOCKET_OUTPUT_PAUSING',
        'OBS_WEBSOCKET_OUTPUT_RESUMING'
    ].includes(outputState)) {
        return;
    }

    let isRecording = outputActive;
    let isPaused = false;

    if (outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED') {
        isRecording = true;
        isPaused = false;
        journalProcessor.handleRecordingStarted(new Date());
    } else if (outputState === 'OBS_WEBSOCKET_OUTPUT_PAUSED') {
        isRecording = true;
        isPaused = true;
        journalProcessor.handleRecordingPaused(new Date());
    } else if (outputState === 'OBS_WEBSOCKET_OUTPUT_RESUMED') {
        isRecording = true;
        isPaused = false;
        journalProcessor.handleRecordingResumed(new Date());
    } else if (outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') {
        isRecording = false;
        isPaused = false;
        journalProcessor.handleRecordingStopped(new Date());
    } else {
        return; // 未知の状態の場合は処理をスキップ
    }

    obsAutoPauseManager.onRecordingStateChanged({ isRecording, isPaused });

    const obsStatePayload = {
        type: 'obs_recording_state',
        payload: {
            isRecording,
            isPaused,
            pauseReason: obsAutoPauseManager.getPauseReason()
        }
    };
    wss.clients.forEach(client => {
        if (client.readyState === client.OPEN) {
            client.send(JSON.stringify(obsStatePayload));
        }
    });
});

/**
 * ターゲットリスト（撃墜数など）をTOP5と「その他」に集約する
 * @param {Object} targets - 元のターゲットオブジェクト
 * @returns {Object} - 集約後のターゲットオブジェクト
 */
function aggregateTop5(targets) {
    if (!targets) {
        return {};
    }
    const sorted = Object.entries(targets).sort(([, a], [, b]) => b - a);
    if (sorted.length <= 5) {
        return targets;
    }

    const newTargets = {};
    const top5 = sorted.slice(0, 5);
    for (const [name, count] of top5) {
        newTargets[name] = count;
    }
    const othersTotal = sorted.slice(5).reduce((sum, [, count]) => sum + count, 0);
    if (othersTotal > 0) {
        newTargets['OTHERS'] = othersTotal;
    }
    return newTargets;
}

/**
 * マテリアルの詳細リストをカテゴリごとにTOP5と「その他」に集約する
 * @param {Object} materialDetails - 元のマテリアル詳細オブジェクト
 * @returns {Object} - 集約後のマテリアル詳細オブジェクト
 */
function aggregateMaterialDetails(materialDetails) {
    if (!materialDetails) {
        return {};
    }
    const newMaterialDetails = {};
    for (const category in materialDetails) {
        const materialsInCategory = materialDetails[category];
        // カテゴリごとに集約処理を呼び出す
        newMaterialDetails[category] = aggregateTop5(materialsInCategory);
    }
    return newMaterialDetails;
}

/**
 * クライアント送信用にstateオブジェクトを整形・計算する
 * @param {Object} state - JournalProcessorの現在のstate
 * @returns {Object} - クライアントに送信するペイロード
 */
function makePayload(state) {
    // クライアントに送信する用の状態オブジェクトをディープコピー
    const stateForBroadcast = JSON.parse(JSON.stringify(state));

    // 復元可能フラグを追加
    stateForBroadcast.isResumable = journalProcessor.isResumable();

    // セッションの経過時間を取得
    const elapsedHours = journalProcessor.getElapsedSessionHours();

    if (elapsedHours !== null && elapsedHours > 0) {
        // 時間あたり利益
        stateForBroadcast.trading.profitPerHour = state.trading.profit / elapsedHours;
        // 時間あたり懸賞金額 (Bounty + CombatBond)
        stateForBroadcast.bounty.bountyPerHour = state.bounty.totalRewards / elapsedHours;
    } else {
        stateForBroadcast.trading.profitPerHour = 0;
        stateForBroadcast.bounty.bountyPerHour = 0;
    }

    // トンあたりの利益
    stateForBroadcast.trading.profitPerTon = state.trading.unitsSold > 0 ? state.trading.profit / state.trading.unitsSold : 0;

    // ROI (投資利益率)
    stateForBroadcast.trading.roi = state.trading.totalBuy > 0 ? (state.trading.profit / state.trading.totalBuy) * 100 : 0;

    // bounty.targetsを処理し、TOP5と「その他」に集約する
    stateForBroadcast.bounty.targets = aggregateTop5(state.bounty.targets);

    // materials.detailsをカテゴリごとに処理し、TOP5と「その他」に集約する
    stateForBroadcast.materials.details = aggregateMaterialDetails(state.materials.details);
    return stateForBroadcast;
}

/** 現在のセッションデータをDBに保存する */
async function persistSessionData() {
    // 現在のセッションデータを履歴に追加
    // journalProcessor.stateには、makePayloadで計算される派生データ（時間効率など）が含まれない点に注意
    const finalState = makePayload(journalProcessor.state);
    const sessionData = {
        date: new Date().toISOString(),
        session_duration_hours: journalProcessor.getElapsedSessionHours(),
        ...finalState
    };

    // 循環参照や巨大すぎるデータなどを排除
    delete sessionData.materials.details;
    delete sessionData.bounty.targets;

    if (sessionData.session_duration_hours > 0.01) { // 1分未満のセッションは保存しない
        db.data.history = [...db.data.history, sessionData]; // 配列の末尾にセッションデータを追加
        await db.write();
        console.log('セッションデータを保存しました。');
    } else {
        console.log('セッション時間が短すぎるため、データは保存されませんでした。');
    }
}

// --- OBSリプレイバッファ連携の配線 ---
journalProcessor.on('combatKillDeath', (data) => {
    obsReplayManager.onCombatKillDeath(data);
});

obsReplayManager.on('stateChange', (state) => {
    const payload = JSON.stringify({ type: 'obs_replay_state', payload: state });
    wss.clients.forEach(client => {
        if (client.readyState === client.OPEN) {
            client.send(payload);
        }
    });
});

// --- OBS自動ポーズ連携の配線 ---
journalProcessor.on('statusUpdate', (data) => {
    obsAutoPauseManager.onStatusUpdate(data);
});

journalProcessor.on('loadoutUpdated', (shipState) => {
    obsAutoPauseManager.onLoadoutUpdate(shipState);
});

obsAutoPauseManager.on('stateChange', (state) => {
    const payload = JSON.stringify({ type: 'obs_auto_pause_state', payload: state });
    wss.clients.forEach(client => {
        if (client.readyState === client.OPEN) {
            client.send(payload);
        }
    });
});

// --- サーバーシャットダウン処理 ---
process.on('SIGINT', async () => {
    obsReplayManager.destroy();
    obsAutoPauseManager.destroy();
    console.log('サーバーシャットダウン処理を開始します (SIGINT)...');

    // すべてのWebSocketクライアント接続を強制的に切断
    console.log('すべてのWebSocketクライアントを切断します...');
    wss.clients.forEach(client => {
        client.terminate();
    });

    await stopRecording();
    await persistSessionData();

    server.close(() => {
        console.log('サーバーを正常にシャットダウンしました。');
        process.exit(0);
    });
});

// --- サーバー起動 ---
server.listen(PORT, () => {
    console.log(`サーバーがポート ${PORT} で起動しました。`);
    console.log(`ダッシュボードを開く: http://localhost:${PORT}`);
    connectToOBSAtStartup(); // OBSへの接続を開始
});

export { app, server, wss, journalProcessor, db, obsAutoPauseManager };
