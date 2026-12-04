/**
 * 客户端/服务端指标一致性。
 *
 * fixture 由 trading-plus-ai/scripts/export_indicator_fixture.py 生成：
 * 同一份收盘价分别用服务端公式（pandas）和客户端公式（lib/indicators.ts）
 * 计算，逐点比较，相对误差必须 ≤ 1e-6。
 *
 * 运行：pnpm test（node --test）
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { calculateEMA, calculateSMA } from "../lib/indicators.ts";

type Point = { time: number; value: number };
type Fixture = {
    candles: { time: number; close: number }[];
    ema5: Point[];
    sma20: Point[];
    sma50: Point[];
};

const fixture: Fixture = JSON.parse(
    readFileSync(new URL("./fixtures/indicator_golden.json", import.meta.url), "utf-8"),
);

function assertSeries(actual: Point[], expected: Point[], label: string) {
    assert.equal(actual.length, expected.length, `${label}: point count`);
    for (let i = 0; i < expected.length; i++) {
        assert.equal(actual[i].time, expected[i].time, `${label}[${i}]: time`);
        const reference = expected[i].value;
        const diff = Math.abs(actual[i].value - reference);
        const tolerance = Math.max(Math.abs(reference) * 1e-6, 1e-9);
        assert.ok(
            diff <= tolerance,
            `${label}[${i}]: client ${actual[i].value} vs server ${reference} (diff ${diff})`,
        );
    }
}

test("EMA5 matches the server on the fixed sample", () => {
    assertSeries(calculateEMA(fixture.candles, 5), fixture.ema5, "EMA5");
});

test("SMA20 matches the server on the fixed sample", () => {
    assertSeries(calculateSMA(fixture.candles, 20), fixture.sma20, "SMA20");
});

test("SMA50 matches the server on the fixed sample", () => {
    assertSeries(calculateSMA(fixture.candles, 50), fixture.sma50, "SMA50");
});

test("EMA seeds from the first close, not from a lookahead", () => {
    const single = calculateEMA([{ time: 0, close: 10 }], 5);
    assert.deepEqual(single, [{ time: 0, value: 10 }]);
});

test("truncating the future does not change the past", () => {
    const full = calculateEMA(fixture.candles, 5);
    const prefix = calculateEMA(fixture.candles.slice(0, 120), 5);
    assertSeries(prefix, full.slice(0, 120), "EMA5 prefix");
});
