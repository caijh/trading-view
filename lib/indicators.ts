/**
 * 图表均线计算（与服务端口径一致）。
 *
 * EMA: y_t = x_t * k + y_{t-1} * (1 - k)，k = 2/(n+1)，种子为第一根收盘价
 *      —— 与 pandas `ewm(span=n, adjust=False)` 相同。
 * SMA: 最近 n 根收盘价的算术平均，前 n-1 根不输出。
 *
 * 客户端不再自行"发明"指标公式：公式本身必须与服务端一致，并由
 * tests/indicator_consistency.test.ts 用固定样本逐点比对（相对误差 ≤1e-6）。
 */

export type CandleLike = { time: unknown; close: number };
export type IndicatorPoint<T extends CandleLike> = { time: T["time"]; value: number };

export function calculateEMA<T extends CandleLike>(
    data: readonly T[],
    period: number,
): IndicatorPoint<T>[] {
    if (period < 1) throw new RangeError("period must be >= 1");
    if (data.length === 0) return [];

    const k = 2 / (period + 1);
    let previousEMA = data[0].close;
    const points: IndicatorPoint<T>[] = [];

    for (const candle of data) {
        const currentEMA = candle.close * k + previousEMA * (1 - k);
        points.push({ time: candle.time, value: currentEMA });
        previousEMA = currentEMA;
    }

    return points;
}

export function calculateSMA<T extends CandleLike>(
    data: readonly T[],
    period: number,
): IndicatorPoint<T>[] {
    if (period < 1) throw new RangeError("period must be >= 1");
    const points: IndicatorPoint<T>[] = [];

    for (let i = period - 1; i < data.length; i++) {
        let sum = 0;
        for (let j = 0; j < period; j++) {
            sum += data[i - j].close;
        }
        points.push({ time: data[i].time, value: sum / period });
    }

    return points;
}
