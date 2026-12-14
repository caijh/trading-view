/**
 * K 线周期（时框）定义与实时 bar 合并逻辑。
 *
 * value 与后端接口保持一致：
 *   - trading-data  `/stock/{period}/prices`
 *   - trading-plus  `/analysis/stock?period=`
 */
export type Timeframe = "5min" | "15min" | "30min" | "60min" | "day" | "week" | "month";

export interface TimeframeOption {
    value: Timeframe;
    label: string;
    title: string;
}

export const DEFAULT_TIMEFRAME: Timeframe = "day";

/** 日线以下的分钟周期：轮询接口重取 K 线，而不是合并当日快照。 */
export const INTRADAY_TIMEFRAMES: readonly Timeframe[] = ["5min", "15min", "30min", "60min"];

export function isIntraday(timeframe: Timeframe): boolean {
    return INTRADAY_TIMEFRAMES.includes(timeframe);
}

export const TIMEFRAMES: readonly TimeframeOption[] = [
    { value: "5min", label: "5m", title: "5分钟线" },
    { value: "15min", label: "15m", title: "15分钟线" },
    { value: "30min", label: "30m", title: "30分钟线" },
    { value: "60min", label: "1H", title: "60分钟线" },
    { value: "day", label: "1D", title: "日线" },
    { value: "week", label: "1W", title: "周线" },
    { value: "month", label: "1M", title: "月线" },
];

const ALIASES: Record<string, Timeframe> = {
    "5min": "5min", "5m": "5min",
    "15min": "15min", "15m": "15min",
    "30min": "30min", "30m": "30min",
    "60min": "60min", "60m": "60min", "1h": "60min",
    day: "day", d: "day", "1d": "day",
    week: "week", w: "week", "1w": "week",
    month: "month", "1m": "month",
};

/** 解析 URL / 外部输入的周期，未知值返回 undefined。 */
export function tryParseTimeframe(value: string | null | undefined): Timeframe | undefined {
    if (!value) return undefined;
    return ALIASES[value.trim().toLowerCase()];
}

/** 解析 URL / 外部输入的周期，未知值回退为日线。 */
export function parseTimeframe(value: string | null | undefined): Timeframe {
    return tryParseTimeframe(value) ?? DEFAULT_TIMEFRAME;
}

export interface Bar {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/**
 * bar 所属周期的 key。
 *
 * time 为图表秒级时间戳，是"挂钟时间按 UTC 编码"（见 KLineChart.getTime），
 * 因此用 getUTC* 读取即为交易所当地日期。周以周一为起点。
 */
export function periodKey(time: number, timeframe: Timeframe): string {
    const d = new Date(time * 1000);
    if (timeframe === "month") {
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
    }
    if (timeframe === "week") {
        const daysSinceMonday = (d.getUTCDay() + 6) % 7;
        return ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daysSinceMonday)));
    }
    return ymd(d);
}

/**
 * 取最后一根 bar 所在交易日的 [最低价, 最高价]。
 *
 * 分钟线刷新只有零散的分钟 bar，价格提醒仍应按"当日区间"判断，
 * 因此先按 UTC 日期（即交易所挂钟日期）过滤，再取极值。
 */
export function dayRange(
    bars: readonly { time: unknown; low: number; high: number }[],
): { low: number; high: number } | null {
    if (bars.length === 0) return null;
    const day = periodKey(Number(bars[bars.length - 1].time), "day");
    let low = Infinity;
    let high = -Infinity;
    for (const bar of bars) {
        if (periodKey(Number(bar.time), "day") !== day) continue;
        low = Math.min(low, bar.low);
        high = Math.max(high, bar.high);
    }
    return Number.isFinite(low) && Number.isFinite(high) ? { low, high } : null;
}

/**
 * 计算把新拉取的序列合并进本地缓存时的截断位置。
 *
 * 不能直接拿"fetched 里的下标"截断本地数组：服务端可能返回固定长度的
 * 滑动窗口（本地 t0..t799，下次返回 t1..t800），两边下标并不对应。
 * 这里按时间对齐：
 *   - fetchedStart：fetched 中第一根不早于本地最后一根的 bar；
 *   - localCut：local 中第一根不早于 cutTime 的 bar（找不到则追加到末尾）。
 * 调用方用 localCut 截断本地 K 线/成交量数组，再 push fetched 的尾段。
 */
export function tailMergeStart(
    local: readonly { time: unknown }[],
    fetched: readonly { time: unknown }[],
): { localCut: number; fetchedStart: number } | null {
    if (local.length === 0 || fetched.length === 0) return null;
    const lastLocalTime = Number(local[local.length - 1].time);
    const fetchedStart = fetched.findIndex((bar) => Number(bar.time) >= lastLocalTime);
    if (fetchedStart < 0) return null;
    const cutTime = Number(fetched[fetchedStart].time);
    const localCut = local.findIndex((bar) => Number(bar.time) >= cutTime);
    return { localCut: localCut < 0 ? local.length : localCut, fetchedStart };
}

/**
 * 把实时"当日"快照合并进当前周期的最后一根 bar。
 *
 * - 日线：同一天直接替换（保留原 bar 时间）；
 * - 周/月线：同一周期内保留开盘价、高低取极值、收盘取最新；
 * - 快照属于更新的周期：追加新 bar（sameBar=false）；
 * - 快照早于最后一根 bar 且不在同一周期（过期数据）：返回 null，调用方忽略。
 */
export function mergeRealtimeBar(
    last: Bar | undefined,
    realtime: Bar,
    timeframe: Timeframe,
): { bar: Bar; sameBar: boolean } | null {
    if (!last) return { bar: realtime, sameBar: false };

    if (periodKey(last.time, timeframe) !== periodKey(realtime.time, timeframe)) {
        return realtime.time > last.time ? { bar: realtime, sameBar: false } : null;
    }

    if (timeframe === "day") {
        return { bar: { ...realtime, time: last.time }, sameBar: true };
    }

    return {
        bar: {
            time: last.time,
            open: last.open,
            high: Math.max(last.high, realtime.high),
            low: Math.min(last.low, realtime.low),
            close: realtime.close,
        },
        sameBar: true,
    };
}
