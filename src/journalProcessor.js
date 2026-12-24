import chokidar from 'chokidar';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { createInterface } from 'readline';
import { ALL_RANKS, COMBAT_RANKS, FUEL_HISTORY_LENGTH, JOURNAL_DIR, SCAN_VALUES, STATUS_FLAGS, UI_DEBOUNCE } from './constants.js';
import { formatElapsedTime, getInitialState } from './utils.js';

export class JournalProcessor extends EventEmitter {
    #pilotRanks = {}; // 敵パイロットのランク情報を保持
    #processedFiles = {};
    #activeMissions = {}; // 進行中のミッション情報を保持
    #activePassengerMissions = new Map(); // 進行中の旅客ミッション情報を保持
    #factionAllegianceMap = {}; // 現在の星系の派閥と所属のマップ
    #watcher = null;
    #statusWatcher = null;

    // 状態管理フラグ
    #wasHardpointsDeployed = false; // ハードポイントの以前の状態
    #isLandingSequence = false;  // 着陸シーケンス中
    #wasLandingGearDown = false; // ランディングギアの以前の状態
    #isInitialTakeoffComplete = false; // セッション開始後の初回離陸が完了したか
    #isRecording = false; // 録画中フラグ
    #isRecordingPaused = false; // 録画一時停止中フラグ
    #recordingStartTime = null; // 録画開始時刻
    #recordingSegmentStartTime = null; // 現在の録画区間の開始時刻
    #recordedDuration = 0; // 一時停止前までに蓄積された録画時間（ミリ秒）
    #isInGame = false; // ゲームのメインモードかどうか
    #isLoading = false; // LoadGame～Locationの間trueになるフラグ
    #isInitialLoaded = false; // 初回ロードが完了したかどうか
    #sessionStartTimer = null;
    #efficiencyStartTime = null;
    #updateTimer = null; // デバウンス用タイマー
    #isResumable = true; // セッション復元が可能かどうかのフラグ
    eventLog = []; // イベントログ
    #scannedBodiesInSystem = new Set();
    #targetPrefixes = new Set();
    #fuelHistoryTimer = null; // 燃料履歴記録用のタイマーID
    #isInSupercruise = false; // スーパークルーズ中フラグ
    #lastDestinationDropName = null; // 直前のドロップ先名称

    #miningRushOptions = {
        windowMs: 60 * 1000,
        threshold: 5,
        cooldownMs: 180 * 1000
    };
    #miningRefinedHistory = new Map();
    #miningRushLastTrigger = new Map();

    #eventHandlers;

    constructor(initialState, options = {}) {
        super();
        this.state = initialState;
        this.#isResumable = true; // 初期状態では復元可能

        if (options && options.miningRush) {
            this.setMiningRushOptions(options.miningRush);
        }

        // --- イベントハンドラマップ ---
        this.#eventHandlers = {
            'LoadGame': this.#handleLoadGame,
            'Shutdown': this.#handleSessionEnd,
            'Music': this.#handleMusic,
            'Undocked': this.#handleTakeoff,
            'Liftoff': this.#handleTakeoff,
            'Bounty': this.#handleBounty,
            'FSDJump': this.#handleLocationChange,
            'Location': this.#handleLocationChange,
            'SupercruiseEntry': this.#handleSupercruiseEntry,
            'SupercruiseExit': this.#handleSupercruiseExit,
            'SupercruiseDestinationDrop': this.#handleSupercruiseDestinationDrop,
            'USSDrop': this.#handleUSSDrop,
            'DockingGranted': this.#handleDockingGranted,
            'DockingCancelled': this.#handleDockingCancelled,
            'Docked': this.#handleDockingComplete,
            'Touchdown': this.#handleDockingComplete,
            'ShipTargeted': this.#handleShipTargeted,
            'MaterialCollected': this.#handleMaterialCollected,
            'FactionKillBond': this.#handleFactionKillBond,
            'PVPKill': this.#handlePVPKill,
            'Died': this.#handleDied,
            'MissionAccepted': this.#handleMissionAccepted,
            'MissionCompleted': this.#handleMissionCompleted,
            'MissionFailed': this.#handleMissionAbandonedOrFailed,
            'MissionAbandoned': this.#handleMissionAbandonedOrFailed,
            'MarketBuy': this.#handleMarketBuy,
            'MarketSell': this.#handleMarketSell,
            'Scan': this.#handleScan,
            'Progress': this.#handleProgress,
            'Rank': this.#handleRank,
            'Promotion': this.#handleRank,
            'Loadout': this.#handleLoadout,
            'Cargo': this.#handleCargo
        };

        if (process.env.DEBUG_PFX) {
            process.env.DEBUG_PFX.split(',').forEach(pfx => {
                this.#targetPrefixes.add(pfx);
            });
        } else {
            this.#targetPrefixes.add(this.#getCurrentPrefix());
        }
    }

    /**
     * 採掘ラッシュ検知のパラメータを設定・更新する
     * @param {object} options
     * @param {number} [options.windowMs] - 判定時間枠（ミリ秒）
     * @param {number} [options.windowSec] - 判定時間枠（秒）
     * @param {number} [options.threshold] - 閾値（精錬完了個数）
     * @param {number} [options.cooldownMs] - クールダウン（ミリ秒）
     * @param {number} [options.cooldownSec] - クールダウン（秒）
     */
    setMiningRushOptions(options = {}) {
        if (options.windowMs !== undefined) {
            this.#miningRushOptions.windowMs = options.windowMs;
        } else if (options.windowSec !== undefined) {
            this.#miningRushOptions.windowMs = options.windowSec * 1000;
        }

        if (options.threshold !== undefined) {
            this.#miningRushOptions.threshold = options.threshold;
        }

        if (options.cooldownMs !== undefined) {
            this.#miningRushOptions.cooldownMs = options.cooldownMs;
        } else if (options.cooldownSec !== undefined) {
            this.#miningRushOptions.cooldownMs = options.cooldownSec * 1000;
        }
    }

    /**
     * 採掘ラッシュ検知の現在のパラメータを取得する
     * @returns {{windowMs: number, threshold: number, cooldownMs: number}}
     */
    getMiningRushOptions() {
        return { ...this.#miningRushOptions };
    }

    /**
     * セッションの経過時間を「時間」単位で返す。
     * セッションが開始されていない場合はnullを返す。
     * @returns {number|null}
     */
    getElapsedSessionHours() {
        if (this.#efficiencyStartTime === null) {
            return null;
        }

        return (new Date() - this.#efficiencyStartTime) / (1000 * 60 * 60);
    }

    /** 復元可能状態フラグを返す */
    isResumable() {
        return this.#isResumable;
    }

    /**
     * 現在スーパークルーズ中かどうかを返す
     * @returns {boolean}
     */
    isInSupercruise() {
        return this.#isInSupercruise;
    }

    /**
     * 今日の日付に基づいて、現在のジャーナルファイルの接頭辞を取得する
     * @return {string} 例: "Journal.2024-06-15"
     */
    #getCurrentPrefix() {
        const today = new Date();
        const year = today.getFullYear();
        const month = (today.getMonth() + 1).toString().padStart(2, '0');
        const day = today.getDate().toString().padStart(2, '0');
        const currentPrefix = `Journal.${year}-${month}-${day}`;

        return currentPrefix;
    }

    /**
     * ジャーナルディレクトリを監視し、ファイルの追加や変更を検知して処理を行う
     * 監視開始時に既存のジャーナルファイルも処理する
     */
    startMonitoring() {
        console.log(`ジャーナルディレクトリを監視中: ${JOURNAL_DIR}`);
        this.#watcher = chokidar.watch(JOURNAL_DIR, {
            persistent: true,
            ignoreInitial: false, // 起動時の既存ファイルも処理対象にする
            awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
            depth: 0 // サブディレクトリは監視しない
        });

        // 初期読み込み完了のPromise
        const initialProcessingPromises = [];

        console.log('ジャーナルファイルの初回スキャンと監視を開始します...');

        this.#watcher
            .on('add', (filePath) => {
                const filename = path.basename(filePath);
                this.#targetPrefixes.add(this.#getCurrentPrefix());
                const matchesAnyPrefix = [...this.#targetPrefixes].some(pfx => filename.startsWith(pfx));

                if (matchesAnyPrefix && filename.endsWith('.log')) {
                    if (!this.#isInitialLoaded) {
                        // 初回スキャン中: Promise配列に追加し、ブロードキャストは抑制
                        console.log(`新規ジャーナルファイル検出(初回): ${filename}`);
                        initialProcessingPromises.push(this.#processFile(filePath));
                    } else {
                        // 運用中の新規ファイル追加: 即時処理し、ブロードキャストする
                        console.log(`新規ジャーナルファイル検出: ${filename}`);
                        this.#processFile(filePath);
                    }
                }
            })
            .on('change', (filePath) => {
                const filename = path.basename(filePath);
                const matchesAnyPrefix = [...this.#targetPrefixes].some(pfx => filename.startsWith(pfx));

                if (matchesAnyPrefix && filename.endsWith('.log')) {
                    this.#processFile(filePath);
                }
            })
            .on('ready', async () => {
                console.log('初回スキャン完了。リアルタイム監視中...');

                // すべての初回ファイル処理が完了するのを待つ
                await Promise.all(initialProcessingPromises);
                this.#isInitialLoaded = true;
                console.log('すべてのジャーナル履歴の読み込みが完了しました。');

                // --- Status.jsonの監視をここで開始 ---
                const statusPath = path.join(JOURNAL_DIR, 'Status.json');
                this.#statusWatcher = chokidar.watch(statusPath, {
                    persistent: true,
                    ignoreInitial: true,
                    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 }
                });

                this.#statusWatcher.on('change', (filePath) => {
                    if (!this.#isInGame) { return; }
                    fs.readFile(filePath, 'utf-8', (err, data) => {
                        if (err) { return; }
                        try {
                            const statusData = JSON.parse(data);
                            this.processStatus(statusData);
                        } catch (e) { /* パースエラーは無視 */ }
                    });
                });
                this.emit('update', this.state); // 初回スキャン完了後に一度だけブロードキャスト
            })
            .on('error', (error) => console.error(`ファイル監視エラー: ${error}`));
    }

    get isInitialLoaded() {
        return this.#isInitialLoaded;
    }

    set isInitialLoaded(value) {
        this.#isInitialLoaded = !!value;
    }

    /**
     * 現在の録画状態（録画中か、一時停止中か）を返す
     * @returns {{ isRecording: boolean, isPaused: boolean }}
     */
    getRecordingState() {
        return {
            isRecording: this.#isRecording,
            isPaused: this.#isRecordingPaused
        };
    }

    /**
     * 録画の動画上の経過時間（文字列: hh:mm:ss）を計算して返す
     * 録画中でない場合は null を返す
     * @param {Date} [now=new Date()]
     * @returns {string|null}
     */
    getRecordingElapsedTime(now = new Date()) {
        if (!this.#isRecording) {
            return null;
        }
        if (this.#isRecordingPaused) {
            return formatElapsedTime(this.#recordedDuration);
        }
        const currentSegment = this.#recordingSegmentStartTime ? (now - this.#recordingSegmentStartTime) : 0;
        return formatElapsedTime(this.#recordedDuration + Math.max(0, currentSegment));
    }

    /**
     * 録画開始を処理する
     * @param {Date} [startTime=new Date()]
     */
    handleRecordingStarted(startTime = new Date()) {
        this.#isRecording = true;
        this.#isRecordingPaused = false;
        this.#recordingStartTime = startTime;
        this.#recordingSegmentStartTime = startTime;
        this.#recordedDuration = 0;
        this.eventLog = ['[00:00:00] -- 録画開始 --'];
        this.#miningRefinedHistory.clear();
        this.#miningRushLastTrigger.clear();
        console.log(`録画開始: ${this.#recordingStartTime}`);
        this.emit('logUpdate', this.eventLog);
    }

    /**
     * 録画一時停止を処理する
     * @param {Date} [pauseTime=new Date()]
     */
    handleRecordingPaused(pauseTime = new Date()) {
        if (!this.#isRecording || this.#isRecordingPaused) {
            return;
        }
        if (this.#recordingSegmentStartTime) {
            this.#recordedDuration += Math.max(0, pauseTime - this.#recordingSegmentStartTime);
        }
        this.#recordingSegmentStartTime = null;
        this.#isRecordingPaused = true;
        const elapsedTime = formatElapsedTime(this.#recordedDuration);
        this.eventLog.push(`* [${elapsedTime}] -- 録画一時停止 --`);
        console.log(`録画一時停止: ${elapsedTime}`);
        this.emit('logUpdate', this.eventLog);
    }

    /**
     * 録画再開を処理する
     * @param {Date} [resumeTime=new Date()]
     */
    handleRecordingResumed(resumeTime = new Date()) {
        if (!this.#isRecording || !this.#isRecordingPaused) {
            return;
        }
        this.#recordingSegmentStartTime = resumeTime;
        this.#isRecordingPaused = false;
        const elapsedTime = formatElapsedTime(this.#recordedDuration);
        this.eventLog.push(`* [${elapsedTime}] -- 録画再開 --`);
        console.log(`録画再開: ${elapsedTime}`);
        this.emit('logUpdate', this.eventLog);
    }

    /**
     * 録画停止を処理する
     * @param {Date} [stopTime=new Date()]
     */
    handleRecordingStopped(stopTime = new Date()) {
        if (!this.#isRecording) {
            return;
        }
        if (!this.#isRecordingPaused && this.#recordingSegmentStartTime) {
            this.#recordedDuration += Math.max(0, stopTime - this.#recordingSegmentStartTime);
        }
        const elapsedTime = formatElapsedTime(this.#recordedDuration);
        this.eventLog.push(`[${elapsedTime}] -- 録画停止 --`);
        console.log(`録画停止: ${elapsedTime}`);

        this.#isRecording = false;
        this.#isRecordingPaused = false;
        this.#recordingStartTime = null;
        this.#recordingSegmentStartTime = null;
        this.#recordedDuration = 0;
        this.emit('logUpdate', this.eventLog);
    }


    /**
     * 燃料履歴を1分ごとに記録するタイマーを開始する
     */
    #startFuelHistoryTimer() {
        this.#stopFuelHistoryTimer(); // 既存のタイマーがあれば停止
        this.#fuelHistoryTimer = setInterval(() => {
            this.state.fuel.history.push(this.state.fuel.current);
            if (this.state.fuel.history.length > FUEL_HISTORY_LENGTH) {
                this.state.fuel.history.shift(); // 古い履歴を削除
            }
            // 履歴が更新されたので、UI更新をリクエスト
            this.#requestUpdate();
        }, 60000); // 60秒ごと
        console.log('燃料履歴の記録タイマーを開始しました。');
    }

    /**
     * 統計情報をリセットする
     * @param {object} initialState - 初期状態オブジェクト
     */
    resetState(initialState) {
        this.state = initialState;
        this.#activePassengerMissions.clear();
        this.#isResumable = true; // リセット後は復元可能にする
        this.#efficiencyStartTime = new Date();
        this.#miningRefinedHistory.clear();
        this.#miningRushLastTrigger.clear();
        this.#startFuelHistoryTimer(); // タイマーもリセットして開始
        this.#requestUpdate();
    }

    /**
     * 指定された状態で現在の状態を上書きし、セッションを再開する
     * @param {object} newState - 復元する状態オブジェクト
     */
    resumeState(newState) {
        // 復元用の新しい状態を、まず初期状態のディープコピーとして作成
        const restoredState = JSON.parse(JSON.stringify(getInitialState()));

        // DBから読み込んだデータ(newState)で、restoredStateを上書きしていく
        // これにより、newStateに存在しないプロパティ(targets, detailsなど)は初期状態のまま残る
        for (const key in newState) {
            if (Object.prototype.hasOwnProperty.call(restoredState, key)) {
                // restoredState[key]がオブジェクトで、newState[key]もオブジェクトの場合、マージする
                // これにより、bounty.targetsなどがundefinedで上書きされるのを防ぐ
                if (typeof restoredState[key] === 'object' && restoredState[key] !== null && !Array.isArray(restoredState[key]) &&
                    typeof newState[key] === 'object' && newState[key] !== null && !Array.isArray(newState[key])) {
                    Object.assign(restoredState[key], newState[key]);
                } else {
                    restoredState[key] = newState[key];
                }
            }
        }
        this.state = restoredState;
        this.#activePassengerMissions.clear();
        this.#isResumable = false; // 復元後は再度復元できないようにする
        this.#efficiencyStartTime = new Date(); // 再開時点から効率計算を開始
        this.#startFuelHistoryTimer(); // 再開時にもタイマーを開始
        this.#requestUpdate();
    }

    /**
     * 状態更新をデバウンス付きで通知する
     */
    #requestUpdate() {
        // 初回ロード完了前は、readyイベントで一括更新するため個別の更新は行わない
        if (!this.#isInitialLoaded) { return; }

        if (this.#updateTimer) {
            clearTimeout(this.#updateTimer);
        }
        this.#updateTimer = setTimeout(() => {
            this.emit('update', this.state);
            this.#updateTimer = null;
        }, UI_DEBOUNCE);
    }

    /**
     * ファイルを読み込み、ジャーナルエントリを処理する
     * @param {string} filePath - 処理するファイルのパス
     */
    async #processFile(filePath) {
        const start = this.#processedFiles[filePath] || 0;
        let stats;
        try {
            stats = fs.statSync(filePath);
        } catch (e) {
            console.error(`ファイル情報の取得に失敗: ${filePath}`, e);
            return;
        }
        const end = stats.size;
        if (start >= end) {
            return;
        }
        const stream = fs.createReadStream(filePath, { encoding: 'utf-8', start });
        const rl = createInterface({ input: stream, crlfDelay: Infinity });
        for await (const line of rl) {
            this.processJournalLine(line);
        }
        this.#processedFiles[filePath] = end;
    }

    /**
     * Status.jsonをパースし、状態変化に応じてログを記録する
     * @param {object} statusData - Status.jsonから読み込んだJSONオブジェクト
     */
    processStatus(statusData) {
        if (!statusData) {
            return;
        }

        const now = new Date();
        const flags = statusData.Flags;

        // 現在の状態を取得
        const isHardpointsDeployed = (flags & STATUS_FLAGS.HARDPOINTS_DEPLOYED) !== 0;
        const isInSupercruise = (flags & STATUS_FLAGS.IN_SUPERCRUISE) !== 0;
        const isLandingGearDown = (flags & STATUS_FLAGS.LANDING_GEAR_DOWN) !== 0;

        // 変更点を検出
        const hardpointsChanged = isHardpointsDeployed !== this.#wasHardpointsDeployed;
        const landingGearChanged = isLandingGearDown !== this.#wasLandingGearDown;

        // 着陸シーケンスの開始/中断条件を判定
        const shouldStartLandingSequence = isLandingGearDown && !this.#isLandingSequence && this.#isInitialTakeoffComplete;
        const shouldCancelLandingSequence = !isLandingGearDown && this.#isLandingSequence;

        // 録画中の場合はログを生成
        if (this.#isRecording) {
            const elapsedTime = this.getRecordingElapsedTime(now);
            const isPausedPrefix = this.#isRecordingPaused ? '* ' : '';

            // ハードポイントの状態変化ログ
            if (hardpointsChanged && !isInSupercruise) {
                const logMessage = isHardpointsDeployed ? '-- 戦闘開始 --' : '-- 戦闘終了 --';
                this.eventLog.push(`${isPausedPrefix}[${elapsedTime}] ${logMessage}`);
                this.emit('logUpdate', this.eventLog);
            }

            // 着陸シーケンスのログ
            if (landingGearChanged) {
                if (shouldStartLandingSequence) {
                    this.eventLog.push(`${isPausedPrefix}[${elapsedTime}] -- 着陸開始 --`);
                    this.emit('logUpdate', this.eventLog);
                } else if (shouldCancelLandingSequence) {
                    this.eventLog.push(`${isPausedPrefix}[${elapsedTime}] -- 着陸中断 --`);
                    this.emit('logUpdate', this.eventLog);
                }
            }
        }

        // 内部状態フラグを更新
        this.#wasHardpointsDeployed = isHardpointsDeployed;
        this.#wasLandingGearDown = isLandingGearDown;
        this.#isInSupercruise = isInSupercruise;

        // 着陸シーケンスの状態を更新
        if (landingGearChanged) {
            if (shouldStartLandingSequence) {
                this.#isLandingSequence = true;
            } else if (shouldCancelLandingSequence) {
                this.#isLandingSequence = false;
            }
        }

        // 燃料状態の更新
        if (statusData.Fuel) {
            const { FuelMain, FuelReservoir } = statusData.Fuel;
            this.state.fuel.current = (FuelMain || 0) + (FuelReservoir || 0);
        }

        // カーゴ積載量の更新（Status.jsonに数値が含まれる場合）
        if (typeof statusData.Cargo === 'number' && !Number.isNaN(statusData.Cargo)) {
            if (this.state.ship.cargoCurrent !== statusData.Cargo) {
                this.state.ship.cargoCurrent = statusData.Cargo;
                this.#requestUpdate();
            }
        }

        // 外部リスナー（自動ポーズ制御など）へStatus.jsonのフラグ変化を通知
        if (typeof flags === 'number') {
            this.emit('statusUpdate', {
                flags,
                isMiningShip: this.state.ship.isMiningShip
            });
        }
    }

    /**
     * ジャーナル行をパースし、イベントハンドラマップを介して適切な処理メソッドに振り分ける
     * @param {string} line - ジャーナルファイルから読み込んだ単一の行
     */
    processJournalLine(line) {
        try {
            if (line.trim() === '') {
                return;
            }
            const entry = JSON.parse(line);

            if (entry.timestamp) {
                this.state.lastUpdateTimestamp = entry.timestamp;
            }

            // セッション開始とみなせるイベントが来たら、復元機能を無効化する
            // LoadGameやMusicなど、ゲームプレイ開始前のイベントは除外
            if (this.#isResumable && !['LoadGame', 'Music', 'Progress', 'Rank', 'Promotion'].includes(entry.event)) {
                this.#isResumable = false;
            }

            // イベントハンドラを呼び出す
            const handler = this.#eventHandlers[entry.event];
            if (handler) {
                handler.call(this, entry);
                // ハンドラが存在するイベントは状態を変更する可能性があるため、UI更新をリクエスト
                this.#requestUpdate();
            }
            if (['Bounty', 'FactionKillBond', 'PVPKill', 'Died'].includes(entry.event)) {
                if (this.#isInitialLoaded) {
                    this.emit('combatKillDeath', { event: entry.event, entry });
                }
            }
            this.#logEvent(entry);
        } catch (e) {
            console.error(e);
        }
    }

    /**
     * 録画中に特定のイベントが発生した場合、タイムスタンプ付きのログを生成する
     * @param {object} entry - ジャーナルエントリ
     * @param {boolean} [isMinorEvent=false] - 重要度が低いイベント（ログ上では `*` を付ける）か
     */
    #logEvent(entry, isMinorEvent = false) {
        if (!this.#isRecording) {
            return;
        }

        const elapsedTime = this.getRecordingElapsedTime(new Date());
        let logMessage = '';

        switch (entry.event) {
            case 'FactionKillBond':
                isMinorEvent = true;
                logMessage = `撃破(CZ): ${entry.VictimFaction || 'Enemy'}`;
                break;
            case 'PVPKill':
                logMessage = `撃破(PvP): ${entry.Victim || 'CMDR'}`;
                break;
            case 'Died': {
                const killer = entry.KillerName || (entry.Killers && entry.Killers[0]?.KillerName) || 'Unknown';
                logMessage = `被撃墜: by ${killer}`;
                break;
            }
            case 'Bounty':
                isMinorEvent = true;
                const enemyShip = entry.Target_Localised || entry.Target;
                logMessage = `撃破: ${enemyShip.charAt(0).toUpperCase() + enemyShip.slice(1)}`;
                break;
            case 'FSDJump':
                logMessage = `ジャンプ: ${entry.StarSystem} へ`;
                break;
            case 'SupercruiseEntry':
                logMessage = '-- スーパークルーズ開始 --';
                break;
            case 'SupercruiseExit': {
                let target = this.#lastDestinationDropName || '';
                if (!target && entry.Body && entry.BodyType !== 'Null') {
                    target = entry.Body;
                }
                logMessage = target ? `-- ドロップ: ${target} --` : '-- スーパークルーズ終了 --';
                this.#lastDestinationDropName = null;
                break;
            }
            case 'DockingGranted':
                logMessage = '-- 着陸開始 --';
                break;
            case 'DockingCancelled':
                logMessage = '-- 着陸キャンセル --';
                break;
            case 'Docked':
                logMessage = `着艦: ${entry.StationName}`;
                break;
            case 'Touchdown':
                logMessage = `着陸: ${entry.Body}`;
                break;
            case 'Undocked':
                logMessage = `離艦: ${entry.StationName}`;
                break;
            case 'Liftoff':
                logMessage = `離陸: ${entry.Body}`;
                break;
            case 'ShipyardSwap':
                const newShip = entry.ShipType_Localised || entry.ShipType || 'Unknown';
                logMessage = `乗り換え: ${newShip.charAt(0).toUpperCase() + newShip.slice(1)}`;
                break;
            case 'AsteroidCracked':
                logMessage = '深部コア破砕';
                break;
            case 'MiningRefined': {
                const mineral = entry.Type_Localised || entry.Type;
                if (!mineral) {
                    break;
                }

                const eventTime = entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now();
                if (!this.#miningRefinedHistory.has(mineral)) {
                    this.#miningRefinedHistory.set(mineral, []);
                }
                const history = this.#miningRefinedHistory.get(mineral);
                history.push(eventTime);

                const windowMs = this.#miningRushOptions.windowMs;
                while (history.length > 0 && eventTime - history[0] > windowMs) {
                    history.shift();
                }

                const lastTrigger = this.#miningRushLastTrigger.get(mineral) || 0;
                const cooldownMs = this.#miningRushOptions.cooldownMs;

                if (history.length >= this.#miningRushOptions.threshold && (eventTime - lastTrigger) >= cooldownMs) {
                    this.#miningRushLastTrigger.set(mineral, eventTime);
                    logMessage = `採掘ラッシュ: ${mineral}`;
                }
                break;
            }
        }

        if (logMessage) {
            if (this.#isRecordingPaused) {
                // 一時停止中のイベントは動画に含まれないためチャプター除外されるようマイナー扱いにする
                isMinorEvent = true;
            }
            const prefix = isMinorEvent ? '* ' : '';
            this.eventLog.push(`${prefix}[${elapsedTime}] ${logMessage}`);
            this.emit('logUpdate', this.eventLog);
        }
    }

    // --- イベント別ハンドラメソッド ---

    /**
     * LoadGameイベントを処理し、ゲーム開始時の状態（着艦中か否か）をセットする
     * @param {object} entry - LoadGameイベントのジャーナルエントリ
     */
    #handleLoadGame(entry) {
        const eventTime = new Date(entry.timestamp);
        if (this.#efficiencyStartTime === null || eventTime < this.#efficiencyStartTime) {
            this.#efficiencyStartTime = eventTime;
        }

        if (entry.Docked || entry.StartLanded) {
            this.#isInitialTakeoffComplete = false;
            this.#wasLandingGearDown = true;
        } else {
            this.#isInitialTakeoffComplete = true;
            this.#wasLandingGearDown = false;
        }
        this.#isLoading = true;
    }

    /** セッション終了時に呼び出され、監視を無効化する */
    #handleSessionEnd() {
        // 既に無効化されている場合は何もしない
        if (!this.#isInGame) {
            return;
        }

        console.log('セッションが終了しました。Status.jsonの監視を無効化します。');

        if (this.#sessionStartTimer) {
            clearTimeout(this.#sessionStartTimer);
            this.#sessionStartTimer = null;
        }

        this.#isInGame = false;
        this.#isLoading = false;

        this.emit('sessionEnd');
        this.#stopFuelHistoryTimer();
    }

    /** 燃料履歴の記録タイマーを停止する */
    #stopFuelHistoryTimer() {
        if (this.#fuelHistoryTimer) {
            clearInterval(this.#fuelHistoryTimer);
            this.#fuelHistoryTimer = null;
            console.log('燃料履歴の記録タイマーを停止しました。');
        }
    }

    /** 監視を停止し、リソースを解放する */
    stopMonitoring() {
        if (this.#watcher) {
            this.#watcher.close();
            this.#watcher = null;
            console.log('ジャーナルファイルの監視を停止しました。');
        }
        if (this.#statusWatcher) {
            this.#statusWatcher.close();
            this.#statusWatcher = null;
            console.log('Status.jsonの監視を停止しました。');
        }
        this.#stopFuelHistoryTimer();
        if (this.#sessionStartTimer) {
            clearTimeout(this.#sessionStartTimer);
            this.#sessionStartTimer = null;
        }
    }

    /** メインメニューに戻った際にセッションを終了とみなす */
    #handleMusic(entry) {
        if (entry.MusicTrack === 'MainMenu') {
            this.#handleSessionEnd(entry);
        }
    }

    /**
     * UndockedまたはLiftoffイベントを処理し、離陸/離艦状態を管理する
     * @param {object} _entry - Undocked/Liftoffイベントのジャーナルエントリ
     */
    #handleTakeoff(_entry) {
        if (!this.#isInitialTakeoffComplete) {
            this.#isInitialTakeoffComplete = true;
        }
        this.#isLandingSequence = false;
        this.#wasLandingGearDown = true;
        this.#isInSupercruise = false;
    }

    /**
     * SupercruiseEntryイベントを処理し、スーパークルーズ状態を開始する
     * @param {object} _entry - SupercruiseEntryイベントのジャーナルエントリ
     */
    #handleSupercruiseEntry(_entry) {
        this.#isInSupercruise = true;
        this.#lastDestinationDropName = null;
    }

    /**
     * SupercruiseExitイベントを処理し、スーパークルーズ状態を終了する
     * @param {object} _entry - SupercruiseExitイベントのジャーナルエントリ
     */
    #handleSupercruiseExit(_entry) {
        this.#isInSupercruise = false;
    }

    /**
     * SupercruiseDestinationDropイベントを処理し、ドロップ先名称を一時保持する
     * @param {object} entry - SupercruiseDestinationDropイベントのジャーナルエントリ
     */
    #handleSupercruiseDestinationDrop(entry) {
        // USSへのドロップは個別種別を問わず一律 'USS' とする
        if (entry.Type && entry.Type.includes('USS')) {
            this.#lastDestinationDropName = 'USS';
            return;
        }

        // ローカライズ名があればそれを優先、なければ生キーでない通常の名称を採用
        const name = entry.Type_Localised || entry.Type;
        if (name && !name.startsWith('$')) {
            this.#lastDestinationDropName = name;
        }
    }

    /**
     * USSDropイベントを処理し、ドロップ先を 'USS' として保持する
     * @param {object} _entry - USSDropイベントのジャーナルエントリ
     */
    #handleUSSDrop(_entry) {
        this.#lastDestinationDropName = 'USS';
    }

    /**
     * FSDJumpまたはLocationイベントを処理し、星系の派閥情報を更新する
     * @param {object} entry - FSDJump/Locationイベントのジャーナルエントリ
     */
    #handleLocationChange(entry) {
        this.#factionAllegianceMap = {};
        this.#scannedBodiesInSystem.clear();

        if (entry.Factions && Array.isArray(entry.Factions)) {
            entry.Factions.forEach(faction => {
                if (faction.Name && faction.Allegiance) {
                    this.#factionAllegianceMap[faction.Name] = faction.Allegiance;
                }
            });
        }

        // ロード後の最初のLocationイベントを検知
        if (this.#isLoading) {
            this.#isLoading = false; // ロード完了
            // 既にタイマーがセットされていたら何もしない
            if (!this.#sessionStartTimer) {
                // 短い遅延を設けて、ゲームの状態が完全に安定するのを待つ
                this.#sessionStartTimer = setTimeout(() => {
                    console.log('Status.jsonの監視を有効化します。');
                    this.#isInGame = true;
                    this.#startFuelHistoryTimer();
                    this.#sessionStartTimer = null; // タイマーIDをクリア
                }, 1500);
            }
        }

        // FSDJumpの統計処理
        if (entry.JumpDist) {
            this.state.exploration.jumpCount++;
            this.state.exploration.jumpDistance += entry.JumpDist;
        }

        // FSDジャンプ時にインジケータをリセットし、スーパークルーズ状態を開始
        if (entry.event === 'FSDJump') {
            this.#isInSupercruise = true;
            this.#lastDestinationDropName = null;
            this.state.exploration.valuableBodyFound = {
                elw: false,
                ww: false,
                aw: false,
                terraformable: false
            };
        } else if (entry.event === 'Location') {
            if (entry.Docked) {
                this.#isInSupercruise = false;
            }
        }

    }

    /**
     * DockingGrantedイベントを処理し、着陸シーケンスの開始を記録する
     * @param {object} _entry - DockingGrantedイベントのジャーナルエントリ
     */
    #handleDockingGranted(_entry) {
        if (!this.#isLandingSequence) {
            this.#isLandingSequence = true;
        }
    }

    /**
     * DockingCancelledイベントを処理し、着陸シーケンスの中断を記録する
     * @param {object} _entry - DockingCancelledイベントのジャーナルエントリ
     */
    #handleDockingCancelled(_entry) {
        if (this.#isLandingSequence) {
            this.#isLandingSequence = false;
        }
    }

    /**
     * DockedまたはTouchdownイベントを処理し、着陸/着艦の完了を記録する
     * @param {object} _entry - Docked/Touchdownイベントのジャーナルエントリ
     */
    #handleDockingComplete(_entry) {
        if (this.#isLandingSequence) {
            this.#isLandingSequence = false;
        }
        this.#isInSupercruise = false;
        this.#lastDestinationDropName = null;
    }

    /**
     * ShipTargetedイベントを処理し、ターゲットのパイロットランクを一時的に保持する
     * @param {object} entry - ShipTargetedイベントのジャーナルエントリ
     */
    #handleShipTargeted(entry) {
        if (entry.TargetLocked === true) {
            const pilotName = entry.PilotName_Localised || entry.PilotName;
            if (pilotName && typeof entry.PilotRank !== 'undefined') {
                this.#pilotRanks[pilotName] = entry.PilotRank;
            }
        }
    }

    /**
     * Bountyイベントを処理し、賞金首の撃破情報を集計する
     * @param {object} entry - Bountyイベントのジャーナルエントリ
     */
    #handleBounty(entry) {
        this.state.bounty.count++;
        let reward = 0;
        if (entry.Rewards && Array.isArray(entry.Rewards)) {
            entry.Rewards.forEach(r => { reward += r.Reward; });
            this.state.bounty.totalRewards += reward;
            // スパークライン用の履歴を更新
            this.state.bounty.bountyHistory.push(reward);
            if (this.state.bounty.bountyHistory.length > 10) {
                this.state.bounty.bountyHistory.shift(); // 古いものから削除
            }
        }
        const targetName = entry.Target_Localised || (entry.Target.charAt(0).toUpperCase() + entry.Target.slice(1));
        this.state.bounty.targets[targetName] = (this.state.bounty.targets[targetName] || 0) + 1;

        const pilotName = entry.PilotName_Localised || entry.PilotName;
        let rankName = 'Unknown';
        if (pilotName && typeof this.#pilotRanks[pilotName] !== 'undefined') {
            const rank = this.#pilotRanks[pilotName];
            rankName = (typeof rank === 'number') ? COMBAT_RANKS[rank] || 'Unknown' : rank;
        }
        this.state.bounty.ranks[rankName] = (this.state.bounty.ranks[rankName] || 0) + 1;
    }

    /**
     * MaterialCollectedイベントを処理し、収集したマテリアル情報を集計する
     * @param {object} entry - MaterialCollectedイベントのジャーナルエントリ
     */
    #handleMaterialCollected(entry) {
        const { Category: category, Name_Localised, Name: name, Count: count } = entry;
        if (!category || !name) {
            return;
        }
        this.state.materials.total += count;
        this.state.materials.categories[category] = (this.state.materials.categories[category] || 0) + count;
        if (!this.state.materials.details[category]) {
            this.state.materials.details[category] = {};
        }
        this.state.materials.details[category][Name_Localised || name] = (this.state.materials.details[category][Name_Localised || name] || 0) + count;
    }

    /**
     * PVPKillイベントを処理する
     * @param {object} entry
     */
    #handlePVPKill(entry) {
        this.state.bounty.count++;
        const victim = entry.Victim || 'CMDR';
        this.state.bounty.targets[victim] = (this.state.bounty.targets[victim] || 0) + 1;
        let rankName = 'Unknown';
        if (typeof entry.CombatRank === 'number') {
            rankName = COMBAT_RANKS[entry.CombatRank] || 'Unknown';
        }
        this.state.bounty.ranks[rankName] = (this.state.bounty.ranks[rankName] || 0) + 1;
    }

    /**
     * Diedイベントを処理する
     * @param {object} _entry
     */
    #handleDied(_entry) {
        // 被撃墜イベントハンドラ
    }

    /**
     * FactionKillBondイベントを処理し、CZでの撃破報酬を集計する
     * @param {object} entry - FactionKillBondイベントのジャーナルエントリ
     */
    #handleFactionKillBond(entry) {
        this.state.bounty.count++;
        this.state.bounty.totalRewards += entry.Reward;
        // スパークライン用の履歴を更新
        this.state.bounty.bountyHistory.push(entry.Reward);
        if (this.state.bounty.bountyHistory.length > 10) {
            this.state.bounty.bountyHistory.shift(); // 古いものから削除
        }
    }

    /**
     * MissionAcceptedイベントを処理し、連邦/帝国ミッションを追跡対象に追加する
     * @param {object} entry - MissionAcceptedイベントのジャーナルエントリ
     */
    #handleMissionAccepted(entry) {
        const allegiance = this.#factionAllegianceMap[entry.Faction];
        if (entry.MissionID && allegiance) {
            if (allegiance === 'Federation' || allegiance === 'Empire') {
                this.#activeMissions[entry.MissionID] = allegiance;
            }
        }

        const name = entry.Name || '';
        const isPassenger = name.toLowerCase().includes('passenger') || name.toLowerCase().includes('rescue');
        const isRescue = name.toLowerCase().includes('rescue');

        if (entry.MissionID && isPassenger) {
            const passengerCount = entry.PassengerCount || entry.Count || 0;
            this.#activePassengerMissions.set(entry.MissionID, {
                passengerCount,
                isRescue
            });
            this.state.missions.passengersOnBoard += passengerCount;
            this.#updateRescueMissionActiveFlag();
        }
    }

    /**
     * MissionCompletedイベントを処理し、ミッション完了数を集計する
     * @param {object} entry - MissionCompletedイベントのジャーナルエントリ
     */
    #handleMissionCompleted(entry) {
        const { MissionID } = entry;
        const allegiance = this.#activeMissions[MissionID];
        this.state.missions.completed++;
        if (allegiance === 'Federation') {
            this.state.missions.federation++;
        } else if (allegiance === 'Empire') {
            this.state.missions.empire++;
        } else {
            this.state.missions.independent++;
        }
        if (allegiance) {
            delete this.#activeMissions[MissionID];
        }

        if (this.#activePassengerMissions.has(MissionID)) {
            const mission = this.#activePassengerMissions.get(MissionID);
            this.state.missions.passengersOnBoard = Math.max(0, this.state.missions.passengersOnBoard - mission.passengerCount);
            this.state.missions.passengersTransported += mission.passengerCount;
            this.#activePassengerMissions.delete(MissionID);
            this.#updateRescueMissionActiveFlag();
        }
    }

    /**
     * MissionAbandoned/MissionFailedイベントを処理し、追跡対象からミッションを削除する
     * @param {object} entry - MissionAbandoned/MissionFailedイベントのジャーナルエントリ
     */
    #handleMissionAbandonedOrFailed(entry) {
        if (this.#activeMissions[entry.MissionID]) {
            delete this.#activeMissions[entry.MissionID];
        }

        const { MissionID } = entry;
        if (this.#activePassengerMissions.has(MissionID)) {
            const mission = this.#activePassengerMissions.get(MissionID);
            this.state.missions.passengersOnBoard = Math.max(0, this.state.missions.passengersOnBoard - mission.passengerCount);
            this.#activePassengerMissions.delete(MissionID);
            this.#updateRescueMissionActiveFlag();
        }
    }

    /**
     * MarketBuyイベントを処理し、購入総額を記録する
     * @param {object} entry - MarketBuyイベントのジャーナルエントリ
     */
    #handleMarketBuy(entry) {
        this.state.trading.totalBuy += entry.Count * entry.BuyPrice;
        this.state.trading.profit = this.state.trading.totalSell - this.state.trading.totalBuy;
    }

    /**
     * MarketSellイベントを処理し、売却情報を集計する
     * @param {object} entry - MarketSellイベントのジャーナルエントリ
     */
    #handleMarketSell(entry) {
        this.state.trading.totalSell += entry.TotalSale;
        this.state.trading.sellCount++;
        this.state.trading.unitsSold += entry.Count;
        this.state.trading.profit = this.state.trading.totalSell - this.state.trading.totalBuy;

        // スパークライン用の履歴を更新
        this.state.trading.tradingProfitHistory.push(this.state.trading.profit);
        if (this.state.trading.tradingProfitHistory.length > 10) {
            this.state.trading.tradingProfitHistory.shift();
        }
    }


    /**
     * Scanイベントを処理し、探査情報を集計する
     * @param {object} entry - Scanイベントのジャーナルエントリ
     */
    #handleScan(entry) {
        // スキャン種別と重複チェック
        if (entry.ScanType !== 'Detailed' || this.#scannedBodiesInSystem.has(entry.BodyName)) {
            return;
        }

        // スキャン済みの天体名をセットに追加
        this.#scannedBodiesInSystem.add(entry.BodyName);

        // スキャン総数を更新
        this.state.exploration.totalScans++;

        // 初発見数を更新
        const isFirstDiscovery = !entry.WasDiscovered && !entry.WasMapped;
        this.state.exploration.firstToDiscover += isFirstDiscovery ? 1 : 0;

        if (isFirstDiscovery && this.#recordingStartTime) {
            // 初発見のイベントログを出力
            const elapsedTime = formatElapsedTime(new Date() - this.#recordingStartTime);
            this.eventLog.push(`[${elapsedTime}] 初発見: ${entry.BodyName}`);
            this.emit('logUpdate', this.eventLog);
        }

        // テラフォーム可能かどうかをチェック
        const isTerraformable = entry.TerraformState === 'Terraformable';

        if (isTerraformable) {
            this.state.exploration.valuableBodyFound.terraformable = true;
        }

        // スキャンの価値算出
        if (entry.PlanetClass) {
            switch (entry.PlanetClass) {
                case 'Earthlike body':
                    this.state.exploration.valuableBodyFound.elw = true;
                    break;
                case 'Water world':
                    this.state.exploration.valuableBodyFound.ww = true;
                    break;
                case 'Ammonia world':
                    this.state.exploration.valuableBodyFound.aw = true;
                    break;
            }

            const planetClass = entry.PlanetClass + (isTerraformable ? '(Terraformable)' : '');
            const value = SCAN_VALUES[planetClass] || 0;
            this.state.exploration.estimatedValue += value;

            // 高価値スキャンのカウント
            if (value > 0) {
                this.state.exploration.highValueScans++;
            }
        }
    }

    /**
     * Progressイベントを処理し、各ランクの進行度(%)を更新する
     * @param {object} entry - Progressイベントのジャーナルエントリ
     */
    #handleProgress(entry) {
        Object.keys(ALL_RANKS).forEach(rankType => {
            if (this.state.progress[rankType] && typeof entry[rankType] !== 'undefined') {
                this.state.progress[rankType].progress = entry[rankType];
            }
        });
    }

    /**
     * Rank/Promotionイベントを処理し、各ランクの階級情報を更新する
     * @param {object} entry - Rank/Promotionイベントのジャーナルエントリ
     */
    #handleRank(entry) {
        Object.keys(ALL_RANKS).forEach(rankType => {
            if (this.state.progress[rankType] && typeof entry[rankType] !== 'undefined') {
                const rankValue = entry[rankType];
                const rankList = ALL_RANKS[rankType];
                const progressState = this.state.progress[rankType];

                progressState.rank = rankValue;
                progressState.name = rankList[rankValue] || 'Unknown';
                progressState.nextName = rankList[rankValue + 1] || '';

                if (entry.event === 'Promotion') {
                    progressState.progress = 0;
                }
            }
        });
    }

    /**
     * Loadoutイベントを処理し、船の装備情報（燃料タンク容量、カーゴ容量、採掘船判定など）を更新する
     * @param {object} entry - Loadoutイベントのジャーナルエントリ
     */
    #handleLoadout(entry) {
        if (entry.FuelCapacity && entry.FuelCapacity.Main) {
            this.state.fuel.max = entry.FuelCapacity.Main;
        }

        const modules = Array.isArray(entry.Modules) ? entry.Modules : [];
        const isMiningShip = modules.some(
            (mod) => typeof mod?.Item === 'string' && mod.Item.toLowerCase().includes('int_refinery')
        );

        this.state.ship = {
            ...this.state.ship,
            cargoCapacity: typeof entry.CargoCapacity === 'number' ? entry.CargoCapacity : 0,
            isMiningShip,
            role: isMiningShip ? 'MINING' : 'STANDARD'
        };

        this.emit('loadoutUpdated', { ...this.state.ship });
    }

    /**
     * Cargoイベントを処理し、現在のカーゴ積載量を更新する
     * @param {object} entry - Cargoイベントのジャーナルエントリ
     */
    #handleCargo(entry) {
        if (entry.Vessel && entry.Vessel !== 'Ship') {
            return;
        }
        if (typeof entry.Count === 'number' && !Number.isNaN(entry.Count)) {
            this.state.ship.cargoCurrent = entry.Count;
        }
    }

    #updateRescueMissionActiveFlag() {
        let hasActiveRescue = false;
        for (const mission of this.#activePassengerMissions.values()) {
            if (mission.isRescue) {
                hasActiveRescue = true;
                break;
            }
        }
        this.state.missions.isRescueMissionActive = hasActiveRescue;
    }
}

export default JournalProcessor;
