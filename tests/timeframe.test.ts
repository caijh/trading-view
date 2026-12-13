import { test } from "node:test";
import assert from "node:assert/strict";
import { isIntraday, mergeRealtimeBar, parseTimeframe, periodKey, TIMEFRAMES } from "../lib/timeframe.ts";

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

test("intraday: parses aliases and groups by minute bucket", () => {
    assert.equal(parseTimeframe("5m"), "5min");
    assert.equal(parseTimeframe("15MIN"), "15min");
    assert.equal(parseTimeframe("60m"), "60min");
    assert.equal(parseTimeframe("1h"), "60min");
    assert.equal(isIntraday("60min"), true);
    assert.equal(isIntraday("day"), false);

    const at = (h: number, m: number) => Date.UTC(2026, 11, 9, h, m) / 1000;
    assert.equal(periodKey(at(9, 30), "5min"), "2026-12-09 09:30");
    assert.notEqual(periodKey(at(9, 30), "5min"), periodKey(at(9, 35), "5min"));
    assert.equal(periodKey(at(9, 30), "5min"), periodKey(at(9, 30), "60min"));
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
