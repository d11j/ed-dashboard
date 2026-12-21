/**
 * @file journalProcessor.test.js
 * @description src/journalProcessor.js (ジャーナルログファイル監視・解析クラス) に対するユニットテスト。
 *
 * -------------------------------------------------------------
 * 【新規イベント解析テストの追加ガイド】
 * 新しいゲームログイベント（例: 新しいミッション完了や交易等）を追加し、その解析結果を検証したい場合は、
 * 以下の AAA（Arrange-Act-Assert）パターンに倣ってイベント追記と検証を行ってください。
 *
 * 1. Arrange: テスト対象イベントオブジェクトを定義する
 *    const myNewEvent = {
 *        timestamp: new Date().toISOString(),
 *        event: 'MyNewEventName',
 *        MyDataField: 'MyValue',
 *        ...
 *    };
 *
 * 2. Act: テスト用一時ログファイルにイベントを書き込み、状態更新 (update イベント) を待つ
 *    fs.appendFileSync(logFilePath, JSON.stringify(myNewEvent) + '\n', 'utf-8');
 *    state = await nextUpdate(); // Chokidarの検知と解析完了を待機
 *
 * 3. Assert: state オブジェクトが期待通りに更新されているかを検証する
 *    expect(state.myTargetCategory.myField).toBe(expectedValue);
 * -------------------------------------------------------------
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getInitialState } from '../../src/utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// テスト用の一時ディレクトリを設定
const tempDir = path.join(os.tmpdir(), 'ed-dashboard-test-journals');

// constants.js の JOURNAL_DIR を一時ディレクトリにモック
vi.mock('../../src/constants.js', async () => {
    const actual = await vi.importActual('../../src/constants.js');
    // ホイスト対策として内部でモジュールパスを動的に解決
    const os = await import('os');
    const path = await import('path');
    return {
        ...actual,
        JOURNAL_DIR: path.join(os.tmpdir(), 'ed-dashboard-test-journals'),
        UI_DEBOUNCE: 10 // テスト実行を高速化するためUIデバウンスを10msに短縮
    };
});

// モックの後にモジュールをインポート
import { JournalProcessor } from '../../src/journalProcessor.js';

describe('JournalProcessor', () => {
    let processor;
    let logFilePath;

    beforeEach(() => {
        // --- 1. Arrange: テスト実行用の一時ディレクトリと空のログファイルを作成 ---
        if (!fs.existsSync(tempDir)) {
            fs.mkdirSync(tempDir, { recursive: true });
        }

        // 接頭辞 Journal.YYYY-MM-DD に適合する一時ログファイル名を作成
        const today = new Date();
        const year = today.getFullYear();
        const month = (today.getMonth() + 1).toString().padStart(2, '0');
        const day = today.getDate().toString().padStart(2, '0');
        const logFilename = `Journal.${year}-${month}-${day}.01.log`;
        logFilePath = path.join(tempDir, logFilename);

        // ファイルを空で新規作成
        fs.writeFileSync(logFilePath, '', 'utf-8');

        // テスト対象インスタンスの生成
        processor = new JournalProcessor(getInitialState());
    });

    afterEach(() => {
        // --- 監視停止とクリーンアップ ---
        if (processor) {
            processor.stopMonitoring();
            // テストごとの多重登録を防ぐため、イベントリスナーを全て解除
            processor.removeAllListeners();
        }

        // 作成した一時ディレクトリとログファイルを再帰的削除
        if (fs.existsSync(tempDir)) {
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            } catch (e) {
                console.error('Failed to cleanup temp dir', e);
            }
        }
        vi.restoreAllMocks();
    });

    it('should process journal entries and update state', async () => {
        // --- 1. Arrange: Chokidarによる非同期な状態更新を同期的に待つためのヘルパー ---
        const nextUpdate = () => {
            return new Promise((resolve) => {
                processor.once('update', (state) => {
                    resolve(state);
                });
            });
        };

        // 監視の開始 (初回ロードを実行)
        processor.startMonitoring();

        // 初回ロード完了時 (空ファイル読み込み完了) の最初の update イベントを待機
        let state = await nextUpdate();
        expect(processor.isResumable()).toBe(true);

        // --- 2. Act: イベントログファイルを段階的に追記し、逐次処理結果を待機 ---

        // (1) LoadGame イベントの書き込み
        const loadGameEvent = {
            timestamp: new Date().toISOString(),
            event: 'LoadGame',
            Docked: true,
            Ship: 'ferdelance',
            ShipID: 1,
            FuelCapacity: 32.0
        };
        fs.appendFileSync(logFilePath, JSON.stringify(loadGameEvent) + '\n', 'utf-8');
        state = await nextUpdate(); // 反映後の状態を取得

        // (2) FSDJump イベントの書き込み
        const fsdJumpEvent = {
            timestamp: new Date().toISOString(),
            event: 'FSDJump',
            StarSystem: 'Eranin',
            JumpDist: 12.4,
            Factions: [{ Name: 'Eranin People\'s Party', Allegiance: 'Independent' }]
        };
        fs.appendFileSync(logFilePath, JSON.stringify(fsdJumpEvent) + '\n', 'utf-8');
        state = await nextUpdate();

        // (3) Bounty イベントの書き込み (先に ShipTargeted でパイロットランクを設定)
        const shipTargetedEvent = {
            timestamp: new Date().toISOString(),
            event: 'ShipTargeted',
            TargetLocked: true,
            PilotName: 'NPC_Dangerous',
            PilotRank: 6 // 6 = Dangerous
        };
        fs.appendFileSync(logFilePath, JSON.stringify(shipTargetedEvent) + '\n', 'utf-8');
        state = await nextUpdate();

        const bountyEvent = {
            timestamp: new Date().toISOString(),
            event: 'Bounty',
            Rewards: [{ Faction: 'Eranin People\'s Party', Reward: 80000 }],
            Target: 'sidewinder', // 小文字で送られた場合
            PilotName: 'NPC_Dangerous'
        };
        fs.appendFileSync(logFilePath, JSON.stringify(bountyEvent) + '\n', 'utf-8');
        state = await nextUpdate();

        // --- 3. Assert: 最終的な state オブジェクトが期待通りに集計されているか検証 ---
        // 探査関連の検証
        expect(state.exploration.jumpCount).toBe(1);
        expect(state.exploration.jumpDistance).toBe(12.4);

        // 戦闘関連の検証
        expect(state.bounty.count).toBe(1);
        expect(state.bounty.totalRewards).toBe(80000);
        // 先頭大文字化 (Sidewinder) に整形されていることを検証
        expect(state.bounty.targets['Sidewinder']).toBe(1);
        // パイロットランクが数値から名称 (Dangerous) にデコードされていることを検証
        expect(state.bounty.ranks['Dangerous']).toBe(1);
    }, 15000); // タイムアウトを15秒に設定 (Chokidarのファイル書き込み監視待機のため余裕を持たせる)

    it('should process the full journal-test.log and correctly aggregate state', async () => {
        // --- 1. Arrange: 監視開始前に、あらかじめ journal-test.log の内容をコピーしておく ---
        const fixturePath = path.join(__dirname, '../fixtures/journal-test.log');
        const fixtureContent = fs.readFileSync(fixturePath, 'utf-8');
        fs.writeFileSync(logFilePath, fixtureContent, 'utf-8');

        const nextUpdate = () => {
            return new Promise((resolve) => {
                processor.once('update', (state) => {
                    resolve(state);
                });
            });
        };

        // --- 2. Act: 監視を開始する (Chokidarは既存のファイルをスキャンして一括処理する) ---
        processor.startMonitoring();

        // 初回ロード完了による最初の update を待つ
        const finalState = await nextUpdate();

        // --- 3. Assert: 網羅テストデータの解析結果を検証 ---
        // (1) 探索関連の検証
        expect(finalState.exploration.jumpCount).toBe(2);
        expect(finalState.exploration.jumpDistance).toBeCloseTo(10.3); // 4.3 + 6.0
        expect(finalState.exploration.totalScans).toBe(6);
        expect(finalState.exploration.highValueScans).toBe(6);
        expect(finalState.exploration.estimatedValue).toBe(11600000); // 2*300万(ELW) + 2*100万(WW) + 160万(AW) + 200万(Terraformable)
        expect(finalState.exploration.valuableBodyFound).toEqual({
            elw: true,
            ww: true,
            aw: true,
            terraformable: true
        });

        // (2) 交易関連の検証
        expect(finalState.trading.totalBuy).toBe(17000);
        expect(finalState.trading.totalSell).toBe(28500);
        expect(finalState.trading.sellCount).toBe(5);
        expect(finalState.trading.unitsSold).toBe(50);
        expect(finalState.trading.profit).toBe(11500);

        // (3) 戦闘関連の検証
        expect(finalState.bounty.count).toBe(7);
        expect(finalState.bounty.totalRewards).toBe(970000);
        expect(finalState.bounty.targets['Sidewinder']).toBe(1);
        expect(finalState.bounty.targets['Python']).toBe(1);
        expect(finalState.bounty.ranks['Harmless']).toBe(1);
        expect(finalState.bounty.ranks['Elite V']).toBe(1);

        // (4) マテリアル関連の検証
        expect(finalState.materials.total).toBe(21);
        expect(finalState.materials.categories['Raw']).toBe(21);
        expect(finalState.materials.details['Raw']['Iron']).toBe(3);

        // (5) ランク進行度の検証
        expect(finalState.progress.Combat.rank).toBe(3);
        expect(finalState.progress.Combat.progress).toBe(15);
        expect(finalState.progress.Trade.rank).toBe(5);
        expect(finalState.progress.Trade.progress).toBe(0); // Promotionにより0にリセット

        // (6) 旅客・救出ミッション統計の検証
        expect(finalState.missions.passengersOnBoard).toBe(0);
        expect(finalState.missions.passengersTransported).toBe(16);
        expect(finalState.missions.isRescueMissionActive).toBe(false);
    }, 15000);

    it('should track passenger missions correctly', async () => {
        const nextUpdate = () => {
            return new Promise((resolve) => {
                processor.once('update', (state) => {
                    resolve(state);
                });
            });
        };

        processor.startMonitoring();
        let state = await nextUpdate();

        // 1. 通常の旅客ミッション受注
        const acceptPassenger = {
            timestamp: new Date().toISOString(),
            event: 'MissionAccepted',
            Name: 'Mission_PassengerVIP',
            PassengerCount: 3,
            MissionID: 1001,
            Faction: 'Test Faction'
        };
        fs.appendFileSync(logFilePath, JSON.stringify(acceptPassenger) + '\n', 'utf-8');
        state = await nextUpdate();

        expect(state.missions.passengersOnBoard).toBe(3);
        expect(state.missions.passengersTransported).toBe(0);
        expect(state.missions.isRescueMissionActive).toBe(false);

        // 2. もう一つ旅客ミッション受注
        const acceptPassenger2 = {
            timestamp: new Date().toISOString(),
            event: 'MissionAccepted',
            Name: 'Mission_PassengerBulk',
            PassengerCount: 10,
            MissionID: 1002,
            Faction: 'Test Faction'
        };
        fs.appendFileSync(logFilePath, JSON.stringify(acceptPassenger2) + '\n', 'utf-8');
        state = await nextUpdate();

        expect(state.missions.passengersOnBoard).toBe(13);

        // 3. 1つ目の旅客ミッション完了
        const completePassenger = {
            timestamp: new Date().toISOString(),
            event: 'MissionCompleted',
            Name: 'Mission_PassengerVIP_name',
            MissionID: 1001,
            Faction: 'Test Faction'
        };
        fs.appendFileSync(logFilePath, JSON.stringify(completePassenger) + '\n', 'utf-8');
        state = await nextUpdate();

        expect(state.missions.passengersOnBoard).toBe(10);
        expect(state.missions.passengersTransported).toBe(3);

        // 4. 2つ目の旅客ミッション失敗
        const failPassenger = {
            timestamp: new Date().toISOString(),
            event: 'MissionFailed',
            Name: 'Mission_PassengerBulk_name',
            MissionID: 1002
        };
        fs.appendFileSync(logFilePath, JSON.stringify(failPassenger) + '\n', 'utf-8');
        state = await nextUpdate();

        expect(state.missions.passengersOnBoard).toBe(0);
        expect(state.missions.passengersTransported).toBe(3);
    }, 15000);

    it('should track rescue missions and toggle label flag', async () => {
        const nextUpdate = () => {
            return new Promise((resolve) => {
                processor.once('update', (state) => {
                    resolve(state);
                });
            });
        };

        processor.startMonitoring();
        let state = await nextUpdate();

        // 1. 救出ミッション受注 (Countフィールドによる乗客数指定)
        const acceptRescue = {
            timestamp: new Date().toISOString(),
            event: 'MissionAccepted',
            Name: 'Mission_TW_Rescue_UnderAttack',
            Count: 6,
            MissionID: 2001,
            Faction: 'Test Faction'
        };
        fs.appendFileSync(logFilePath, JSON.stringify(acceptRescue) + '\n', 'utf-8');
        state = await nextUpdate();

        expect(state.missions.passengersOnBoard).toBe(6);
        expect(state.missions.isRescueMissionActive).toBe(true);

        // 2. 救出ミッション完了
        const completeRescue = {
            timestamp: new Date().toISOString(),
            event: 'MissionCompleted',
            Name: 'Mission_TW_Rescue_UnderAttack_name',
            MissionID: 2001,
            Faction: 'Test Faction'
        };
        fs.appendFileSync(logFilePath, JSON.stringify(completeRescue) + '\n', 'utf-8');
        state = await nextUpdate();

        expect(state.missions.passengersOnBoard).toBe(0);
        expect(state.missions.passengersTransported).toBe(6);
        expect(state.missions.isRescueMissionActive).toBe(false);
    }, 15000);

    it('should correctly process user provided passenger and rescue sample log files', async () => {
        // (1) samples/passenger のログファイルを検証
        const passengerFixturePath = path.join(__dirname, '../fixtures/samples/passenger/Journal.2026-06-28T123648.01.log');
        const passengerContent = fs.readFileSync(passengerFixturePath, 'utf-8');
        fs.writeFileSync(logFilePath, passengerContent, 'utf-8');

        const nextUpdate = () => {
            return new Promise((resolve) => {
                processor.once('update', (state) => {
                    resolve(state);
                });
            });
        };

        processor.startMonitoring();
        let state = await nextUpdate();

        expect(state.missions.passengersTransported).toBe(3); // ログ内の1件のMission_PassengerVIPが完了して3人が輸送される
        expect(state.missions.passengersOnBoard).toBe(0);
        expect(state.missions.isRescueMissionActive).toBe(false);

        // 監視とファイルを一度リセットして、今度は救出ミッションのログを検証
        processor.removeAllListeners();
        processor = new JournalProcessor(getInitialState());
        fs.writeFileSync(logFilePath, '', 'utf-8');

        const rescueFixturePath = path.join(__dirname, '../fixtures/samples/rescue/Journal.2024-09-21T214449.01.log');
        const rescueContent = fs.readFileSync(rescueFixturePath, 'utf-8');
        fs.writeFileSync(logFilePath, rescueContent, 'utf-8');

        processor.startMonitoring();
        state = await nextUpdate();

        // ログ内には計9件 of MissionCompleted(UnderAttack、それぞれ6, 8, 7, 5, 6, 6, 5, 5, 5名)があり、合計で53名が輸送される
        expect(state.missions.passengersTransported).toBe(53);
        expect(state.missions.passengersOnBoard).toBe(0);
        expect(state.missions.isRescueMissionActive).toBe(false);
    }, 15000);

    describe('Recording and pause handling', () => {
        it('should track recording and pause states and prevent timestamp drift', () => {
            const baseTime = new Date('2026-10-17T10:00:00Z');
            vi.useFakeTimers();
            vi.setSystemTime(baseTime);

            const testProcessor = new JournalProcessor(getInitialState());

            // 1. 録画開始
            testProcessor.handleRecordingStarted(baseTime);
            expect(testProcessor.getRecordingState()).toEqual({ isRecording: true, isPaused: false });
            expect(testProcessor.getRecordingElapsedTime(new Date())).toBe('00:00:00');
            expect(testProcessor.eventLog).toContain('[00:00:00] -- 録画開始 --');

            // 2. 1分30秒経過
            vi.advanceTimersByTime(90 * 1000);
            expect(testProcessor.getRecordingElapsedTime(new Date())).toBe('00:01:30');

            // 3. 録画一時停止 (00:01:30 時点)
            testProcessor.handleRecordingPaused(new Date());
            expect(testProcessor.getRecordingState()).toEqual({ isRecording: true, isPaused: true });
            expect(testProcessor.getRecordingElapsedTime(new Date())).toBe('00:01:30');
            expect(testProcessor.eventLog).toContain('* [00:01:30] -- 録画一時停止 --');

            // 4. 一時停止中に5分間経過 (実時間は進むが動画時間は 00:01:30 のまま)
            vi.advanceTimersByTime(300 * 1000);
            expect(testProcessor.getRecordingElapsedTime(new Date())).toBe('00:01:30');

            // 5. 録画再開
            testProcessor.handleRecordingResumed(new Date());
            expect(testProcessor.getRecordingState()).toEqual({ isRecording: true, isPaused: false });
            expect(testProcessor.getRecordingElapsedTime(new Date())).toBe('00:01:30');
            expect(testProcessor.eventLog).toContain('* [00:01:30] -- 録画再開 --');

            // 6. 再開後さらに30秒経過 (合計録画時間は 00:02:00 になる)
            vi.advanceTimersByTime(30 * 1000);
            expect(testProcessor.getRecordingElapsedTime(new Date())).toBe('00:02:00');

            // 7. 録画停止 (00:02:00)
            testProcessor.handleRecordingStopped(new Date());
            expect(testProcessor.getRecordingState()).toEqual({ isRecording: false, isPaused: false });
            expect(testProcessor.eventLog).toContain('[00:02:00] -- 録画停止 --');

            vi.useRealTimers();
        });
    });

    describe('Supercruise detection and event log', () => {
        it('should detect SupercruiseEntry and output timestamp', () => {
            const baseTime = new Date('2026-10-17T10:00:00Z');
            const testProcessor = new JournalProcessor(getInitialState());
            testProcessor.handleRecordingStarted(baseTime);

            expect(testProcessor.isInSupercruise()).toBe(false);

            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:01:00Z',
                event: 'SupercruiseEntry',
                StarSystem: 'Bentin'
            }));

            expect(testProcessor.isInSupercruise()).toBe(true);
            expect(testProcessor.eventLog.some(l => l.includes('-- スーパークルーズ開始 --'))).toBe(true);
        });

        it('should detect SupercruiseExit with destination or body name', () => {
            const baseTime = new Date('2026-10-17T10:00:00Z');
            const testProcessor = new JournalProcessor(getInitialState());
            testProcessor.handleRecordingStarted(baseTime);

            // 1. 通常の天体へのドロップ
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:01:00Z',
                event: 'SupercruiseEntry',
                StarSystem: 'Bunuson'
            }));
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:02:00Z',
                event: 'SupercruiseExit',
                StarSystem: 'Bunuson',
                Body: 'Bunuson 1',
                BodyType: 'Planet'
            }));

            expect(testProcessor.isInSupercruise()).toBe(false);
            expect(testProcessor.eventLog.some(l => l.includes('-- ドロップ: Bunuson 1 --'))).toBe(true);

            // 2. SupercruiseDestinationDrop による Nav Beacon へのドロップ
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:03:00Z',
                event: 'SupercruiseEntry',
                StarSystem: 'Eta Crucis'
            }));
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:04:00Z',
                event: 'SupercruiseDestinationDrop',
                Type: '$MULTIPLAYER_SCENARIO42_TITLE;',
                Type_Localised: 'Nav Beacon'
            }));
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:04:03Z',
                event: 'SupercruiseExit',
                StarSystem: 'Eta Crucis',
                Body: 'Eta Crucis A',
                BodyType: 'Star'
            }));

            expect(testProcessor.isInSupercruise()).toBe(false);
            expect(testProcessor.eventLog.some(l => l.includes('-- ドロップ: Nav Beacon --'))).toBe(true);

            // 3. USSDrop によるUSSへのドロップ（種別を問わず一律 '離脱: USS'）
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:05:00Z',
                event: 'SupercruiseEntry',
                StarSystem: 'Bunuson'
            }));
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:06:00Z',
                event: 'USSDrop',
                USSType: '$USS_Type_MissionTarget;',
                USSType_Localised: 'Mission target'
            }));
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:06:04Z',
                event: 'SupercruiseExit',
                StarSystem: 'Bunuson',
                Body: 'Bunuson',
                BodyType: 'Star'
            }));

            expect(testProcessor.isInSupercruise()).toBe(false);
            expect(testProcessor.eventLog.some(l => l.includes('-- ドロップ: USS --'))).toBe(true);

            // 4. ドロップ先情報がなく BodyType が Null の場合
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:07:00Z',
                event: 'SupercruiseEntry',
                StarSystem: 'Bentin'
            }));
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:08:00Z',
                event: 'SupercruiseExit',
                StarSystem: 'Bentin',
                Body: 'Bentin AB',
                BodyType: 'Null'
            }));

            expect(testProcessor.isInSupercruise()).toBe(false);
            expect(testProcessor.eventLog.some(l => l.includes('-- スーパークルーズ終了 --'))).toBe(true);
        });

        it('should treat FSDJump as entering supercruise and log exit afterwards', () => {
            const baseTime = new Date('2026-10-17T10:00:00Z');
            const testProcessor = new JournalProcessor(getInitialState());
            testProcessor.handleRecordingStarted(baseTime);

            // FSDJump による星系到着（自動的にスーパークルーズへ）
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:01:00Z',
                event: 'FSDJump',
                StarSystem: 'Bentin',
                JumpDist: 14.36
            }));

            expect(testProcessor.isInSupercruise()).toBe(true);
            expect(testProcessor.eventLog.some(l => l.includes('ジャンプ: Bentin へ'))).toBe(true);

            // その後ステーション前へ離脱
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:02:30Z',
                event: 'SupercruiseDestinationDrop',
                Type: 'WHITE SENTINEL QFG-72N'
            }));
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T10:02:34Z',
                event: 'SupercruiseExit',
                StarSystem: 'Bentin',
                Body: 'Bentin A',
                BodyType: 'Star'
            }));

            expect(testProcessor.isInSupercruise()).toBe(false);
            expect(testProcessor.eventLog.some(l => l.includes('ドロップ: WHITE SENTINEL QFG-72N'))).toBe(true);
        });

        it('should correctly process combat sample log file and generate chapters', () => {
            const combatFixturePath = path.join(__dirname, '../fixtures/samples/combat/Journal.2026-10-17T194139.01.log');
            const lines = fs.readFileSync(combatFixturePath, 'utf-8').split('\n');

            const testProcessor = new JournalProcessor(getInitialState());
            testProcessor.handleRecordingStarted(new Date('2026-10-17T10:40:00Z'));

            for (const line of lines) {
                if (line.trim()) {
                    testProcessor.processJournalLine(line);
                }
            }

            // スーパークルーズ開始ログが出力されていること
            const scStartLogs = testProcessor.eventLog.filter(l => l.includes('-- スーパークルーズ開始 --'));
            expect(scStartLogs.length).toBeGreaterThan(0);

            // 離脱ログが出力されていること
            const scExitLogs = testProcessor.eventLog.filter(l => l.includes('ドロップ: '));
            expect(scExitLogs.length).toBeGreaterThan(0);

            // ジャンプログが出力されていること
            const jumpLogs = testProcessor.eventLog.filter(l => l.includes('ジャンプ: '));
            expect(jumpLogs.length).toBeGreaterThan(0);
        });

        it('should log AsteroidCracked event as 深部コア破砕 without minor flag', () => {
            const baseTime = new Date('2024-09-13T13:00:00Z');
            const testProcessor = new JournalProcessor(getInitialState());
            testProcessor.handleRecordingStarted(baseTime);

            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2024-09-13T13:26:51Z',
                event: 'AsteroidCracked',
                Body: 'Delkar 9 A Ring'
            }));

            expect(testProcessor.eventLog.some(l => l.includes('深部コア破砕'))).toBe(true);
            const crackedLog = testProcessor.eventLog.find(l => l.includes('深部コア破砕'));
            expect(crackedLog.startsWith('* ')).toBe(false);
        });

        it('should correctly process mining sample log file and generate chapters for AsteroidCracked', () => {
            const miningFixturePath = path.join(__dirname, '../fixtures/samples/mining/Journal.2024-09-13T215529.01.log');
            const lines = fs.readFileSync(miningFixturePath, 'utf-8').split(/\r?\n/);

            const testProcessor = new JournalProcessor(getInitialState());
            testProcessor.handleRecordingStarted(new Date('2024-09-13T12:55:00Z'));

            for (const line of lines) {
                if (line.trim()) {
                    testProcessor.processJournalLine(line);
                }
            }

            const crackedLogs = testProcessor.eventLog.filter(l => l.includes('深部コア破砕'));
            expect(crackedLogs.length).toBe(4);
            crackedLogs.forEach(log => {
                expect(log.startsWith('* ')).toBe(false);
            });

            // コア破砕後の回収ラッシュ（Void Opal x3, Low Temp. Diamonds x1）も検知されること
            const opalRushes = testProcessor.eventLog.filter(l => l.includes('採掘ラッシュ: Void Opal'));
            const ltdRushes = testProcessor.eventLog.filter(l => l.includes('採掘ラッシュ: Low Temp. Diamonds'));
            expect(opalRushes.length).toBe(3);
            expect(ltdRushes.length).toBe(1);
        });

        it('should allow customizing mining rush options via constructor and setMiningRushOptions', () => {
            const customProcessor = new JournalProcessor(getInitialState(), {
                miningRush: { windowSec: 30, threshold: 3, cooldownSec: 60 }
            });
            expect(customProcessor.getMiningRushOptions()).toEqual({
                windowMs: 30000,
                threshold: 3,
                cooldownMs: 60000
            });

            customProcessor.setMiningRushOptions({ windowMs: 45000, threshold: 4 });
            expect(customProcessor.getMiningRushOptions()).toEqual({
                windowMs: 45000,
                threshold: 4,
                cooldownMs: 60000
            });
        });

        it('should detect mining rush for single mineral and respect cooldown and threshold', () => {
            const testProcessor = new JournalProcessor(getInitialState(), {
                miningRush: { windowSec: 60, threshold: 3, cooldownSec: 120 }
            });
            testProcessor.handleRecordingStarted(new Date('2026-10-24T10:00:00Z'));

            // 異なる鉱物（水）が混ざっても対象鉱物のカウントに合算されないこと
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-24T10:00:10Z',
                event: 'MiningRefined',
                Type: '$water_name;',
                Type_Localised: 'Water'
            }));
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-24T10:00:15Z',
                event: 'MiningRefined',
                Type: '$painite_name;',
                Type_Localised: 'Painite'
            }));
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-24T10:00:20Z',
                event: 'MiningRefined',
                Type: '$painite_name;',
                Type_Localised: 'Painite'
            }));

            // まだPainiteは2個なので発火しない
            expect(testProcessor.eventLog.some(l => l.includes('採掘ラッシュ'))).toBe(false);

            // 3個目で発火
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-24T10:00:25Z',
                event: 'MiningRefined',
                Type: '$painite_name;',
                Type_Localised: 'Painite'
            }));
            expect(testProcessor.eventLog.some(l => l.includes('採掘ラッシュ: Painite'))).toBe(true);

            // クールダウン（120秒）以内に追加されても連続発火しないこと
            const beforeCount = testProcessor.eventLog.filter(l => l.includes('採掘ラッシュ: Painite')).length;
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-24T10:00:30Z',
                event: 'MiningRefined',
                Type: '$painite_name;',
                Type_Localised: 'Painite'
            }));
            const afterCount = testProcessor.eventLog.filter(l => l.includes('採掘ラッシュ: Painite')).length;
            expect(afterCount).toBe(beforeCount);
        });

        it('should correctly detect mining rushes from laser mining sample log file', () => {
            const laserFixturePath = path.join(__dirname, '../fixtures/samples/mining/Journal.2026-10-24T162228.01.log');
            const lines = fs.readFileSync(laserFixturePath, 'utf-8').split(/\r?\n/);

            const testProcessor = new JournalProcessor(getInitialState());
            testProcessor.handleRecordingStarted(new Date('2026-10-24T09:50:00Z'));

            for (const line of lines) {
                if (line.trim()) {
                    testProcessor.processJournalLine(line);
                }
            }

            const rushLogs = testProcessor.eventLog.filter(l => l.includes('採掘ラッシュ: Painite'));
            // 3回のPainiteラッシュが検知されること
            expect(rushLogs.length).toBe(3);
            rushLogs.forEach(log => {
                expect(log.startsWith('* ')).toBe(false);
            });
            // 散発的なBauxiteやGold、Osmiumではラッシュが発生していないこと
            expect(testProcessor.eventLog.some(l => l.includes('Bauxite'))).toBe(false);
            expect(testProcessor.eventLog.some(l => l.includes('Gold'))).toBe(false);
            expect(testProcessor.eventLog.some(l => l.includes('Osmium'))).toBe(false);
        });
    });

    describe('Combat kill/death events for replay buffer', () => {
        it('should emit combatKillDeath event for Bounty, FactionKillBond, PVPKill, Died when isInitialLoaded is true', () => {
            const testProcessor = new JournalProcessor(getInitialState());
            testProcessor.isInitialLoaded = true;

            const emittedEvents = [];
            testProcessor.on('combatKillDeath', (data) => {
                emittedEvents.push(data);
            });

            // Bounty
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-11-01T12:00:00Z',
                event: 'Bounty',
                Target: 'anaconda',
                TotalReward: 150000
            }));

            // FactionKillBond
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-11-01T12:01:00Z',
                event: 'FactionKillBond',
                Reward: 80000,
                VictimFaction: 'Empire Party'
            }));

            // PVPKill
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-11-01T12:02:00Z',
                event: 'PVPKill',
                Victim: 'CMDR Rival',
                CombatRank: 5
            }));

            // Died
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-11-01T12:03:00Z',
                event: 'Died',
                KillerName: 'CMDR Nemesis'
            }));

            expect(emittedEvents.length).toBe(4);
            expect(emittedEvents[0].event).toBe('Bounty');
            expect(emittedEvents[1].event).toBe('FactionKillBond');
            expect(emittedEvents[2].event).toBe('PVPKill');
            expect(emittedEvents[3].event).toBe('Died');
        });

        it('should NOT emit combatKillDeath when isInitialLoaded is false', () => {
            const testProcessor = new JournalProcessor(getInitialState());
            testProcessor.isInitialLoaded = false;

            const emittedEvents = [];
            testProcessor.on('combatKillDeath', (data) => {
                emittedEvents.push(data);
            });

            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-11-01T12:00:00Z',
                event: 'Bounty',
                Target: 'anaconda'
            }));

            expect(emittedEvents.length).toBe(0);
        });
    });

    describe('Loadout parsing and Status.json flags', () => {
        it('should detect mining ship when Loadout Modules include int_refinery', () => {
            const testProcessor = new JournalProcessor(getInitialState());
            const loadoutEvents = [];
            testProcessor.on('loadoutUpdated', (ship) => loadoutEvents.push(ship));

            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-24T16:22:30Z',
                event: 'Loadout',
                Ship: 'type8',
                ShipName: 't8-miner',
                ShipIdent: 'd11-mi',
                CargoCapacity: 352,
                MaxJumpRange: 26.87,
                FuelCapacity: { Main: 32, Reserve: 0.52 },
                Modules: [
                    { Slot: 'Slot01_Size7', Item: 'int_cargorack_size7_class1' },
                    { Slot: 'Slot05_Size3', Item: 'int_refinery_size3_class5' }
                ]
            }));

            expect(testProcessor.state.ship).toEqual({
                cargoCurrent: 0,
                cargoCapacity: 352,
                isMiningShip: true,
                role: 'MINING'
            });
            expect(testProcessor.state.fuel.max).toBe(32);
            expect(loadoutEvents.length).toBe(1);
            expect(loadoutEvents[0].isMiningShip).toBe(true);
        });

        it('should set isMiningShip to false and role to STANDARD when no refinery is equipped', () => {
            const testProcessor = new JournalProcessor(getInitialState());

            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T19:41:40Z',
                event: 'Loadout',
                Ship: 'ferdelance',
                CargoCapacity: 16,
                Modules: [
                    { Slot: 'Slot01_Size5', Item: 'int_shieldgenerator_size5_class5' }
                ]
            }));

            expect(testProcessor.state.ship.isMiningShip).toBe(false);
            expect(testProcessor.state.ship.role).toBe('STANDARD');
            expect(testProcessor.state.ship.cargoCapacity).toBe(16);
        });

        it('should update cargoCurrent from Cargo event (Ship only) and Status.json Cargo field', () => {
            const testProcessor = new JournalProcessor(getInitialState());

            // ShipのCargoイベントで更新されること
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T11:21:50Z',
                event: 'Cargo',
                Vessel: 'Ship',
                Count: 42
            }));
            expect(testProcessor.state.ship.cargoCurrent).toBe(42);

            // SRVのCargoイベントではShipの積載量が上書きされないこと
            testProcessor.processJournalLine(JSON.stringify({
                timestamp: '2026-10-17T11:22:00Z',
                event: 'Cargo',
                Vessel: 'SRV',
                Count: 2
            }));
            expect(testProcessor.state.ship.cargoCurrent).toBe(42);

            // Status.json の Cargo フィールドでもリアルタイム更新されること
            testProcessor.processStatus({ Flags: 0, Cargo: 39 });
            expect(testProcessor.state.ship.cargoCurrent).toBe(39);
        });

        it('should emit statusUpdate with flags and isMiningShip when processStatus is called', () => {
            const testProcessor = new JournalProcessor(getInitialState());
            const statusUpdates = [];
            testProcessor.on('statusUpdate', (data) => statusUpdates.push(data));

            testProcessor.processJournalLine(JSON.stringify({
                event: 'Loadout',
                Ship: 'type8',
                Modules: [{ Item: 'int_refinery_size2_class5' }]
            }));

            testProcessor.processStatus({ Flags: 1 << 9 });

            expect(statusUpdates.length).toBe(1);
            expect(statusUpdates[0]).toEqual({
                flags: 1 << 9,
                isMiningShip: true
            });
        });
    });
});


