export interface WatchlistSymbol {
    ticker: string;
    name: string;
}

/**
 * Watchlist 中固定展示的常见指数。
 *
 * 顺序即展示顺序；点击后由图表组件按 ticker 加载对应 K 线。
 * 注意：public/h5/stocklist.html 中的 INDEXES 是同一份列表，修改时请同步。
 */
export const MARKET_INDICES: WatchlistSymbol[] = [
    { ticker: "IXIC.NS", name: "纳斯达克综合指数" },
    { ticker: "NDX.NS", name: "纳斯达克100指数" },
    { ticker: "SPX.NS", name: "标普500指数" },
    { ticker: "000001.SH", name: "上证指数" },
    { ticker: "000016.SH", name: "上证50" },
    { ticker: "000300.SH", name: "沪深300" },
    { ticker: "000905.SH", name: "中证500" },
    { ticker: "HSI.HK", name: "恒生指数" },
];
