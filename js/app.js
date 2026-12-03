/**
 * FubonE01 期貨下午盤（夜盤）雲端 Supabase 即時監控前端腳本
 * 支援：
 * 1. 直接透過 fetch() 呼叫雲端 Supabase PostgREST 唯讀 API（支援 IIS 與單獨雙擊 file:// 開啟）
 * 2. 繪製口差、成交筆差、散戶三張雙軸冰火圖，並於 00:00 繪製跨日參考虛線
 * 3. 固定時間軸 15:00 ~ 次日 05:01（共 842 格），確保 00:00 跨日連續不斷裂
 * 4. 每 60 秒背景自動更新、歷史分鐘滑桿回放與日間／夜間模式切換（預設日間模式）
 */
(function () {
	"use strict";

	const THEME_STORAGE_KEY = "fdde_night_sb_theme";
	const SYMBOL_STORAGE_KEY = "fdde_night_sb_symbol";
	const DEFAULT_SYMBOL = "FITXN*1";
	const REFRESH_INTERVAL_SEC = 60;
	const SLIDER_DEBOUNCE_MS = 60;

	// 下午盤固定時間軸：15:00 (offset 0) ~ 次日 05:01 (offset 841)，共 842 格
	const SESSION_BASE_HOUR = 15;
	const NIGHT_MAX_OFFSET = 14 * 60 + 1; // 841
	const MIDNIGHT_OFFSET = 9 * 60; // 540 -> 00:00

	const SYMBOL_LABELS = {
		"FITXN*1": "台指期",
		"FIMTXN*1": "小型台指",
		"FITMN*1": "微型台指"
	};

	const CHART_DEFS = [
		{
			domId: "chartVolumeDiff",
			barField: "volumeDiff",
			barName: "口差",
			titleSuffix: "口差",
			isPrimaryHighlight: true
		},
		{
			domId: "chartTickDiff",
			barField: "tickDiff",
			barName: "成交筆差",
			titleSuffix: "筆差",
			isPrimaryHighlight: false
		},
		{
			domId: "chartRetailDiff",
			barField: "retailDiff",
			barName: "散戶",
			titleSuffix: "散戶",
			isPrimaryHighlight: false
		}
	];

	const state = {
		theme: "light",
		selectedSymbol: DEFAULT_SYMBOL,
		selectedDate: "",
		availableDates: [],
		mode: "live", // "live" | "history"
		replayItems: [],
		replayKey: null,
		countdown: REFRESH_INTERVAL_SEC,
		isPointerOnSlider: false,
		isDraggingSlider: false,
		sliderTimerId: null,
		tickTimerId: null,
		requestSeq: 0,
		lastPayload: null,
		charts: {}
	};

	const els = {};

	/** 初始化 DOM 元素參照 */
	function initElements() {
		els.modeBadge = document.getElementById("modeBadge");
		els.statusBadge = document.getElementById("statusBadge");
		els.symbolBtns = document.querySelectorAll(".symbol-btn");
		els.tradeDateSelect = document.getElementById("tradeDateSelect");
		els.tradeDateInput = document.getElementById("tradeDateInput");
		els.countdownText = document.getElementById("countdownText");
		els.backToLiveBtn = document.getElementById("backToLiveBtn");
		els.refreshBtn = document.getElementById("refreshBtn");
		els.themeToggleBtn = document.getElementById("themeToggleBtn");
		els.replayBar = document.getElementById("replayBar");
		els.replayStartTime = document.getElementById("replayStartTime");
		els.replayEndTime = document.getElementById("replayEndTime");
		els.replayCurrentTime = document.getElementById("replayCurrentTime");
		els.timeSlider = document.getElementById("timeSlider");
		els.errorBanner = document.getElementById("errorBanner");
		els.kpiPriceLabel = document.getElementById("kpiPriceLabel");
		els.kpiTxPrice = document.getElementById("kpiTxPrice");
		els.kpiTxDiff = document.getElementById("kpiTxDiff");
		els.kpiVolumeDiff = document.getElementById("kpiVolumeDiff");
		els.kpiLatestTime = document.getElementById("kpiLatestTime");
		els.kpiTickDiff = document.getElementById("kpiTickDiff");
		els.kpiRecordCount = document.getElementById("kpiRecordCount");
		els.kpiRetailDiff = document.getElementById("kpiRetailDiff");
		els.kpiSessionRange = document.getElementById("kpiSessionRange");
	}

	/** 顯示或隱藏頂部錯誤提示橫幅 */
	function showError(message) {
		if (!message) {
			els.errorBanner.hidden = true;
			els.errorBanner.textContent = "";
			return;
		}
		els.errorBanner.hidden = false;
		els.errorBanner.textContent = message;
	}

	/** 取得目前主題對應的 ECharts 色彩方案 */
	function getThemePalette(theme, isPrimaryHighlight) {
		if (theme === "light") {
			return {
				backgroundColor: "#ffffff",
				titleColor: isPrimaryHighlight ? "#dc2626" : "#334155",
				axisLabelColor: "#334155",
				axisLineColor: "#94a3b8",
				gridLineColor: "#e2e8f0",
				txLineColor: "#1d4ed8",
				preCloseColor: "#334155",
				midnightLineColor: "#7c3aed",
				txMaxLabelColor: "#dc2626",
				txMinLabelColor: "#059669",
				barPosColor: "#ef4444",
				barNegColor: "#10b981",
				barMaxLabelColor: "#b91c1c",
				barMinLabelColor: "#047857",
				tooltipBg: "rgba(255, 255, 255, 0.96)",
				tooltipBorder: "#cbd5e1",
				tooltipText: "#0f172a"
			};
		}

		return {
			backgroundColor: "#000000",
			titleColor: isPrimaryHighlight ? "#ff4d4f" : "#cbd5e1",
			axisLabelColor: "#ffffff",
			axisLineColor: "#52525b",
			gridLineColor: "#2e2e36",
			txLineColor: "#ffff00",
			preCloseColor: "#ffffff",
			midnightLineColor: "#38bdf8",
			txMaxLabelColor: "#ffffff",
			txMinLabelColor: "#ffffff",
			barPosColor: "#ff0000",
			barNegColor: "#00b050",
			barMaxLabelColor: "#ff4d4f",
			barMinLabelColor: "#00ff6a",
			tooltipBg: "rgba(18, 22, 30, 0.94)",
			tooltipBorder: "#3f3f46",
			tooltipText: "#f8fafc"
		};
	}

	/** 套用日間或夜間模式並更新 meta color-scheme、圖示與 localStorage */
	function applyTheme(theme, persist) {
		const validTheme = theme === "dark" ? "dark" : "light";
		state.theme = validTheme;
		document.documentElement.setAttribute("data-theme", validTheme);

		const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
		if (colorSchemeMeta) {
			colorSchemeMeta.setAttribute("content", validTheme);
		}

		if (els.themeToggleBtn) {
			const nextLabel = validTheme === "light" ? "切換夜間模式" : "切換日間模式";
			els.themeToggleBtn.setAttribute("aria-label", nextLabel);
			els.themeToggleBtn.setAttribute("title", nextLabel);
		}

		if (persist) {
			try {
				localStorage.setItem(THEME_STORAGE_KEY, validTheme);
			} catch (err) {
				console.warn("無法寫入 localStorage 主題設定：", err);
			}
		}

		if (state.lastPayload) {
			renderCurrentView(false);
		}
	}

	/** 讀取 localStorage 保存的主題；初次載入一律預設日間模式 */
	function loadSavedTheme() {
		try {
			const saved = localStorage.getItem(THEME_STORAGE_KEY);
			if (saved === "dark" || saved === "light") {
				return saved;
			}
		} catch (err) {
			console.warn("無法讀取 localStorage 主題設定：", err);
		}
		return "light";
	}

	/** 讀取 localStorage 保存的商品代碼，預設 FITXN*1 */
	function loadSavedSymbol() {
		try {
			const saved = localStorage.getItem(SYMBOL_STORAGE_KEY);
			if (saved && SYMBOL_LABELS[saved]) {
				return saved;
			}
		} catch (err) {
			console.warn("無法讀取 localStorage 商品設定：", err);
		}
		return DEFAULT_SYMBOL;
	}

	/** 設定目前選中商品並更新按鈕樣式 */
	function applySymbolSelection(symbol, persist) {
		const validSymbol = SYMBOL_LABELS[symbol] ? symbol : DEFAULT_SYMBOL;
		state.selectedSymbol = validSymbol;
		const symbolName = SYMBOL_LABELS[validSymbol];

		if (els.kpiPriceLabel) {
			els.kpiPriceLabel.textContent = symbolName + "近月";
		}

		if (els.symbolBtns) {
			els.symbolBtns.forEach(function (btn) {
				if (btn.getAttribute("data-symbol") === validSymbol) {
					btn.classList.add("active");
				} else {
					btn.classList.remove("active");
				}
			});
		}

		if (persist) {
			try {
				localStorage.setItem(SYMBOL_STORAGE_KEY, validSymbol);
			} catch (err) {
				console.warn("無法寫入 localStorage 商品設定：", err);
			}
		}
	}

	/** 取得 Date 物件對應之 yyyy-MM-dd 字串 */
	function formatDateIso(dateObj) {
		const yyyy = dateObj.getFullYear();
		const mm = String(dateObj.getMonth() + 1).padStart(2, "0");
		const dd = String(dateObj.getDate()).padStart(2, "0");
		return yyyy + "-" + mm + "-" + dd;
	}

	/** 將場次開盤日加 1 天取得次日 yyyy-MM-dd */
	function addOneDayIso(isoDate) {
		if (!isoDate || isoDate.length < 10) {
			return "";
		}
		const parts = isoDate.split("-");
		const dtObj = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
		dtObj.setDate(dtObj.getDate() + 1);
		return formatDateIso(dtObj);
	}

	/** 依目前時間計算預設下午盤場次開盤日（00:00 ~ 05:30 預設查昨日開盤場次） */
	function getDefaultSessionDate() {
		const now = new Date();
		const mins = now.getHours() * 60 + now.getMinutes();
		if (mins <= 5 * 60 + 30) {
			now.setDate(now.getDate() - 1);
		}
		return formatDateIso(now);
	}

	/** 取得目前本地時間字串（yyyy-MM-dd HH:mm:ss） */
	function formatNowTimeString() {
		const now = new Date();
		const yyyy = now.getFullYear();
		const mm = String(now.getMonth() + 1).padStart(2, "0");
		const dd = String(now.getDate()).padStart(2, "0");
		const hh = String(now.getHours()).padStart(2, "0");
		const mi = String(now.getMinutes()).padStart(2, "0");
		const ss = String(now.getSeconds()).padStart(2, "0");
		return yyyy + "-" + mm + "-" + dd + " " + hh + ":" + mi + ":" + ss;
	}

	/** 格式化數字（千分位） */
	function formatNumber(val, decimals) {
		if (val === null || val === undefined || isNaN(val)) {
			return "--";
		}
		return Number(val).toLocaleString("zh-TW", {
			minimumFractionDigits: decimals,
			maximumFractionDigits: decimals
		});
	}

	/** 套用正負紅綠色彩類別至 KPI 元素 */
	function setSignedClass(el, val) {
		el.classList.remove("val-up", "val-down");
		if (val === null || val === undefined || isNaN(val)) {
			return;
		}
		if (Number(val) > 0) {
			el.classList.add("val-up");
		} else if (Number(val) < 0) {
			el.classList.add("val-down");
		}
	}

	/** 將場次偏移分鐘數（0 = 15:00, 540 = 次日 00:00, 841 = 次日 05:01）轉為 HH:mm */
	function formatOffsetToHhmm(offsetMin) {
		const totalMinutes = (SESSION_BASE_HOUR * 60 + offsetMin) % 1440;
		const hh = String(Math.floor(totalMinutes / 60)).padStart(2, "0");
		const mm = String(totalMinutes % 60).padStart(2, "0");
		return hh + ":" + mm;
	}

	/** 產生固定 15:00 ~ 次日 05:01（共 842 格）的時間槽位標籤 */
	function buildNightSlotLabels() {
		const slots = [];
		for (let offset = 0; offset <= NIGHT_MAX_OFFSET; offset += 1) {
			slots.push(formatOffsetToHhmm(offset));
		}
		return slots;
	}

	/** 將 HH:mm 轉為自 00:00 起的分鐘數 */
	function parseTimeToMinutes(hhmm) {
		if (!hhmm || typeof hhmm !== "string") {
			return null;
		}
		const parts = hhmm.split(":");
		if (parts.length < 2) {
			return null;
		}
		const h = Number(parts[0]);
		const m = Number(parts[1]);
		if (isNaN(h) || isNaN(m)) {
			return null;
		}
		return h * 60 + m;
	}

	/** 取得紀錄對應之場次分鐘偏移量 */
	function getRecordOffsetMin(rec) {
		if (!rec) {
			return null;
		}
		if (
			rec.sessionOffsetMin !== null &&
			rec.sessionOffsetMin !== undefined &&
			!isNaN(Number(rec.sessionOffsetMin))
		) {
			return Number(rec.sessionOffsetMin);
		}
		const mins = parseTimeToMinutes(rec.time);
		if (mins === null) {
			return null;
		}
		return mins >= SESSION_BASE_HOUR * 60
			? mins - SESSION_BASE_HOUR * 60
			: mins + (24 - SESSION_BASE_HOUR) * 60;
	}

	/** 判斷紀錄是否具備有效核心數值 */
	function hasRecordPayloadValue(rec) {
		if (!rec) {
			return false;
		}
		return (
			(rec.txNearMonth !== null && rec.txNearMonth !== undefined) ||
			(rec.volumeDiff !== null && rec.volumeDiff !== undefined) ||
			(rec.tickDiff !== null && rec.tickDiff !== undefined) ||
			(rec.retailDiff !== null && rec.retailDiff !== undefined)
		);
	}

	/** 建立與時間軸對齊的插槽陣列（842 格，遇斷線缺漏保留 null 不跨空連線） */
	function alignNightRecordsToTimeline(records) {
		const slotLabels = buildNightSlotLabels();
		const slotMap = {};

		(records || []).forEach(function (rec) {
			const offset = getRecordOffsetMin(rec);
			if (offset === null || offset < 0 || offset > NIGHT_MAX_OFFSET) {
				return;
			}
			const existing = slotMap[offset];
			if (!existing || hasRecordPayloadValue(rec)) {
				slotMap[offset] = rec;
			}
		});

		const aligned = [];
		for (let offset = 0; offset <= NIGHT_MAX_OFFSET; offset += 1) {
			aligned.push({
				offset: offset,
				time: slotLabels[offset],
				isNextDay: offset >= MIDNIGHT_OFFSET,
				record: slotMap[offset] || null
			});
		}
		return aligned;
	}

	/** 為前後皆為 null 的孤立單點補上圓點標記，避免斷線期間單點隱形 */
	function decorateIsolatedPoints(rawValues) {
		return rawValues.map(function (v, idx) {
			if (v === null || v === undefined) {
				return null;
			}
			const prevNull = idx === 0 || rawValues[idx - 1] === null || rawValues[idx - 1] === undefined;
			const nextNull =
				idx === rawValues.length - 1 ||
				rawValues[idx + 1] === null ||
				rawValues[idx + 1] === undefined;
			if (prevNull && nextNull) {
				return {
					value: v,
					showSymbol: true,
					symbol: "circle",
					symbolSize: 6
				};
			}
			return v;
		});
	}

	/** 依目前即時／回放模式產生時間切片後的商品資料 */
	function buildViewPayload() {
		if (!state.lastPayload) {
			return {
				sessionDate: state.selectedDate,
				nextDate: addOneDayIso(state.selectedDate),
				symbol: state.selectedSymbol,
				symbolName: SYMBOL_LABELS[state.selectedSymbol] || state.selectedSymbol,
				txPreClose: null,
				count: 0,
				records: []
			};
		}
		const payload = state.lastPayload;
		if (state.mode !== "history" || !state.replayKey) {
			return payload;
		}
		const records = payload.records || [];
		let lastIdx = -1;
		for (let i = records.length - 1; i >= 0; i -= 1) {
			const recKey = records[i].fullTime || records[i].time;
			if (recKey === state.replayKey) {
				lastIdx = i;
				break;
			}
		}
		if (lastIdx < 0) {
			return payload;
		}
		const sliced = records.slice(0, lastIdx + 1);
		return Object.assign({}, payload, {
			records: sliced,
			count: sliced.length
		});
	}

	/** 找出最後一筆非空欄位值 */
	function findLatestValidRecord(records) {
		if (!records || records.length === 0) {
			return null;
		}
		for (let i = records.length - 1; i >= 0; i -= 1) {
			if (hasRecordPayloadValue(records[i])) {
				return records[i];
			}
		}
		return records[records.length - 1];
	}

	/** 格式化跨日顯示標籤 */
	function formatDisplayClock(rec) {
		if (!rec) {
			return "--";
		}
		const prefix = rec.isNextDay ? "次日 " : "";
		return prefix + (rec.time || "--");
	}

	/** 更新頂部 KPI 數據摘要列 */
	function updateKpiStrip(payload) {
		const records = payload.records || [];
		const latest = findLatestValidRecord(records);
		const preClose = payload.txPreClose;
		const symbolName = payload.symbolName || SYMBOL_LABELS[state.selectedSymbol] || "台指期";

		els.kpiPriceLabel.textContent = symbolName + "近月";
		els.kpiRecordCount.textContent = "總筆數：" + (payload.count || 0);
		if (payload.sessionDate) {
			const nextLabel = payload.nextDate ? payload.nextDate.slice(5) : "次日";
			els.kpiSessionRange.textContent =
				"場次：" + payload.sessionDate.slice(5) + " 15:01 ~ " + nextLabel + " 05:01";
		}

		if (!latest) {
			els.kpiTxPrice.textContent = "--";
			els.kpiTxDiff.textContent =
				preClose !== null && preClose !== undefined ? "昨收：" + formatNumber(preClose, 0) : "昨收：--";
			els.kpiVolumeDiff.textContent = "--";
			els.kpiTickDiff.textContent = "--";
			els.kpiRetailDiff.textContent = "--";
			els.kpiLatestTime.textContent = "時間：無資料";
			setSignedClass(els.kpiTxPrice, null);
			setSignedClass(els.kpiVolumeDiff, null);
			setSignedClass(els.kpiTickDiff, null);
			setSignedClass(els.kpiRetailDiff, null);
			return;
		}

		els.kpiTxPrice.textContent = formatNumber(latest.txNearMonth, 0);
		if (latest.txNearMonth !== null && latest.txNearMonth !== undefined && preClose !== null && preClose !== undefined) {
			const delta = Number(latest.txNearMonth) - Number(preClose);
			const sign = delta > 0 ? "+" : "";
			els.kpiTxDiff.textContent =
				"昨收 " + formatNumber(preClose, 0) + "（" + sign + formatNumber(delta, 0) + "）";
			setSignedClass(els.kpiTxPrice, delta);
		} else {
			els.kpiTxDiff.textContent =
				preClose !== null && preClose !== undefined ? "昨收：" + formatNumber(preClose, 0) : "昨收：--";
			setSignedClass(els.kpiTxPrice, null);
		}

		els.kpiVolumeDiff.textContent = formatNumber(latest.volumeDiff, 0);
		setSignedClass(els.kpiVolumeDiff, latest.volumeDiff);
		const timePrefix = state.mode === "history" ? "回放：" : "最新：";
		els.kpiLatestTime.textContent = timePrefix + (latest.fullTime || formatDisplayClock(latest));

		els.kpiTickDiff.textContent = formatNumber(latest.tickDiff, 0);
		setSignedClass(els.kpiTickDiff, latest.tickDiff);

		els.kpiRetailDiff.textContent = formatNumber(latest.retailDiff, 0);
		setSignedClass(els.kpiRetailDiff, latest.retailDiff);
	}

	/** 建立單張下午盤 ECharts 雙軸冰火圖設定 */
	function buildNightChartOption(def, payload, disableAnimation) {
		const palette = getThemePalette(state.theme, def.isPrimaryHighlight);
		const records = payload.records || [];
		const displayDate = (payload.sessionDate || "").replace(/-/g, "/");
		const symbolName = payload.symbolName || SYMBOL_LABELS[state.selectedSymbol] || "台指期";

		const aligned = alignNightRecordsToTimeline(records);
		const xTimes = aligned.map(function (slot) { return slot.time; });
		const rawTxValues = aligned.map(function (slot) {
			return slot.record ? slot.record.txNearMonth : null;
		});
		const barSeriesData = aligned.map(function (slot) {
			return slot.record ? slot.record[def.barField] : null;
		});
		const txSeriesData = decorateIsolatedPoints(rawTxValues);
		const hasAnyData = records.length > 0;

		const hasPreClose =
			payload.txPreClose !== null &&
			payload.txPreClose !== undefined &&
			!isNaN(Number(payload.txPreClose));
		const preCloseVal = hasPreClose ? Number(payload.txPreClose) : null;

		const leftValues = [];
		rawTxValues.forEach(function (v) {
			if (v !== null && v !== undefined && !isNaN(Number(v))) {
				leftValues.push(Number(v));
			}
		});
		if (preCloseVal !== null) {
			leftValues.push(preCloseVal);
		}

		const leftYAxisConfig = {
			type: "value",
			position: "left",
			axisLine: { show: false },
			axisTick: { show: false },
			axisLabel: { color: palette.axisLabelColor, fontSize: 11 },
			splitLine: { show: true, lineStyle: { color: palette.gridLineColor, width: 1 } }
		};
		if (leftValues.length > 0) {
			const dataMin = Math.min.apply(null, leftValues);
			const dataMax = Math.max.apply(null, leftValues);
			const span = Math.max(dataMax - dataMin, 50);
			const pad = Math.ceil(span * 0.08);
			leftYAxisConfig.min = Math.floor((dataMin - pad) / 50) * 50;
			leftYAxisConfig.max = Math.ceil((dataMax + pad) / 50) * 50;
		} else {
			leftYAxisConfig.scale = true;
		}

		const markLineData = [
			{
				xAxis: MIDNIGHT_OFFSET,
				lineStyle: {
					color: palette.midnightLineColor,
					width: 1.5,
					type: "dashed"
				},
				label: {
					show: true,
					position: "insideStartTop",
					formatter: "次日 00:00",
					color: palette.midnightLineColor,
					fontSize: 11,
					fontWeight: "bold"
				}
			}
		];

		if (preCloseVal !== null) {
			markLineData.push({
				yAxis: preCloseVal,
				lineStyle: {
					color: palette.preCloseColor,
					width: 2,
					type: "solid"
				},
				label: {
					show: true,
					position: "insideEndTop",
					formatter: "昨收 " + formatNumber(preCloseVal, 0),
					color: palette.preCloseColor,
					fontWeight: "bold",
					fontSize: 11
				}
			});
		}

		return {
			backgroundColor: palette.backgroundColor,
			animationDuration: disableAnimation ? 0 : 300,
			title: {
				text: displayDate + " 下午盤 " + symbolName + " " + def.titleSuffix,
				left: "center",
				top: 8,
				textStyle: {
					color: palette.titleColor,
					fontSize: 16,
					fontWeight: "bold"
				}
			},
			graphic: !hasAnyData
				? [
					{
						type: "text",
						left: "center",
						top: "middle",
						style: {
							text: "目前尚無 " + symbolName + " 雲端下午盤紀錄",
							fill: palette.axisLabelColor,
							fontSize: 14,
							opacity: 0.65
						}
					}
				]
				: [],
			tooltip: {
				trigger: "axis",
				axisPointer: { type: "cross" },
				backgroundColor: palette.tooltipBg,
				borderColor: palette.tooltipBorder,
				textStyle: { color: palette.tooltipText, fontSize: 12 },
				formatter: function (params) {
					if (!params || params.length === 0) {
						return "";
					}
					const dataIdx = params[0].dataIndex;
					const slot = aligned[dataIdx];
					const header = slot && slot.record && slot.record.fullTime
						? slot.record.fullTime + (slot.isNextDay ? " (次日)" : "")
						: (slot && slot.isNextDay ? "次日 " : "") + (params[0].axisValue || "--");

					const lines = ["<div style='font-weight:bold;margin-bottom:4px'>" + header + "</div>"];
					let hasValueInSlot = false;
					params.forEach(function (p) {
						const rawVal = p.data && typeof p.data === "object" ? p.data.value : p.value;
						if (rawVal !== null && rawVal !== undefined && rawVal !== "") {
							hasValueInSlot = true;
							lines.push(p.marker + p.seriesName + "：" + formatNumber(rawVal, 0));
						}
					});
					if (!hasValueInSlot) {
						lines.push("<span style='opacity:0.75'>無資料（尚未開盤或無報價）</span>");
					}
					return lines.join("<br/>");
				}
			},
			legend: { show: false },
			grid: {
				left: 66,
				right: 66,
				top: 56,
				bottom: 36,
				containLabel: false
			},
			xAxis: [
				{
					type: "category",
					data: xTimes,
					boundaryGap: true,
					axisLine: { lineStyle: { color: palette.axisLineColor } },
					axisTick: { show: false },
					axisLabel: {
						color: palette.axisLabelColor,
						fontSize: 11,
						interval: function (index, value) {
							return value !== "" && (index % 60 === 0 || index === NIGHT_MAX_OFFSET);
						}
					},
					splitLine: { show: false }
				}
			],
			yAxis: [
				leftYAxisConfig,
				{
					type: "value",
					position: "right",
					axisLine: { show: true, lineStyle: { color: palette.axisLineColor } },
					axisTick: { show: true, inside: false },
					axisLabel: { color: palette.axisLabelColor, fontSize: 11 },
					splitLine: { show: false }
				}
			],
			series: [
				{
					name: def.barName,
					type: "bar",
					yAxisIndex: 1,
					data: barSeriesData,
					barMaxWidth: 5,
					itemStyle: {
						color: function (params) {
							const v = params.value;
							if (v === null || v === undefined) {
								return "transparent";
							}
							return Number(v) >= 0 ? palette.barPosColor : palette.barNegColor;
						}
					},
					markPoint: {
						symbolSize: 38,
						data: [
							{
								type: "max",
								name: def.barName + "最高",
								symbol: "triangle",
								symbolSize: 11,
								itemStyle: { color: "#ff0000" },
								label: {
									show: true,
									position: "top",
									color: palette.barMaxLabelColor,
									fontWeight: "bold",
									fontSize: 11,
									formatter: "{c}"
								}
							},
							{
								type: "min",
								name: def.barName + "最低",
								symbol: "diamond",
								symbolSize: 11,
								itemStyle: { color: "#00b050" },
								label: {
									show: true,
									position: "bottom",
									color: palette.barMinLabelColor,
									fontWeight: "bold",
									fontSize: 11,
									formatter: "{c}"
								}
							}
						]
					},
					z: 2
				},
				{
					name: symbolName + "近月",
					type: "line",
					yAxisIndex: 0,
					data: txSeriesData,
					showSymbol: false,
					connectNulls: false,
					smooth: false,
					lineStyle: { color: palette.txLineColor, width: 2.2 },
					itemStyle: { color: palette.txLineColor },
					markPoint: {
						data: [
							{
								type: "max",
								name: symbolName + "最高",
								symbol: "circle",
								symbolSize: 10,
								itemStyle: { color: "#ff0000" },
								label: {
									show: true,
									position: "top",
									color: palette.txMaxLabelColor,
									fontWeight: "bold",
									fontSize: 11,
									formatter: "{c}"
								}
							},
							{
								type: "min",
								name: symbolName + "最低",
								symbol: "circle",
								symbolSize: 10,
								itemStyle: { color: "#22c55e" },
								label: {
									show: true,
									position: "bottom",
									color: palette.txMinLabelColor,
									fontWeight: "bold",
									fontSize: 11,
									formatter: "{c}"
								}
							}
						]
					},
					markLine: {
						symbol: ["none", "none"],
						silent: true,
						data: markLineData
					},
					z: 4
				}
			]
		};
	}

	/** 渲染全部 3 張下午盤 ECharts 圖表 */
	function renderAllCharts(payload, disableAnimation) {
		CHART_DEFS.forEach(function (def) {
			const chart = state.charts[def.domId];
			if (!chart) {
				return;
			}
			chart.setOption(buildNightChartOption(def, payload, disableAnimation), true);
		});
	}

	/** 同步日期下拉選單與日期輸入框 */
	function syncDateControls(availableDates, currentDate) {
		const dates = Array.isArray(availableDates) ? availableDates.slice() : [];
		if (currentDate && dates.indexOf(currentDate) === -1) {
			dates.unshift(currentDate);
		}
		if (dates.length === 0) {
			dates.push(getDefaultSessionDate());
		}

		els.tradeDateSelect.innerHTML = "";
		dates.forEach(function (d) {
			const opt = document.createElement("option");
			opt.value = d;
			opt.textContent = d;
			if (d === currentDate) {
				opt.selected = true;
			}
			els.tradeDateSelect.appendChild(opt);
		});

		els.tradeDateInput.value = currentDate;
		state.selectedDate = currentDate;
	}

	/** 從紀錄清單萃取回放節點 */
	function extractReplayItems(records) {
		const seen = new Set();
		const items = [];
		(records || []).forEach(function (rec) {
			if (!rec) {
				return;
			}
			const key = rec.fullTime || rec.time;
			if (!key || seen.has(key)) {
				return;
			}
			seen.add(key);
			items.push({
				key: key,
				label: formatDisplayClock(rec)
			});
		});
		return items;
	}

	/** 同步歷史回放滑桿範圍與當前時間顯示 */
	function syncSliderUi(records, targetKey) {
		state.replayItems = extractReplayItems(records);
		const count = state.replayItems.length;

		if (!els.timeSlider) {
			return;
		}

		if (count === 0) {
			els.timeSlider.disabled = true;
			els.timeSlider.min = "0";
			els.timeSlider.max = "0";
			els.timeSlider.value = "0";
			els.timeSlider.setAttribute("aria-valuetext", "--:--");
			els.replayStartTime.textContent = "--:--";
			els.replayEndTime.textContent = "--:--";
			els.replayCurrentTime.textContent = "--:--";
			return;
		}

		els.timeSlider.disabled = false;
		els.timeSlider.min = "0";
		els.timeSlider.max = String(count - 1);
		els.replayStartTime.textContent = state.replayItems[0].label;
		els.replayEndTime.textContent = state.replayItems[count - 1].label;

		let activeIdx = count - 1;
		if (state.mode === "history" && targetKey) {
			const foundIdx = state.replayItems.findIndex(function (item) {
				return item.key === targetKey;
			});
			if (foundIdx >= 0) {
				activeIdx = foundIdx;
			} else {
				state.mode = "live";
				state.replayKey = null;
			}
		}

		const activeItem = state.replayItems[activeIdx];
		els.timeSlider.value = String(activeIdx);
		els.timeSlider.setAttribute("aria-valuetext", activeItem.label);
		els.replayCurrentTime.textContent = activeItem.label;
	}

	/** 更新模式徽章、回到即時按鈕與倒數提示文字 */
	function updateModeAndCountdownUi() {
		const isHistory = state.mode === "history";

		if (els.modeBadge) {
			if (isHistory) {
				const found = state.replayItems.find(function (i) { return i.key === state.replayKey; });
				els.modeBadge.textContent = "歷史 " + (found ? found.label : "--:--");
			} else {
				els.modeBadge.textContent = "即時";
			}
			els.modeBadge.className = "mode-badge " + (isHistory ? "history" : "live");
		}

		if (els.backToLiveBtn) {
			els.backToLiveBtn.hidden = !isHistory;
		}

		if (els.countdownText) {
			if (isHistory) {
				if (state.isPointerOnSlider || state.isDraggingSlider) {
					els.countdownText.textContent = "回放操作中（放開後倒數）";
				} else {
					els.countdownText.textContent = "歷史回放：" + state.countdown + " 秒後回即時";
				}
			} else {
				els.countdownText.textContent = state.countdown + " 秒後更新";
			}
		}
	}

	/** 依目前模式重繪 KPI 與三張圖表 */
	function renderCurrentView(disableAnimation) {
		const viewPayload = buildViewPayload();
		updateKpiStrip(viewPayload);
		renderAllCharts(viewPayload, disableAnimation);
	}

	/** 結束歷史回放並回到即時模式 */
	function returnToLiveMode(shouldFetch) {
		if (state.sliderTimerId !== null) {
			window.clearTimeout(state.sliderTimerId);
			state.sliderTimerId = null;
		}
		state.mode = "live";
		state.replayKey = null;
		state.countdown = REFRESH_INTERVAL_SEC;

		if (shouldFetch) {
			fetchSupabaseRecords(state.selectedDate, state.selectedSymbol, { resetToLive: true, explicitDate: true });
			return;
		}

		if (state.lastPayload) {
			syncSliderUi(state.lastPayload.records || [], null);
			renderCurrentView(false);
		}
		updateModeAndCountdownUi();
	}

	/** 處理回放滑桿拖曳與放開 */
	function handleSliderSelection(immediate) {
		if (state.replayItems.length === 0 || !els.timeSlider) {
			return;
		}

		const idx = Math.max(0, Math.min(state.replayItems.length - 1, Number(els.timeSlider.value)));
		const selectedItem = state.replayItems[idx];
		els.replayCurrentTime.textContent = selectedItem.label;
		els.timeSlider.setAttribute("aria-valuetext", selectedItem.label);

		if (state.sliderTimerId !== null) {
			window.clearTimeout(state.sliderTimerId);
			state.sliderTimerId = null;
		}

		const isLatestSlot = idx === state.replayItems.length - 1;
		const applySelection = function () {
			if (isLatestSlot) {
				returnToLiveMode(true);
				return;
			}
			state.mode = "history";
			state.replayKey = selectedItem.key;
			state.countdown = REFRESH_INTERVAL_SEC;
			renderCurrentView(true);
			updateModeAndCountdownUi();
		};

		if (immediate) {
			applySelection();
		} else {
			state.sliderTimerId = window.setTimeout(applySelection, SLIDER_DEBOUNCE_MS);
		}
	}

	/** 啟動每秒倒數計時器（每 60 秒自動輪詢 Supabase） */
	function startCountdownTicker() {
		if (state.tickTimerId !== null) {
			window.clearInterval(state.tickTimerId);
		}
		state.tickTimerId = window.setInterval(function () {
			if (state.mode === "history" && (state.isPointerOnSlider || state.isDraggingSlider)) {
				updateModeAndCountdownUi();
				return;
			}

			state.countdown -= 1;
			if (state.countdown <= 0) {
				state.countdown = REFRESH_INTERVAL_SEC;
				if (state.mode === "history") {
					returnToLiveMode(true);
				} else {
					fetchSupabaseRecords(state.selectedDate, state.selectedSymbol, { explicitDate: true });
				}
				return;
			}
			updateModeAndCountdownUi();
		}, 1000);
	}

	/** 組裝 Supabase PostgREST 唯讀查詢標頭（同時相容新版 sb_publishable_ 與舊版 eyJ） */
	function buildSupabaseHeaders(anonKey) {
		const headers = {
			apikey: anonKey,
			Accept: "application/json"
		};
		if (anonKey.startsWith("eyJ")) {
			headers.Authorization = "Bearer " + anonKey;
		}
		return headers;
	}

	/** 解析 Supabase REST API 錯誤訊息 */
	async function parseSupabaseError(resp, fallbackMsg) {
		try {
			const errJson = await resp.json();
			if (errJson && (errJson.message || errJson.hint || errJson.details)) {
				return errJson.message || errJson.hint || errJson.details;
			}
		} catch (ignoreErr) {
			// 非 JSON 回應時使用預設訊息
		}
		return fallbackMsg + "（HTTP " + resp.status + "）";
	}

	/** 將 Supabase snake_case 資料列轉為圖表共用 camelCase 格式 */
	function mapSupabaseRowToRecord(row) {
		const fullTime = row.record_time ? String(row.record_time).replace("T", " ").slice(0, 19) : null;
		const hhmm = row.time_hhmm || (fullTime ? fullTime.slice(11, 16) : "");
		return {
			time: hhmm,
			fullTime: fullTime,
			sessionOffsetMin: row.session_offset_min !== undefined ? Number(row.session_offset_min) : null,
			isNextDay: Boolean(row.is_next_day),
			txNearMonth: row.tx_near_month !== null && row.tx_near_month !== undefined ? Number(row.tx_near_month) : null,
			volumeDiff: row.volume_diff !== null && row.volume_diff !== undefined ? Number(row.volume_diff) : null,
			tickDiff: row.tick_diff !== null && row.tick_diff !== undefined ? Number(row.tick_diff) : null,
			retailDiff: row.retail_diff !== null && row.retail_diff !== undefined ? Number(row.retail_diff) : null,
			txPreClose: row.tx_pre_close !== null && row.tx_pre_close !== undefined ? Number(row.tx_pre_close) : null
		};
	}

	/** 呼叫雲端 Supabase 唯讀 REST API 取得指定場次與商品資料 */
	async function fetchSupabaseRecords(requestedDate, targetSymbol, options) {
		const seq = ++state.requestSeq;
		const opts = options || {};
		const querySymbol = targetSymbol || state.selectedSymbol || DEFAULT_SYMBOL;
		const cfg = window.SUPABASE_CONFIG || {};
		const baseUrl = (cfg.url || "").trim().replace(/\/+$/, "");
		const anonKey = (cfg.anonKey || "").trim();

		if (opts.resetToLive) {
			state.mode = "live";
			state.replayKey = null;
		}

		if (!baseUrl || !anonKey || anonKey.indexOf("請填入") !== -1) {
			els.statusBadge.textContent = "尚未設定金鑰";
			showError("請先於 js/supabase_config.js 填入有效的 Supabase URL 與 Publishable / anon 公開金鑰。");
			return;
		}

		const headers = buildSupabaseHeaders(anonKey);
		const datesUrl = baseUrl + "/rest/v1/rpc/get_available_night_session_dates";
		els.statusBadge.textContent = "更新中...";

		try {
			const datesResp = await fetch(datesUrl, { headers: headers, cache: "no-store" });
			if (seq !== state.requestSeq) {
				return;
			}

			if (!datesResp.ok) {
				const errText = await parseSupabaseError(datesResp, "讀取場次清單失敗");
				if (datesResp.status === 404) {
					throw new Error("雲端尚未建立 night_market_records 或查詢函式，請先於 Supabase SQL Editor 執行 sql/01_init_night_supabase.sql。");
				}
				throw new Error(errText);
			}

			const rawDates = await datesResp.json();
			const availableDates = (Array.isArray(rawDates) ? rawDates : [])
				.map(function (item) {
					return typeof item === "string" ? item : item && item.session_date;
				})
				.filter(function (d) { return Boolean(d); });
			state.availableDates = availableDates;

			let targetDate = requestedDate || state.selectedDate || getDefaultSessionDate();
			if (!opts.explicitDate && availableDates.length > 0 && availableDates.indexOf(targetDate) === -1) {
				targetDate = availableDates[0];
			}

			const selectCols = [
				"session_date", "symbol", "session_offset_min", "record_time",
				"time_hhmm", "is_next_day", "tx_near_month", "volume_diff",
				"tick_diff", "retail_diff", "tx_pre_close"
			].join(",");

			const recordsUrl =
				baseUrl +
				"/rest/v1/night_market_records?select=" + selectCols +
				"&symbol=eq." + encodeURIComponent(querySymbol) +
				"&session_date=eq." + encodeURIComponent(targetDate) +
				"&order=session_offset_min.asc&limit=1000";

			const recordsResp = await fetch(recordsUrl, { headers: headers, cache: "no-store" });
			if (seq !== state.requestSeq) {
				return;
			}
			if (!recordsResp.ok) {
				throw new Error(await parseSupabaseError(recordsResp, "讀取下午盤資料失敗"));
			}

			const rawRows = await recordsResp.json();
			let txPreClose = null;
			const records = (Array.isArray(rawRows) ? rawRows : []).map(function (row) {
				const mapped = mapSupabaseRowToRecord(row);
				if (mapped.txPreClose !== null && mapped.txPreClose !== undefined) {
					txPreClose = mapped.txPreClose;
				}
				return mapped;
			});

			const payload = {
				sessionDate: targetDate,
				nextDate: addOneDayIso(targetDate),
				symbol: querySymbol,
				symbolName: SYMBOL_LABELS[querySymbol] || querySymbol,
				txPreClose: txPreClose,
				count: records.length,
				serverTime: formatNowTimeString(),
				records: records
			};

			showError("");
			state.lastPayload = payload;
			applySymbolSelection(querySymbol, false);
			syncDateControls(availableDates, targetDate);
			syncSliderUi(records, state.replayKey);
			renderCurrentView(false);
			els.statusBadge.textContent = "雲端同步：" + payload.serverTime;
		} catch (err) {
			if (seq !== state.requestSeq) {
				return;
			}
			els.statusBadge.textContent = "同步失敗";
			showError("無法取得 Supabase 下午盤資料：" + err.message);
			const fallbackDate = requestedDate || state.selectedDate || getDefaultSessionDate();
			syncDateControls(state.availableDates, fallbackDate);
			if (!state.lastPayload) {
				state.lastPayload = {
					sessionDate: fallbackDate,
					nextDate: addOneDayIso(fallbackDate),
					symbol: querySymbol,
					symbolName: SYMBOL_LABELS[querySymbol] || querySymbol,
					txPreClose: null,
					count: 0,
					records: []
				};
			}
			renderCurrentView(false);
		} finally {
			if (seq === state.requestSeq) {
				state.countdown = REFRESH_INTERVAL_SEC;
				updateModeAndCountdownUi();
			}
		}
	}

	/** 綁定頁面事件 */
	function bindEvents() {
		if (els.symbolBtns) {
			els.symbolBtns.forEach(function (btn) {
				btn.addEventListener("click", function () {
					const sym = btn.getAttribute("data-symbol");
					if (!sym || sym === state.selectedSymbol) {
						return;
					}
					applySymbolSelection(sym, true);
					fetchSupabaseRecords(state.selectedDate, state.selectedSymbol, {
						resetToLive: true,
						explicitDate: true
					});
				});
			});
		}

		if (els.backToLiveBtn) {
			els.backToLiveBtn.addEventListener("click", function () {
				returnToLiveMode(true);
			});
		}

		els.refreshBtn.addEventListener("click", function () {
			fetchSupabaseRecords(state.selectedDate, state.selectedSymbol, { explicitDate: true });
		});

		els.tradeDateSelect.addEventListener("change", function () {
			state.selectedDate = els.tradeDateSelect.value;
			fetchSupabaseRecords(state.selectedDate, state.selectedSymbol, {
				resetToLive: true,
				explicitDate: true
			});
		});

		els.tradeDateInput.addEventListener("change", function () {
			if (els.tradeDateInput.value) {
				state.selectedDate = els.tradeDateInput.value;
				fetchSupabaseRecords(state.selectedDate, state.selectedSymbol, {
					resetToLive: true,
					explicitDate: true
				});
			}
		});

		els.themeToggleBtn.addEventListener("click", function () {
			const nextTheme = state.theme === "light" ? "dark" : "light";
			applyTheme(nextTheme, true);
		});

		window.addEventListener("storage", function (ev) {
			if (ev.key === THEME_STORAGE_KEY && (ev.newValue === "light" || ev.newValue === "dark")) {
				applyTheme(ev.newValue, false);
			}
		});

		if (els.timeSlider) {
			els.timeSlider.addEventListener("input", function () {
				handleSliderSelection(false);
			});
			els.timeSlider.addEventListener("change", function () {
				handleSliderSelection(true);
			});
			els.timeSlider.addEventListener("pointerdown", function () {
				state.isDraggingSlider = true;
				if (state.mode === "history") {
					updateModeAndCountdownUi();
				}
			});
		}

		if (els.replayBar) {
			els.replayBar.addEventListener("mouseenter", function () {
				state.isPointerOnSlider = true;
				if (state.mode === "history") {
					updateModeAndCountdownUi();
				}
			});
			els.replayBar.addEventListener("mouseleave", function () {
				state.isPointerOnSlider = false;
				if (state.mode === "history" && !state.isDraggingSlider) {
					state.countdown = REFRESH_INTERVAL_SEC;
					updateModeAndCountdownUi();
				}
			});
		}

		window.addEventListener("pointerup", function () {
			if (!state.isDraggingSlider) {
				return;
			}
			state.isDraggingSlider = false;
			if (state.mode === "history" && !state.isPointerOnSlider) {
				state.countdown = REFRESH_INTERVAL_SEC;
				updateModeAndCountdownUi();
			}
		});

		window.addEventListener("resize", function () {
			Object.keys(state.charts).forEach(function (k) {
				state.charts[k].resize();
			});
		});

		startCountdownTicker();
	}

	/** 應用程式啟動入口 */
	function bootstrap() {
		initElements();

		if (typeof echarts === "undefined") {
			showError("ECharts 本機腳本 (js/echarts.min.js) 載入失敗，請確認檔案路徑後重新整理頁面。");
			els.statusBadge.textContent = "資源載入失敗";
			return;
		}

		applyTheme(loadSavedTheme(), false);
		applySymbolSelection(loadSavedSymbol(), false);

		CHART_DEFS.forEach(function (def) {
			const container = document.getElementById(def.domId);
			if (container) {
				state.charts[def.domId] = echarts.init(container);
			}
		});

		bindEvents();
		state.selectedDate = getDefaultSessionDate();
		fetchSupabaseRecords(state.selectedDate, state.selectedSymbol);
	}

	document.addEventListener("DOMContentLoaded", bootstrap);
})();
