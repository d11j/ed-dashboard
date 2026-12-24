import { EventEmitter } from 'events';
import { AUTO_PAUSE_DELAY_SECONDS, STATUS_FLAGS } from './constants.js';

/**
 * Status.jsonのFlagsと採掘船判定から、自動ポーズすべき状態かどうかを評価する純粋関数
 * @param {number} flags - Status.json の Flags ビットフィールド
 * @param {boolean} isMiningShip - Loadout から判定した採掘船フラグ
 * @returns {boolean}
 */
export function evaluateShouldAutoPause(flags, isMiningShip) {
    if (typeof flags !== 'number') {
        return false;
    }

    const cargoScoopDeployed = (flags & STATUS_FLAGS.CARGO_SCOOP_DEPLOYED) !== 0;
    const isInAnalysisMode = (flags & STATUS_FLAGS.HUD_IN_ANALYSIS_MODE) !== 0;
    const isInDanger = (flags & STATUS_FLAGS.IS_IN_DANGER) !== 0;
    const isInSrv = (flags & STATUS_FLAGS.IN_SRV) !== 0;
    const isDocked = (flags & STATUS_FLAGS.DOCKED) !== 0;
    const isLanded = (flags & STATUS_FLAGS.LANDED) !== 0;

    return cargoScoopDeployed
        && !isMiningShip
        && !isInAnalysisMode
        && !isInDanger
        && !isInSrv
        && !isDocked
        && !isLanded;
}

/**
 * カーゴ回収中のOBS自動録画ポーズ・再開を管理するクラス
 */
export class ObsAutoPauseManager extends EventEmitter {
    #obs = null;
    #config = {
        enabled: true,
        delaySeconds: AUTO_PAUSE_DELAY_SECONDS
    };
    #isRecording = false;
    #isPaused = false;
    #pauseReason = null; // 'manual' | 'auto' | null
    #pendingAutoAction = null; // 'pause' | 'resume' | null
    #pauseTimer = null;
    #suppressUntilScoopClosed = false;
    #lastFlags = 0;
    #isMiningShip = false;

    /**
     * @param {object} [initialConfig={}] - 初期設定
     */
    constructor(initialConfig = {}) {
        super();
        this.updateConfig(initialConfig, false);
    }

    /**
     * OBS WebSocketインスタンスを設定する
     * @param {object} obs - obs-websocket-js インスタンス
     */
    setObs(obs) {
        this.#obs = obs;
    }

    /**
     * 設定を更新する
     * @param {object} newConfig - 新しい設定値
     * @param {boolean} [emit=true] - 状態更新イベントを発行するか
     */
    updateConfig(newConfig, emit = true) {
        if (!newConfig || typeof newConfig !== 'object') {
            return;
        }
        if (typeof newConfig.enabled === 'boolean') {
            this.#config.enabled = newConfig.enabled;
        }
        if (typeof newConfig.delaySeconds === 'number' && !Number.isNaN(newConfig.delaySeconds) && newConfig.delaySeconds >= 0) {
            this.#config.delaySeconds = Math.round(newConfig.delaySeconds);
        } else if (typeof newConfig.delayMs === 'number' && !Number.isNaN(newConfig.delayMs) && newConfig.delayMs >= 0) {
            this.#config.delaySeconds = Math.round(newConfig.delayMs / 1000);
        }

        if (!this.#config.enabled) {
            this.#clearTimer();
            if (this.#isRecording && this.#isPaused && this.#pauseReason === 'auto' && this.#pendingAutoAction !== 'resume') {
                this.#executeAutoResume();
            }
        } else if (this.#isRecording) {
            this.#evaluateAndAct();
        }

        if (emit) {
            this.#emitState();
        }
    }

    /**
     * 現在の自動ポーズ設定と状態を返す
     * @returns {{ config: { enabled: boolean, delaySeconds: number }, pauseReason: ('manual'|'auto'|null), isPendingPause: boolean }}
     */
    getState() {
        return {
            config: { ...this.#config },
            pauseReason: this.#pauseReason,
            isPendingPause: this.#pauseTimer !== null
        };
    }

    /**
     * 現在のポーズ理由を返す
     * @returns {'manual'|'auto'|null}
     */
    getPauseReason() {
        return this.#pauseReason;
    }

    /**
     * UIからの手動ポーズ要求時に呼び出す
     */
    onManualPauseRequested() {
        this.#clearTimer();
        this.#pendingAutoAction = null;
    }

    /**
     * UIからの手動再開要求時に呼び出す
     */
    onManualResumeRequested() {
        this.#clearTimer();
        if (this.#pauseReason === 'auto' && (this.#lastFlags & STATUS_FLAGS.CARGO_SCOOP_DEPLOYED) !== 0) {
            this.#suppressUntilScoopClosed = true;
        }
        this.#pendingAutoAction = null;
    }

    /**
     * OBS側の録画状態変化を反映する
     * @param {{ isRecording: boolean, isPaused: boolean }} state
     */
    onRecordingStateChanged({ isRecording, isPaused }) {
        if (!isRecording) {
            this.#isRecording = false;
            this.#isPaused = false;
            this.#pauseReason = null;
            this.#pendingAutoAction = null;
            this.#suppressUntilScoopClosed = false;
            this.#clearTimer();
            this.#emitState();
            return;
        }

        if (isPaused) {
            this.#isRecording = true;
            this.#isPaused = true;
            if (this.#pendingAutoAction === 'pause') {
                this.#pauseReason = 'auto';
            } else {
                this.#pauseReason = 'manual';
                this.#clearTimer();
            }
            this.#pendingAutoAction = null;
        } else {
            // 自動ポーズ中に自動再開以外（OBS直接操作やUI手動操作）で再開された場合、スクープを閉じるまで再ポーズを抑止
            if (this.#isPaused && this.#pauseReason === 'auto' && this.#pendingAutoAction !== 'resume') {
                if ((this.#lastFlags & STATUS_FLAGS.CARGO_SCOOP_DEPLOYED) !== 0) {
                    this.#suppressUntilScoopClosed = true;
                }
            }
            this.#isRecording = true;
            this.#isPaused = false;
            this.#pauseReason = null;
            this.#pendingAutoAction = null;
        }

        this.#emitState();
    }

    /**
     * Status.json 更新時に呼び出す
     * @param {{ flags: number, isMiningShip?: boolean }} status
     */
    onStatusUpdate({ flags, isMiningShip }) {
        if (typeof flags !== 'number') {
            return;
        }
        this.#lastFlags = flags;
        if (typeof isMiningShip === 'boolean') {
            this.#isMiningShip = isMiningShip;
        }

        // カーゴスクープが格納されたら手動再開による抑止フラグを解除
        if ((flags & STATUS_FLAGS.CARGO_SCOOP_DEPLOYED) === 0) {
            this.#suppressUntilScoopClosed = false;
        }

        this.#evaluateAndAct();
    }

    /**
     * Loadout 更新時に呼び出す
     * @param {{ isMiningShip: boolean }} shipState
     */
    onLoadoutUpdate({ isMiningShip }) {
        this.#isMiningShip = !!isMiningShip;
        this.#evaluateAndAct();
    }

    /**
     * 現在の条件を評価してデバウンスタイマーや即時再開を制御する
     */
    #evaluateAndAct() {
        if (!this.#config.enabled || !this.#isRecording) {
            const hadTimer = this.#clearTimer();
            if (hadTimer) {
                this.#emitState();
            }
            return;
        }

        const shouldPause = evaluateShouldAutoPause(this.#lastFlags, this.#isMiningShip);

        if (shouldPause) {
            if (this.#isPaused || this.#suppressUntilScoopClosed || this.#pauseTimer !== null || this.#pendingAutoAction === 'pause') {
                return;
            }

            if (this.#config.delaySeconds <= 0) {
                this.#executeAutoPause();
                return;
            }

            this.#pauseTimer = setTimeout(() => {
                this.#pauseTimer = null;
                this.#executeAutoPause();
            }, this.#config.delaySeconds * 1000);
            this.#emitState();
        } else {
            const hadTimer = this.#clearTimer();

            if (this.#isPaused && this.#pauseReason === 'auto' && this.#pendingAutoAction !== 'resume') {
                this.#executeAutoResume();
            } else if (hadTimer) {
                this.#emitState();
            }
        }
    }

    /**
     * OBSへ自動録画ポーズ要求を送信する
     */
    async #executeAutoPause() {
        if (
            !this.#config.enabled
            || !this.#isRecording
            || this.#isPaused
            || this.#suppressUntilScoopClosed
            || !evaluateShouldAutoPause(this.#lastFlags, this.#isMiningShip)
        ) {
            this.#emitState();
            return;
        }
        if (!this.#obs?.identified) {
            console.warn('[OBS AutoPause] OBSが未接続のため、自動ポーズをスキップしました。');
            this.#emitState();
            return;
        }

        this.#pendingAutoAction = 'pause';
        try {
            console.log('[OBS AutoPause] カーゴ回収を検知したため、録画を自動ポーズします。');
            await this.#obs.call('PauseRecord');
        } catch (error) {
            console.error('[OBS AutoPause] PauseRecord の呼び出しでエラー:', error);
            this.#pendingAutoAction = null;
        } finally {
            this.#emitState();
        }
    }

    /**
     * OBSへ自動録画再開要求を送信する（ディレイなし即時）
     */
    async #executeAutoResume() {
        if (!this.#obs?.identified) {
            console.warn('[OBS AutoPause] OBSが未接続のため、自動再開をスキップしました。');
            return;
        }

        this.#pendingAutoAction = 'resume';
        try {
            console.log('[OBS AutoPause] 自動ポーズ条件が解除されたため、録画を即時再開します。');
            await this.#obs.call('ResumeRecord');
        } catch (error) {
            console.error('[OBS AutoPause] ResumeRecord の呼び出しでエラー:', error);
            this.#pendingAutoAction = null;
        } finally {
            this.#emitState();
        }
    }

    /**
     * 実行中のポーズ待機タイマーをクリアする
     * @returns {boolean} タイマーをクリアした場合 true
     */
    #clearTimer() {
        if (this.#pauseTimer !== null) {
            clearTimeout(this.#pauseTimer);
            this.#pauseTimer = null;
            return true;
        }
        return false;
    }

    /**
     * 状態変化イベントを発行する
     */
    #emitState() {
        this.emit('stateChange', this.getState());
    }

    /**
     * 終了時のクリーンアップ
     */
    destroy() {
        this.#clearTimer();
        this.removeAllListeners();
    }
}
