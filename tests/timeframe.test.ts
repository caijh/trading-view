import { test } from "node:test";
import assert from "node:assert/strict";
import { dayRange, isIntraday, mergeRealtimeBar, parseTimeframe, periodKey, tailMergeStart, TIMEFRAMES } from "../lib/timeframe.ts";

// 图表时间戳是"挂钟时间按 UTC 编码"的秒数（见 KLineChart getTime）
const ts = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 9, 30) / 1000;
const bar = (time: number, open: number, high: number, low: number, close: number) =>
    ({ time, open, high, low, close });

test("parseTimeframe accepts values and labels, falls back to day", () => {
    assert.equal(parseTimeframe("week"), "week");
    assert.equal(parseTimeframe("1W"), "week");
    assert.equal(parseTimeframe("MONTH"), "month");
    assert.equal(parseTimeframe("1M"), "month");
    assert.equal(parseTimeframe("day"), "day");
    assert.equal(parseTimeframe(null), "day");
    assert.equal(parseTimeframe("min60"), "day");
    assert.deepEqual(TIMEFRAMES.map((t) => t.label), ["5m", "15m", "30m", "1H", "1D", "1W", "1M"]);
});

test("intraday: parses aliases and identifies minute periods", () => {
    assert.equal(parseTimeframe("5m"), "5min");
    assert.equal(parseTimeframe("15MIN"), "15min");
    assert.equal(parseTimeframe("60m"), "60min");
    assert.equal(parseTimeframe("1h"), "60min");
    assert.equal(isIntraday("60min"), true);
    assert.equal(isIntraday("day"), false);
});

test("tailMergeStart aligns by time when the server window slides", () => {
    // 本地 t0..t9，服务端窗口向右滑动一格返回 t1..t10
    const local = Array.from({ length: 10 }, (_, i) => bar(1000 + i * 300, 1, 1, 1, 1));
    const fetched = Array.from({ length: 10 }, (_, i) => bar(1000 + (i + 1) * 300, 2, 2, 2, 2));
    assert.deepEqual(tailMergeStart(local, fetched), { localCut: 9, fetchedStart: 8 });
});

test("tailMergeStart handles growing, identical and disjoint windows", () => {
    const local = [bar(100, 1, 1, 1, 1), bar(200, 1, 1, 1, 1), bar(300, 1, 1, 1, 1)];
    // 窗口增长：最后一根之后新增一根
    assert.deepEqual(
        tailMergeStart(local, [...local, bar(400, 1, 1, 1, 1)]),
        { localCut: 2, fetchedStart: 2 },
    );
    // 完全相同：从最后一根开始覆盖
    assert.deepEqual(tailMergeStart(local, local), { localCut: 2, fetchedStart: 2 });
    // fetched 全部更旧：没有可应用的新数据
    assert.equal(tailMergeStart(local, [bar(100, 1, 1, 1, 1)]), null);
    // fetched 全部更新：整体追加
    assert.deepEqual(
        tailMergeStart(local, [bar(400, 1, 1, 1, 1), bar(500, 1, 1, 1, 1)]),
        { localCut: 3, fetchedStart: 0 },
    );
    assert.equal(tailMergeStart([], local), null);
    assert.equal(tailMergeStart(local, []), null);
});

test("dayRange uses the trading day of the last bar", () => {
    const day1 = [
        bar(ts(2026, 12, 9), 10, 12, 9, 11),
        bar(ts(2026, 12, 9) + 300, 11, 13, 8, 12),
    ];
    assert.deepEqual(dayRange(day1), { low: 8, high: 13 });

    const twoDays = [...day1, bar(ts(2026, 12, 10), 12, 20, 11, 19)];
    assert.deepEqual(dayRange(twoDays), { low: 11, high: 20 });
    assert.equal(dayRange([]), null);
});

test("periodKey groups by day, Monday-based week and month", () => {
    // 2026-12-07 周一 … 2026-12-13 周日 属于同一周
    assert.equal(periodKey(ts(2026, 12, 7), "week"), periodKey(ts(2026, 12, 13), "week"));
    assert.notEqual(periodKey(ts(2026, 12, 13), "week"), periodKey(ts(2026, 12, 14), "week"));
    assert.equal(periodKey(ts(2026, 12, 9), "week"), "2026-12-07");
    // 跨年周：2027-01-01（周五）属于 2026-12-28 那一周
    assert.equal(periodKey(ts(2027, 1, 1), "week"), "2026-12-28");
    assert.equal(periodKey(ts(2026, 12, 1), "month"), periodKey(ts(2026, 12, 31), "month"));
    assert.notEqual(periodKey(ts(2026, 11, 30), "month"), periodKey(ts(2026, 12, 1), "month"));
    assert.equal(periodKey(ts(2026, 12, 9), "day"), "2026-12-09");
});

test("day: same-day snapshot replaces the bar, next day appends", () => {
    const last = bar(ts(2026, 12, 9), 10, 11, 9, 10.5);
    assert.deepEqual(
        mergeRealtimeBar(last, bar(ts(2026, 12, 9), 10.2, 12, 9.5, 11), "day"),
        { bar: bar(ts(2026, 12, 9), 10.2, 12, 9.5, 11), sameBar: true },
    );
    assert.deepEqual(
        mergeRealtimeBar(last, bar(ts(2026, 12, 10), 11, 11.5, 10.8, 11.2), "day"),
        { bar: bar(ts(2026, 12, 10), 11, 11.5, 10.8, 11.2), sameBar: false },
    );
});

test("week: snapshot inside the current week merges into the weekly bar", () => {
    const last = bar(ts(2026, 12, 7), 10, 12, 9, 11);
    assert.deepEqual(
        mergeRealtimeBar(last, bar(ts(2026, 12, 9), 11, 12.5, 10.5, 12.2), "week"),
        { bar: bar(ts(2026, 12, 7), 10, 12.5, 9, 12.2), sameBar: true },
    );
});

test("week/month: snapshot in a new period appends a new bar", () => {
    const lastWeek = bar(ts(2026, 12, 11), 10, 12, 9, 11);
    assert.equal(mergeRealtimeBar(lastWeek, bar(ts(2026, 12, 14), 11, 11.5, 10.5, 11.2), "week")?.sameBar, false);

    const lastMonth = bar(ts(2026, 11, 30), 10, 12, 9, 11);
    assert.deepEqual(
        mergeRealtimeBar(lastMonth, bar(ts(2026, 12, 1), 11, 11.5, 10.5, 11.2), "month"),
        { bar: bar(ts(2026, 12, 1), 11, 11.5, 10.5, 11.2), sameBar: false },
    );
});

test("stale snapshot is ignored; empty series appends", () => {
    const last = bar(ts(2026, 12, 10), 10, 11, 9, 10.5);
    assert.equal(mergeRealtimeBar(last, bar(ts(2026, 12, 9), 1, 1, 1, 1), "day"), null);
    assert.deepEqual(
        mergeRealtimeBar(undefined, bar(ts(2026, 12, 9), 1, 2, 0.5, 1.5), "week"),
        { bar: bar(ts(2026, 12, 9), 1, 2, 0.5, 1.5), sameBar: false },
    );
});
