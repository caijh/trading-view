"use client";

import React, { useEffect, useRef } from "react";
import {
    CandlestickSeries,
    createChart,
    createSeriesMarkers,
    HistogramSeries,
    IChartApi,
    ISeriesApi,
    ISeriesMarkersPluginApi,
    LineSeries,
    OhlcData,
    SeriesMarker,
    Time,
    UTCTimestamp
} from "lightweight-charts";
import { parse } from "date-fns";
// @ts-ignore
import enUS from 'date-fns/locale/en-US'
// @ts-ignore
import zhCN from 'date-fns/locale/zh-CN'
import toast from "react-hot-toast";

import { calculateEMA, calculateSMA } from "@/lib/indicators";
import { dayRange, isIntraday, mergeRealtimeBar, tailMergeStart, type Timeframe } from "@/lib/timeframe";

// ── 共享 OHLC 类型，含前收盘价 ───────────────────────────────────────────────
export type OHLCWithPrevClose = {
    open: number;
    high: number;
    low: number;
    close: number;
    prevClose: number; // 前一交易日收盘价，用于计算涨跌幅
};

// 查找时间正好等于 targetTime 的 K线点
const findClosestPoint = (data: OhlcData[], targetTime: number): OhlcData | null => {
    if (!data.length) return null;
    return data.find(d => d.time === targetTime) || null;
};

// 从 K 线数据中自动检测价格精度（小数位数），最少 2 位
const detectPrecision = (data: OhlcData[]): number => {
    let maxDecimals = 2;
    const sample = data.slice(-20); // 取最近 20 根即可
    for (const d of sample) {
        for (const val of [d.open, d.high, d.low, d.close]) {
            const str = val.toString();
            const dotIdx = str.indexOf('.');
            if (dotIdx >= 0) {
                maxDecimals = Math.max(maxDecimals, str.length - dotIdx - 1);
            }
        }
    }
    return maxDecimals;
};

const getTime = (symbol: string, datetime_str: string, format_str: string): UTCTimestamp => {
    let locale = enUS;
    if (symbol.endsWith('.SH') || symbol.endsWith('.SZ') || symbol.endsWith('.HK')) {
        locale = zhCN;
    }
    const time = parse(datetime_str, format_str, new Date(), { locale });
    // lightweight-charts 以 UTC 显示时间戳，而 date-fns parse 得到的是本地时间对应的 UTC ms。
    // 减去本地时区偏移，使图表显示"本地时间"而非 UTC（修复 UTC+8 少显示 8 小时的问题）。
    const offsetMs = time.getTimezoneOffset() * 60 * 1000; // UTC+8 → -480 * 60000
    return Math.floor((time.getTime() - offsetMs) / 1000) as UTCTimestamp;
};

type ParsedPriceRows = {
    bars: OhlcData[];
    volumes: { time: Time; value: number; color: string }[];
};

/** 把接口返回的 K 线行解析成图表 K 线与成交量数据。 */
const parsePriceRows = (symbol: string, rows: any[]): ParsedPriceRows => {
    const bars: OhlcData[] = rows.map((d: any) => ({
        time: getTime(symbol, String(d.time), 'yyyyMMddHHmmss'),
        open: parseFloat(d.open),
        high: parseFloat(d.high),
        low: parseFloat(d.low),
        close: parseFloat(d.close),
    }));
    const volumes = rows.map((d: any, index: number) => ({
        time: bars[index].time,
        value: parseFloat(d.volume),
        color: parseFloat(d.close) >= parseFloat(d.open) ? "#16a34a" : "#ef4444",
    }));
    return { bars, volumes };
};

// 实时价格轮询间隔（毫秒）
const REALTIME_POLL_INTERVAL = 30_000; // 30 秒
// 分钟线刷新间隔（毫秒）：整个周期重新拉取，只更新尾部 bar
const INTRADAY_POLL_INTERVAL = 60_000; // 60 秒

// Main KLineChart component
export default function KLineChart({ symbol, period = "day", onAnalysisDataAction, onCrosshairMoveAction, onLatestOHLCAction }: {
    symbol: string,
    period?: Timeframe,
    onAnalysisDataAction: (data: any) => void,
    onCrosshairMoveAction?: (data: OHLCWithPrevClose | null) => void,
    onLatestOHLCAction?: (data: OHLCWithPrevClose | null) => void
}) {
    // ── 只需一个容器、一个 chart 实例 ────────────────────────────────────────
    const chartContainerRef = useRef<HTMLDivElement | null>(null);
    const mainChartRef = useRef<IChartApi | null>(null);

    const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
    const candleSeriesMarkersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
    const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);

    const trendLinesRef = useRef<ISeriesApi<"Line">[]>([]);
    const priceLinesRef = useRef<any[]>([]);

    const eam5SeriesRef = useRef<ISeriesApi<"Line"> | undefined>(undefined);
    const sma20SeriesRef = useRef<ISeriesApi<"Line"> | undefined>(undefined);
    const sma50SeriesRef = useRef<ISeriesApi<"Line"> | undefined>(undefined);

    const klineDataRef = useRef<OhlcData[]>([]);
    // 与 klineDataRef 一一对应的成交量；周/月线合并实时 bar 时沿用原值
    const volumesRef = useRef<number[]>([]);

    // ── 价格提醒：存储需要监控的价位 ─────────────────────────────────────────
    const alertPricesRef = useRef<{
        support?: number;
        resistance?: number;
        entryPrice?: number;
        takeProfit?: number;
        stopLoss?: number;
    }>({});
    // 已触发过的提醒 key，避免同一价位反复弹 toast（symbol 切换时重置）
    const triggeredAlertsRef = useRef<Set<string>>(new Set());

    // 记录最新实时 K 线对应的前收盘价（即历史末根的 close）
    const prevCloseRef = useRef<number>(0);

    // 实时轮询的 timer ref，symbol 切换或闭市时清除
    const realtimeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

    const onCrosshairMoveRef = useRef(onCrosshairMoveAction);
    useEffect(() => { onCrosshairMoveRef.current = onCrosshairMoveAction; }, [onCrosshairMoveAction]);

    const onLatestOHLCRef = useRef(onLatestOHLCAction);
    useEffect(() => { onLatestOHLCRef.current = onLatestOHLCAction; }, [onLatestOHLCAction]);

    let locale = 'ja-JP';
    if (symbol.endsWith('.NS')) locale = 'en-US';

    // ─── 初始化图表（只执行一次）────────────────────────────────────────────
    useEffect(() => {
        if (!chartContainerRef.current) return;

        // ── 单一 chart，K线与 Volume 共享同一个视图 ──────────────────────────
        const mainChart = createChart(chartContainerRef.current, {
            width: chartContainerRef.current.clientWidth,
            height: chartContainerRef.current.clientHeight || (window.innerHeight - 200),  // 整体更高，因为 volume 合并进来了
            layout: { background: { color: "#ffffff" }, textColor: "#0f172a", attributionLogo: false },
            rightPriceScale: { borderVisible: false },
            timeScale: {
                borderVisible: false,
                timeVisible: true,  // 合并后时间轴在这里显示
            },
            crosshair: {
                mode: 1,
                vertLine: { visible: true, labelVisible: true },
                horzLine: { visible: true, labelVisible: true },
            },
        });
        mainChart.applyOptions({ localization: { locale, dateFormat: 'yyyy-MM-dd' } });
        mainChartRef.current = mainChart;

        // ── K 线系列 ──────────────────────────────────────────────────────────
        candleSeriesRef.current = mainChart.addSeries(CandlestickSeries, {
            upColor: "#16a34a",
            downColor: "#ef4444",
            borderVisible: false,
            wickUpColor: "#16a34a",
            wickDownColor: "#ef4444",
        });
        candleSeriesMarkersRef.current = createSeriesMarkers(candleSeriesRef.current, []);

        // ── Volume 系列：加到同一个 mainChart，独立 priceScaleId ──────────────
        volumeSeriesRef.current = mainChart.addSeries(HistogramSeries, {
            color: "#26a69a",
            priceFormat: { type: "volume" },
            priceScaleId: "volume",   // 独立价格轴，不与 K 线共用刻度
        });

        // Volume 价格轴的 scaleMargins：top:0.8 意味着 volume 只占底部 20%
        // K 线自然占据上方 80%，与 TradingView 默认布局一致
        mainChart.priceScale("volume").applyOptions({
            scaleMargins: {
                top: 0.8,    // ← 调节这个值可改变 volume 区域的高度比例
                bottom: 0,
            },
        });

        // ── Crosshair ─────────────────────────────────────────────────────────
        mainChart.subscribeCrosshairMove(param => {
            if (!param.point || !param.time) {
                onCrosshairMoveRef.current?.(null);
                return;
            }
            const data = klineDataRef.current;
            const idx = data.findIndex(d => d.time === param.time);
            if (idx >= 0) {
                const dataPoint = data[idx];
                const prevClose = idx > 0 ? data[idx - 1].close : dataPoint.open;
                onCrosshairMoveRef.current?.({
                    open: dataPoint.open,
                    high: dataPoint.high,
                    low: dataPoint.low,
                    close: dataPoint.close,
                    prevClose,
                });
            } else {
                onCrosshairMoveRef.current?.(null);
            }
        });

        // ── Resize ────────────────────────────────────────────────────────────
        const handleResize = () => {
            if (chartContainerRef.current) {
                mainChart.applyOptions({
                    width: chartContainerRef.current.clientWidth,
                    height: chartContainerRef.current.clientHeight,
                });
            }
        };
        window.addEventListener("resize", handleResize);

        return () => {
            window.removeEventListener("resize", handleResize);
            try {
                trendLinesRef.current.forEach(ts => { try { mainChart.removeSeries(ts); } catch { } });
                trendLinesRef.current = [];
            } catch { }
            mainChart.remove();
            mainChartRef.current = null;
        };
    }, []);

    // ─── symbol 变化时：加载历史数据 + 分析线 + 按需开启实时轮询 ────────────
    useEffect(() => {
        if (!candleSeriesRef.current || !volumeSeriesRef.current) return;

        // 每次 symbol 变化先停掉旧轮询
        if (realtimeTimerRef.current) {
            clearInterval(realtimeTimerRef.current);
            realtimeTimerRef.current = null;
        }

        // 切换 symbol 时重置价格提醒状态
        alertPricesRef.current = {};
        triggeredAlertsRef.current = new Set();

        const controller = new AbortController();
        const { signal } = controller;

        // 立即清图，避免旧图线残留
        const clearOverlays = () => {
            try {
                trendLinesRef.current.forEach(ts => { try { mainChartRef.current?.removeSeries(ts); } catch { } });
                trendLinesRef.current = [];
                priceLinesRef.current.forEach((pl: any) => { try { candleSeriesRef.current?.removePriceLine?.(pl); } catch { } });
                priceLinesRef.current = [];
                candleSeriesMarkersRef.current?.setMarkers([]);
            } catch { }
        };

        // ── 价格提醒检查：当 K 线的 [low, high] 覆盖某个价位时触发 toast ─────
        const checkPriceAlerts = (candle: OhlcData) => {
            const { low, high } = candle;
            const alerts = alertPricesRef.current;
            const triggered = triggeredAlertsRef.current;

            const check = (
                key: string,
                price: number | undefined,
                label: string,
                icon: string,
                toastStyle: { background: string; color: string; border: string }
            ) => {
                if (!price || triggered.has(key)) return;
                if (low <= price && price <= high) {
                    triggered.add(key);
                    toast(`${symbol} ${label} ${price}`, {
                        duration: 6000,
                        style: toastStyle,
                        icon,
                    });
                }
            };

            check('support',    alerts.support,    '触及支撑价',  '🟢', { background: '#f0fdf4', color: '#166534', border: '1px solid #86efac' });
            check('resistance', alerts.resistance, '触及阻力价',  '🔴', { background: '#fef2f2', color: '#991b1b', border: '1px solid #fca5a5' });
            check('entry',      alerts.entryPrice, '触及入场价',  '📍', { background: '#eff6ff', color: '#1e40af', border: '1px solid #93c5fd' });
            check('takeProfit', alerts.takeProfit, '触及止盈价',  '✅', { background: '#f0fdf4', color: '#166534', border: '1px solid #4ade80' });
            check('stopLoss',   alerts.stopLoss,   '触及止损价',  '⛔', { background: '#fff7ed', color: '#9a3412', border: '1px solid #fdba74' });
        };

        // ── 更新均线尾部：从 fromIndex 起逐点 update，不做全量 setData ─────────
        // 分钟线一次刷新可能补进多根 bar，必须把每个新点都画出来，否则中间点会停留在旧值。
        const updateIndicatorTail = (data: OhlcData[], fromIndex: number) => {
            if (data.length === 0) return;
            const start = Math.max(0, fromIndex);
            const ema5All = calculateEMA(data, 5);
            const sma20All = calculateSMA(data, 20); // 下标 i 对应 sma20All[i - 19]
            const sma50All = calculateSMA(data, 50); // 下标 i 对应 sma50All[i - 49]

            for (let i = start; i < data.length; i++) {
                if (eam5SeriesRef.current && ema5All[i]) {
                    eam5SeriesRef.current.update(ema5All[i] as any);
                }
                if (sma20SeriesRef.current && i >= 19 && sma20All[i - 19]) {
                    sma20SeriesRef.current.update(sma20All[i - 19] as any);
                }
                if (sma50SeriesRef.current && i >= 49 && sma50All[i - 49]) {
                    sma50SeriesRef.current.update(sma50All[i - 49] as any);
                }
            }
        };

        // ── 实时价格：用接口数据更新/追加最新一根日线 ──────────────────────
        const applyRealtimePrice = (priceData: any) => {
            if (!candleSeriesRef.current || !volumeSeriesRef.current) return;

            // 实时接口返回"当日"快照：日线直接替换当日 bar；周/月线并入当前周期 bar
            // （开盘保留、高低取极值、收盘取最新），跨入新周期时追加新 bar。
            const dateStr = priceData.time.split(' ')[0] + ' 09:30:00';
            const realtimeTs = getTime(symbol, dateStr, 'yyyy-MM-dd HH:mm:ss');

            const realtimeCandle = {
                time: realtimeTs as number,
                open:  parseFloat(priceData.open),
                high:  parseFloat(priceData.high),
                low:   parseFloat(priceData.low),
                close: parseFloat(priceData.close),
            };

            const data = klineDataRef.current;
            const lastBar = data[data.length - 1];
            const merged = mergeRealtimeBar(
                lastBar ? { ...lastBar, time: lastBar.time as number } : undefined,
                realtimeCandle,
                period,
            );
            if (!merged) return; // 快照早于已有最后一根 bar（过期数据），忽略

            const updatedCandle: OhlcData = { ...merged.bar, time: merged.bar.time as UTCTimestamp };
            const ts = updatedCandle.time as UTCTimestamp;

            // 周/月线：快照只有当日成交量，无法与周期内已有成交量正确累加，合并时沿用原值
            const realtimeVolume = parseFloat(priceData.volume);
            const volumes = volumesRef.current;
            const volume = merged.sameBar && period !== "day"
                ? (volumes[volumes.length - 1] ?? realtimeVolume)
                : realtimeVolume;

            candleSeriesRef.current.update(updatedCandle);
            volumeSeriesRef.current.update({
                time: ts,
                value: volume,
                color: updatedCandle.close >= updatedCandle.open ? "#16a34a" : "#ef4444",
            });

            // ── 价格提醒检测 ───────────────────────────────────────────────────
            // 用当日区间判断是否触及价位（周/月线 bar 区间过宽，会误报）
            checkPriceAlerts({ ...realtimeCandle, time: realtimeTs });

            // ── 同步更新本地缓存 ─────────────────────────────────────────────────
            if (merged.sameBar) {
                data[data.length - 1] = updatedCandle;
                volumes[volumes.length - 1] = volume;
            } else {
                data.push(updatedCandle);
                volumes.push(volume);
            }

            // ── 更新均线（只 update 最新一个点，不做全量 setData）────────────────
            // 实时点是"形成中"的 bar，仅作图表预览；服务端返回的历史序列只含已收盘
            // bar，重新加载后以服务端为准。该点不进入任何交易决策/持久化路径。
            const latestKline = klineDataRef.current;
            updateIndicatorTail(latestKline, latestKline.length - 1);

            prevCloseRef.current = latestKline.length >= 2
                ? latestKline[latestKline.length - 2].close
                : 0;

            onLatestOHLCRef.current?.({
                open: updatedCandle.open,
                high: updatedCandle.high,
                low: updatedCandle.low,
                close: updatedCandle.close,
                prevClose: prevCloseRef.current,
            });
        };

        // ── 启动实时轮询 ────────────────────────────────────────────────────
        const startRealtimePolling = () => {
            fetchRealtimePrice().then(() => {});
            realtimeTimerRef.current = setInterval(fetchRealtimePrice, REALTIME_POLL_INTERVAL);
        };

        // ── 分钟线刷新：重取整个周期，只 update 尾部 bar，保持用户缩放 ─────────
        const refreshIntradayPrices = async () => {
            if (signal.aborted) {
                if (realtimeTimerRef.current) {
                    clearInterval(realtimeTimerRef.current);
                    realtimeTimerRef.current = null;
                }
                return;
            }
            try {
                const res = await fetch(`/api/trading-data/stock/${period}/prices?code=${symbol}`, { signal });
                if (!res.ok) return;
                const json = await res.json();
                if (signal.aborted) return;
                if (json.code !== 0 || !Array.isArray(json.data) || json.data.length === 0) return;

                const { bars, volumes } = parsePriceRows(symbol, json.data);

                const data = klineDataRef.current;
                const merge = tailMergeStart(data, bars);
                if (!merge) return;

                // 从 fetched 的 fetchedStart 开始覆盖/追加；本地按时间截到 localCut，
                // 避免服务端窗口滑动时按下标截断造成丢 bar。
                for (let i = merge.fetchedStart; i < bars.length; i++) {
                    candleSeriesRef.current?.update(bars[i]);
                    volumeSeriesRef.current?.update(volumes[i]);
                }
                data.length = merge.localCut;
                data.push(...bars.slice(merge.fetchedStart));
                const vols = volumesRef.current;
                vols.length = merge.localCut;
                vols.push(...volumes.slice(merge.fetchedStart).map((v) => v.value));

                const latest = bars[bars.length - 1];
                // 本地从 localCut 起都是本次新覆盖/追加的 bar，均线逐点补齐
                updateIndicatorTail(data, merge.localCut);

                // 分钟线没有"当日快照"，仍按最后一根所在交易日的区间检查提醒
                const todayRange = dayRange(bars);
                if (todayRange) {
                    checkPriceAlerts({
                        time: latest.time,
                        open: latest.open,
                        high: todayRange.high,
                        low: todayRange.low,
                        close: latest.close,
                    });
                }

                prevCloseRef.current = bars.length >= 2 ? bars[bars.length - 2].close : 0;
                onLatestOHLCRef.current?.({
                    open: latest.open,
                    high: latest.high,
                    low: latest.low,
                    close: latest.close,
                    prevClose: prevCloseRef.current,
                });
            } catch {
                // 网络抖动静默处理
            }
        };

        const startIntradayPolling = () => {
            // 初始 K 线已由 fetchData 加载，首轮刷新交给 60 秒后的 interval
            realtimeTimerRef.current = setInterval(refreshIntradayPrices, INTRADAY_POLL_INTERVAL);
        };

        const fetchRealtimePrice = async () => {
            if (signal.aborted) {
                if (realtimeTimerRef.current) {
                    clearInterval(realtimeTimerRef.current);
                    realtimeTimerRef.current = null;
                }
                return;
            }
            try {
                const res = await fetch(`/api/trading-data/stock/price?code=${symbol}`, { signal });
                if (!res.ok) return;
                const json = await res.json();
                // 请求期间切换了 symbol/周期：丢弃迟到的响应，避免把旧周期的数据并进新图
                if (signal.aborted) return;
                if (json.code === 0 && json.data) {
                    let open = parseFloat(json.data.open)
                    if (open > 0) {
                        applyRealtimePrice(json.data);
                    }
                }
            } catch {
                // 网络抖动静默处理
            }
        };

        // ── 主流程：加载历史 K 线 ────────────────────────────────────────────
        const fetchData = async () => {
            try {
                const response = await fetch(`/api/trading-data/stock/${period}/prices?code=${symbol}`, { signal });
                if (!response.ok) {
                    toast.error(`HTTP error! status: ${response.status}`);
                    return;
                }
                const data = await response.json();

                if (data.code !== 0 || !data.data || data.data.length === 0) {
                    toast.error("No data received or API error");
                    return;
                }

                const { bars: klineData, volumes: volumeData } = parsePriceRows(symbol, data.data);

                clearOverlays();

                const precision = detectPrecision(klineData);
                const minMove = parseFloat((Math.pow(10, -precision)).toFixed(precision));
                candleSeriesRef.current?.applyOptions({
                    priceFormat: { type: 'price', precision, minMove },
                });

                candleSeriesRef.current?.setData(klineData);
                volumeSeriesRef.current?.setData(volumeData);
                klineDataRef.current = klineData;
                volumesRef.current = volumeData.map((v: { value: number }) => v.value);

                prevCloseRef.current = klineData.length >= 2
                    ? klineData[klineData.length - 2].close
                    : 0;

                // EMA5
                const eam5Data = calculateEMA(klineData, 5);
                if (!eam5SeriesRef.current) {
                    eam5SeriesRef.current = mainChartRef.current?.addSeries(LineSeries, {
                        color: "#ff6347", lineWidth: 2, lineStyle: 0, title: 'EMA5',
                    });
                }
                eam5SeriesRef.current?.setData(eam5Data);

                // SMA20
                const sma20Data = calculateSMA(klineData, 20);
                if (!sma20SeriesRef.current) {
                    sma20SeriesRef.current = mainChartRef.current?.addSeries(LineSeries, {
                        color: "#8b5cf6", lineWidth: 2, lineStyle: 0, title: "SMA20",
                    });
                }
                sma20SeriesRef.current?.setData(sma20Data);

                // SMA50
                const sma50Data = calculateSMA(klineData, 50);
                if (!sma50SeriesRef.current) {
                    sma50SeriesRef.current = mainChartRef.current?.addSeries(LineSeries, {
                        color: "#f59e0b", lineWidth: 2, lineStyle: 0, title: "SMA50",
                    });
                }
                sma50SeriesRef.current?.setData(sma50Data);

                mainChartRef.current?.timeScale().fitContent();

                const latestData = klineData[klineData.length - 1];
                onLatestOHLCRef.current?.({
                    open: latestData.open,
                    high: latestData.high,
                    low: latestData.low,
                    close: latestData.close,
                    prevClose: prevCloseRef.current,
                });

                // ── 检查市场状态，决定是否开启实时轮询 ──────────────────────
                const statusRes = await fetch(`/api/trading-data/market/status?stock_code=${symbol}`, { signal });
                if (signal.aborted) return;

                if (statusRes.ok) {
                    const statusJson = await statusRes.json();
                    if (signal.aborted) return;
                    const isOpen = statusJson.code === 0 && statusJson.data !== "MarketClosed";
                    if (isOpen) {
                        // 分钟线没有"当日快照"可合并，改为定时重取 K 线
                        if (isIntraday(period)) {
                            startIntradayPolling();
                        } else {
                            startRealtimePolling();
                        }
                    }
                }

                // ── 分析接口：画支撑/阻力/转折点 ─────────────────────────────
                const analysisRes = await fetch(
                    `/api/trading-plus/analysis/stock?period=${period}&code=${symbol}`,
                    { signal }
                );
                if (signal.aborted) return;

                const analysisJson = await analysisRes.json();

                if (analysisJson.code === 0 && analysisJson.data) {
                    const info = analysisJson.data;
                    onAnalysisDataAction(info);

                    // ── 登记所有需要监控的价位 ─────────────────────────────────
                    alertPricesRef.current = {
                        support:    info.support     ? parseFloat(info.support)                       : undefined,
                        resistance: info.resistance  ? parseFloat(info.resistance)                    : undefined,
                        entryPrice: info.strategy?.entry_price  ? parseFloat(info.strategy.entry_price)  : undefined,
                        takeProfit: info.strategy?.take_profit  ? parseFloat(info.strategy.take_profit)  : undefined,
                        stopLoss:   info.strategy?.stop_loss    ? parseFloat(info.strategy.stop_loss)    : undefined,
                    };

                    if (info.support) {
                        try {
                            const pl = candleSeriesRef.current?.createPriceLine({
                                price: info.support, color: "#22c55e",
                                lineWidth: 2, lineStyle: 2, title: "Support",
                            });
                            if (pl) priceLinesRef.current.push(pl);
                        } catch { }
                    }

                    if (info.resistance) {
                        try {
                            const pl = candleSeriesRef.current?.createPriceLine({
                                price: info.resistance, color: "#ef4444",
                                lineWidth: 2, lineStyle: 2, title: "Resistance",
                            });
                            if (pl) priceLinesRef.current.push(pl);
                        } catch { }
                    }

                    if (info.turning_up_point_1 && info.turning_up_point_2) {
                        const up2 = getTime(symbol, info.turning_up_point_1, 'yyyy-MM-dd HH:mm:ss');
                        const up1 = getTime(symbol, info.turning_up_point_2, 'yyyy-MM-dd HH:mm:ss');
                        const p1 = findClosestPoint(klineData, up1);
                        const p2 = findClosestPoint(klineData, up2);

                        if (p1 && p2 && mainChartRef.current) {
                            const idxLast = klineData.length - 1;
                            const last = klineData[idxLast];
                            const idx1 = klineData.findIndex(d => d.time === p1.time);
                            const idx2 = klineData.findIndex(d => d.time === p2.time);
                            const slope = (p2.low - p1.low) / (idx2 - idx1);
                            const intercept = p1.low - slope * idx1;

                            const upLine = mainChartRef.current.addSeries(LineSeries, { color: "#3b82f6", lineWidth: 2, lineStyle: 0 });
                            upLine.setData([{ time: p1.time, value: p1.low }, { time: p2.time, value: p2.low }]);
                            trendLinesRef.current.push(upLine);

                            const dashedLine = mainChartRef.current.addSeries(LineSeries, { color: "#3b82f6", lineWidth: 2, lineStyle: 1 });
                            dashedLine.setData([{ time: p2.time, value: p2.low }, { time: last.time, value: slope * idxLast + intercept }]);
                            trendLinesRef.current.push(dashedLine);
                        }
                    }

                    if (info.turning_down_point_1 && info.turning_down_point_2) {
                        const dn2 = getTime(symbol, info.turning_down_point_1, 'yyyy-MM-dd HH:mm:ss');
                        const dn1 = getTime(symbol, info.turning_down_point_2, 'yyyy-MM-dd HH:mm:ss');
                        const p1 = findClosestPoint(klineData, dn1);
                        const p2 = findClosestPoint(klineData, dn2);

                        if (p1 && p2 && mainChartRef.current) {
                            const idxLast = klineData.length - 1;
                            const last = klineData[idxLast];
                            const idx1 = klineData.findIndex(d => d.time === p1.time);
                            const idx2 = klineData.findIndex(d => d.time === p2.time);
                            const slope = (p2.high - p1.high) / (idx2 - idx1);
                            const intercept = p1.high - slope * idx1;

                            const downLine = mainChartRef.current.addSeries(LineSeries, { color: "#f97316", lineWidth: 2, lineStyle: 0 });
                            downLine.setData([{ time: p1.time, value: p1.high }, { time: p2.time, value: p2.high }]);
                            trendLinesRef.current.push(downLine);

                            const dashedDownLine = mainChartRef.current.addSeries(LineSeries, { color: "#f97316", lineWidth: 2, lineStyle: 1 });
                            dashedDownLine.setData([{ time: p2.time, value: p2.high }, { time: last.time, value: slope * idxLast + intercept }]);
                            trendLinesRef.current.push(dashedDownLine);
                        }
                    }

                    const markers: SeriesMarker<UTCTimestamp>[] = [];

                    if (info.turning && Array.isArray(info.turning) && info.turning.length > 1) {
                        const turningPoints = info.turning
                            .map((item: { time: string; type: number }) => {
                                const time = item.time;
                                const ts = getTime(symbol, time, 'yyyy-MM-dd HH:mm:ss');
                                const p = findClosestPoint(klineData, ts);
                                if (!p) return null;
                                return { time: p.time, value: item.type === 1 ? p.low : p.high };
                            })
                            .filter(Boolean) as { time: UTCTimestamp; value: number }[];

                        if (turningPoints.length > 1 && mainChartRef.current) {
                            const turningLine = mainChartRef.current.addSeries(LineSeries, { color: "#374151", lineWidth: 2 });
                            turningLine.setData(turningPoints);
                            trendLinesRef.current.push(turningLine);

                            const last = turningPoints[turningPoints.length - 1];
                            const prev = turningPoints[turningPoints.length - 2];
                            let markerColor = "#6b7280";
                            let markerShape: "arrowUp" | "arrowDown" | "circle" = "circle";
                            let markerPosition: "aboveBar" | "belowBar" = "aboveBar";

                            if (last.value < prev.value) {
                                markerColor = "#22c55e"; markerShape = "arrowUp"; markerPosition = "belowBar";
                            } else if (last.value > prev.value) {
                                markerColor = "#ef4444"; markerShape = "arrowDown"; markerPosition = "aboveBar";
                            }
                            markers.push({ time: last.time, position: markerPosition, color: markerColor, shape: markerShape, text: "Turning" });
                        }
                    }

                    if (info.candlestick_patterns && Array.isArray(info.candlestick_patterns)) {
                        const markerMap = new Map<UTCTimestamp, SeriesMarker<UTCTimestamp>>();
                        info.candlestick_patterns.forEach((pattern: any) => {
                            pattern.match_indexes.forEach((dateStr: string) => {
                                const d = new Date(dateStr);
                                const ts = Math.floor((d.getTime() - d.getTimezoneOffset() * 60 * 1000) / 1000) as UTCTimestamp;
                                let color = "#facc15";
                                let shape: "arrowUp" | "arrowDown" | "circle" = "circle";
                                let position: "aboveBar" | "belowBar" = "aboveBar";

                                if (info.candlestick_signal === 1) { color = "#22c55e"; shape = "arrowUp"; position = "belowBar"; }
                                else if (info.candlestick_signal === -1) { color = "#ef4444"; shape = "arrowDown"; position = "aboveBar"; }

                                if (markerMap.has(ts)) {
                                    const existing = markerMap.get(ts)!;
                                    existing.text = existing.text ? `${existing.text}, ${pattern.label}` : pattern.label;
                                } else {
                                    markerMap.set(ts, { time: ts, position, color, shape, text: pattern.label });
                                }
                            });
                        });
                        markers.push(...Array.from(markerMap.values()));
                    }
                    candleSeriesMarkersRef.current?.setMarkers(markers);
                }
            } catch (e: any) {
                if (e?.name === 'AbortError') return;
                console.error("Failed to fetch K-line or analysis data:", e);
            }
        };

        clearOverlays();
        fetchData().then();

        return () => {
            controller.abort();
            if (realtimeTimerRef.current) {
                clearInterval(realtimeTimerRef.current);
                realtimeTimerRef.current = null;
            }
        };
    }, [symbol, period]);

    // ── JSX：只需一个容器 div ────────────────────────────────────────────────
    return (
        <div className="flex flex-col w-full h-full">
            <div ref={chartContainerRef} className="w-full h-full"></div>
        </div>
    );
}
