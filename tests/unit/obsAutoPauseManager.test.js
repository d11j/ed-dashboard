import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATUS_FLAGS } from '../../src/constants.js';
import { evaluateShouldAutoPause, ObsAutoPauseManager } from '../../src/obsAutoPauseManager.js';

describe('evaluateShouldAutoPause', () => {
    it('should return true when only CargoScoopDeployed is ON and not a mining ship', () => {
        expect(evaluateShouldAutoPause(STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, false)).toBe(true);
    });

    it('should return false when CargoScoopDeployed is OFF', () => {
        expect(evaluateShouldAutoPause(0, false)).toBe(false);
    });

    it('should return false when ship is a mining ship', () => {
        expect(evaluateShouldAutoPause(STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, true)).toBe(false);
    });

    it('should return false when HudInAnalysisMode is ON', () => {
        const flags = STATUS_FLAGS.CARGO_SCOOP_DEPLOYED | STATUS_FLAGS.HUD_IN_ANALYSIS_MODE;
        expect(evaluateShouldAutoPause(flags, false)).toBe(false);
    });

    it('should return false when IsInDanger is ON', () => {
        const flags = STATUS_FLAGS.CARGO_SCOOP_DEPLOYED | STATUS_FLAGS.IS_IN_DANGER;
        expect(evaluateShouldAutoPause(flags, false)).toBe(false);
    });

    it('should return false when InSRV is ON', () => {
        const flags = STATUS_FLAGS.CARGO_SCOOP_DEPLOYED | STATUS_FLAGS.IN_SRV;
        expect(evaluateShouldAutoPause(flags, false)).toBe(false);
    });

    it('should return false when Docked is ON', () => {
        const flags = STATUS_FLAGS.CARGO_SCOOP_DEPLOYED | STATUS_FLAGS.DOCKED;
        expect(evaluateShouldAutoPause(flags, false)).toBe(false);
    });

    it('should return false when Landed is ON', () => {
        const flags = STATUS_FLAGS.CARGO_SCOOP_DEPLOYED | STATUS_FLAGS.LANDED;
        expect(evaluateShouldAutoPause(flags, false)).toBe(false);
    });

    it('should return true even when unrelated flags (e.g. HardpointsDeployed) are ON', () => {
        const flags = STATUS_FLAGS.CARGO_SCOOP_DEPLOYED | STATUS_FLAGS.HARDPOINTS_DEPLOYED;
        expect(evaluateShouldAutoPause(flags, false)).toBe(true);
    });

    it('should return false for non-number flags', () => {
        expect(evaluateShouldAutoPause(undefined, false)).toBe(false);
        expect(evaluateShouldAutoPause(null, false)).toBe(false);
    });
});

describe('ObsAutoPauseManager', () => {
    let manager;
    let mockObs;

    beforeEach(() => {
        vi.useFakeTimers();
        mockObs = {
            identified: true,
            call: vi.fn().mockResolvedValue({})
        };
        manager = new ObsAutoPauseManager({
            enabled: true,
            delaySeconds: 5
        });
        manager.setObs(mockObs);
        manager.onRecordingStateChanged({ isRecording: true, isPaused: false });
    });

    afterEach(() => {
        manager.destroy();
        vi.useRealTimers();
    });

    it('should debounce pause by 5000ms and call PauseRecord', async () => {
        manager.onStatusUpdate({ flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, isMiningShip: false });
        expect(manager.getState().isPendingPause).toBe(true);
        expect(mockObs.call).not.toHaveBeenCalled();

        // 4.9秒時点ではまだ呼ばれない
        vi.advanceTimersByTime(4900);
        expect(mockObs.call).not.toHaveBeenCalled();

        // 5秒経過でPauseRecordが呼ばれる
        await vi.advanceTimersByTimeAsync(100);
        expect(mockObs.call).toHaveBeenCalledTimes(1);
        expect(mockObs.call).toHaveBeenCalledWith('PauseRecord');

        // OBSからPAUSED確定イベントを受け取ると pauseReason が 'auto' になる
        manager.onRecordingStateChanged({ isRecording: true, isPaused: true });
        expect(manager.getPauseReason()).toBe('auto');
        expect(manager.getState().isPendingPause).toBe(false);
    });

    it('should cancel pending pause if scoop is closed before delay expires', async () => {
        manager.onStatusUpdate({ flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, isMiningShip: false });
        vi.advanceTimersByTime(3000);

        // スクープ格納
        manager.onStatusUpdate({ flags: 0, isMiningShip: false });
        expect(manager.getState().isPendingPause).toBe(false);

        await vi.advanceTimersByTimeAsync(5000);
        expect(mockObs.call).not.toHaveBeenCalled();
    });

    it('should immediately resume with 0ms delay when condition becomes false (e.g. IsInDanger ON)', async () => {
        // 自動ポーズ状態へ遷移
        manager.onStatusUpdate({ flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, isMiningShip: false });
        await vi.advanceTimersByTimeAsync(5000);
        manager.onRecordingStateChanged({ isRecording: true, isPaused: true });
        expect(manager.getPauseReason()).toBe('auto');

        mockObs.call.mockClear();

        // 危険状態 (IsInDanger) が ON になった瞬間にディレイなしで ResumeRecord を送信
        manager.onStatusUpdate({
            flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED | STATUS_FLAGS.IS_IN_DANGER,
            isMiningShip: false
        });

        expect(mockObs.call).toHaveBeenCalledTimes(1);
        expect(mockObs.call).toHaveBeenCalledWith('ResumeRecord');

        manager.onRecordingStateChanged({ isRecording: true, isPaused: false });
        expect(manager.getPauseReason()).toBeNull();
    });

    it('should NOT auto-resume if recording was manually paused', async () => {
        // 手動ポーズ
        manager.onManualPauseRequested();
        manager.onRecordingStateChanged({ isRecording: true, isPaused: true });
        expect(manager.getPauseReason()).toBe('manual');

        mockObs.call.mockClear();

        // スクープを開いて閉じても自動再開しない
        manager.onStatusUpdate({ flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, isMiningShip: false });
        manager.onStatusUpdate({ flags: 0, isMiningShip: false });

        expect(mockObs.call).not.toHaveBeenCalled();
        expect(manager.getPauseReason()).toBe('manual');
    });

    it('should suppress re-pausing during current scoop session after manual resume from auto-pause', async () => {
        // 自動ポーズ状態へ遷移
        manager.onStatusUpdate({ flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, isMiningShip: false });
        await vi.advanceTimersByTimeAsync(5000);
        manager.onRecordingStateChanged({ isRecording: true, isPaused: true });
        expect(manager.getPauseReason()).toBe('auto');

        mockObs.call.mockClear();

        // ユーザーがUIから手動再開
        manager.onManualResumeRequested();
        manager.onRecordingStateChanged({ isRecording: true, isPaused: false });
        expect(manager.getPauseReason()).toBeNull();

        // スクープ展開状態が続いていても再ポーズしない
        manager.onStatusUpdate({ flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, isMiningShip: false });
        await vi.advanceTimersByTimeAsync(10000);
        expect(mockObs.call).not.toHaveBeenCalled();

        // 一度スクープを閉じて再度展開すれば、また自動ポーズ対象になる
        manager.onStatusUpdate({ flags: 0, isMiningShip: false });
        manager.onStatusUpdate({ flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, isMiningShip: false });
        await vi.advanceTimersByTimeAsync(5000);
        expect(mockObs.call).toHaveBeenCalledTimes(1);
        expect(mockObs.call).toHaveBeenCalledWith('PauseRecord');
    });

    it('should not auto-pause when disabled in config, and resume if disabled while auto-paused', async () => {
        manager.updateConfig({ enabled: false });
        manager.onStatusUpdate({ flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, isMiningShip: false });
        await vi.advanceTimersByTimeAsync(10000);
        expect(mockObs.call).not.toHaveBeenCalled();

        // 有効化すると自動ポーズが機能する
        manager.updateConfig({ enabled: true });
        await vi.advanceTimersByTimeAsync(5000);
        expect(mockObs.call).toHaveBeenCalledWith('PauseRecord');
        manager.onRecordingStateChanged({ isRecording: true, isPaused: true });

        mockObs.call.mockClear();

        // 自動ポーズ中に無効化すると即時再開する
        manager.updateConfig({ enabled: false });
        expect(mockObs.call).toHaveBeenCalledWith('ResumeRecord');
    });

    it('should not auto-pause when not recording', async () => {
        manager.onRecordingStateChanged({ isRecording: false, isPaused: false });
        manager.onStatusUpdate({ flags: STATUS_FLAGS.CARGO_SCOOP_DEPLOYED, isMiningShip: false });
        await vi.advanceTimersByTimeAsync(10000);
        expect(mockObs.call).not.toHaveBeenCalled();
    });
});
