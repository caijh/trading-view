import { test } from "node:test";
import assert from "node:assert/strict";
import { MARKET_INDICES } from "../lib/marketIndices.ts";

test("watchlist indices keep the required tickers and order", () => {
    assert.deepEqual(
        MARKET_INDICES.map((index) => index.ticker),
        [
            "IXIC.NS",
            "NDX.NS",
            "SPX.NS",
            "000001.SH",
            "000016.SH",
            "000300.SH",
            "000905.SH",
            "HSI.HK",
        ],
    );

    for (const index of MARKET_INDICES) {
        assert.ok(index.name.length > 0, `${index.ticker}: name is required`);
    }
});
