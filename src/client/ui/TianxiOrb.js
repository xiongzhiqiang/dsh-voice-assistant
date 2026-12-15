/**
 * 天禧风格动态悬浮球（Canvas 2D 流体光晕球）。
 *
 * ## 设计原则
 *   1. **统一视觉语言（不用颜色区分状态）**：所有状态共用同一套「深邃钴蓝流体核心 +
 *      半透明电光蓝交织丝带壳层 + 顶部暖琥珀光晕」的天禧悬浮球配色；
 *   2. **纯动态表达状态**：通过球体流体波纹频率、有机起伏幅度、壳层旋转速度、
 *      外扩声波涟漪与轨道光点等运动形态平滑插值来区分 6 个状态：
 *      - `off`      ：静止微暗，零动画开销（不启动 rAF）；
 *      - `standby`  ：缓慢呼吸 + 轻柔流体漂移；
 *      - `active`   ：灵动高频边缘波纹 + 向外扩散的收音涟漪环；
 *      - `thinking` ：紧凑高速反向旋转壳层 + 双轨道流光粒子；
 *      - `speaking` ：类语调节奏的饱满声浪起伏 + 弹性呼吸律动；
 *      - `sleeping` ：极慢微幅舒缓漂移，静谧休眠态。
 *   3. **低开销与可访问性**：监听 `visibilitychange` 与 `prefers-reduced-motion`，
 *      页面不可见或开启减少动效时自动停止循环，仅保留静止帧。
 */
import * as React from "react";

import { STATES } from "../core/constants.js";
import { h } from "./dom.js";

/** 画布逻辑尺寸（px）：比 68px 按钮略大，避免流体外溢与涟漪被裁切。 */
const CANVAS_SIZE = 96;

/**
 * 各状态的纯运动学参数表（绝不含任何色相/颜色切换）。
 *
 * - `speed`      : 流体相位推进速率
 * - `amp`        : 壳层有机波动幅度（占半径比例）
 * - `scale`      : 整体缩放系数
 * - `breatheAmp` : 呼吸缩放振幅
 * - `breatheHz`  : 呼吸频率（rad/s）
 * - `ripple`     : 外扩声波涟漪强度（0..1）
 * - `orbit`      : 思考态轨道流光强度（0..1）
 * - `voiceMod`   : 播报态语调包络调制强度（0..1）
 * - `alpha`      : 球体整体通透度
 */
const MOTION_PROFILES = {
	[STATES.OFF]: {
		speed: 0,
		amp: 0.018,
		scale: 0.90,
		breatheAmp: 0,
		breatheHz: 0,
		ripple: 0,
		orbit: 0,
		voiceMod: 0,
		alpha: 0.66,
	},
	[STATES.STANDBY]: {
		speed: 0.58,
		amp: 0.056,
		scale: 0.98,
		breatheAmp: 0.022,
		breatheHz: 1.5,
		ripple: 0,
		orbit: 0,
		voiceMod: 0,
		alpha: 0.96,
	},
	[STATES.ACTIVE]: {
		speed: 1.48,
		amp: 0.088,
		scale: 1.04,
		breatheAmp: 0.032,
		breatheHz: 3.1,
		ripple: 1.0,
		orbit: 0,
		voiceMod: 0.22,
		alpha: 1.0,
	},
	[STATES.THINKING]: {
		speed: 2.35,
		amp: 0.072,
		scale: 1.0,
		breatheAmp: 0.024,
		breatheHz: 3.8,
		ripple: 0,
		orbit: 1.0,
		voiceMod: 0,
		alpha: 1.0,
	},
	[STATES.SPEAKING]: {
		speed: 1.95,
		amp: 0.105,
		scale: 1.05,
		breatheAmp: 0.048,
		breatheHz: 5.2,
		ripple: 0.65,
		orbit: 0,
		voiceMod: 1.0,
		alpha: 1.0,
	},
	[STATES.SLEEPING]: {
		speed: 0.18,
		amp: 0.032,
		scale: 0.93,
		breatheAmp: 0.014,
		breatheHz: 0.9,
		ripple: 0,
		orbit: 0,
		voiceMod: 0,
		alpha: 0.82,
	},
};

/** 三层交织流体丝带壳层定义（统一钴蓝-电蓝-暖琥珀天禧色调）。 */
const SHELLS = [
	{
		radiusRatio: 1.03,
		lobesA: 3,
		lobesB: 4,
		dir: 1,
		phaseOffset: 0.0,
		tilt: -0.22,
		fillAlpha: 0.22,
		strokeWidth: 1.35,
		strokeAlpha: 0.82,
	},
	{
		radiusRatio: 0.98,
		lobesA: 4,
		lobesB: 2,
		dir: -1.15,
		phaseOffset: 2.1,
		tilt: 0.34,
		fillAlpha: 0.18,
		strokeWidth: 1.2,
		strokeAlpha: 0.72,
	},
	{
		radiusRatio: 0.93,
		lobesA: 3,
		lobesB: 5,
		dir: 0.82,
		phaseOffset: 4.2,
		tilt: 0.08,
		fillAlpha: 0.15,
		strokeWidth: 1.05,
		strokeAlpha: 0.62,
	},
];

function lerp(a, b, t) {
	return a + (b - a) * t;
}

/**
 * 绘制单个闭合有机流体曲线路径（极坐标多谐波平滑轮廓）。
 */
function traceOrganicShell(ctx, cx, cy, baseR, amp, phase, shell, voiceBoost) {
	const steps = 72;
	const a1 = amp * (0.68 + voiceBoost * 0.42);
	const a2 = amp * (0.44 + voiceBoost * 0.28);
	const a3 = amp * 0.22;
	const p1 = phase * shell.dir + shell.phaseOffset;
	const p2 = -phase * shell.dir * 1.37 + shell.phaseOffset * 1.7;
	const p3 = phase * 0.65 - shell.phaseOffset;

	ctx.beginPath();
	for (let i = 0; i <= steps; i += 1) {
		const theta = (i / steps) * Math.PI * 2;
		const wave =
			a1 * Math.sin(shell.lobesA * theta + p1) +
			a2 * Math.cos(shell.lobesB * theta + p2) +
			a3 * Math.sin(2 * theta + p3);
		const r = baseR * (1 + wave);
		const x = cx + Math.cos(theta + shell.tilt) * r;
		const y = cy + Math.sin(theta + shell.tilt) * r;
		if (i === 0) ctx.moveTo(x, y);
		else ctx.lineTo(x, y);
	}
	ctx.closePath();
}

/**
 * 渲染一帧天禧风格动态流体球。
 */
function drawTianxiFrame(ctx, size, timeSec, phase, cur) {
	const cx = size / 2;
	const cy = size / 2;
	ctx.clearRect(0, 0, size, size);

	// 语调/声浪包络（多频率叠加产生自然对话起伏，不死板）
	const speechEnv =
		cur.voiceMod > 0.01
			? cur.voiceMod *
				(0.5 +
					0.32 * Math.sin(timeSec * 7.2) +
					0.18 * Math.sin(timeSec * 12.6 + 1.1) +
					0.14 * Math.cos(timeSec * 4.3))
			: 0;

	const breathe =
		cur.breatheAmp > 0 ? Math.sin(timeSec * cur.breatheHz) * cur.breatheAmp : 0;
	const dynamicScale = cur.scale + breathe + speechEnv * 0.045;
	const baseR = 27.5 * dynamicScale;

	ctx.save();
	ctx.globalAlpha = Math.max(0.4, Math.min(1, cur.alpha));

	// 1. 柔和外围环境蓝光（统一钴蓝外辉光，深浅背景都立体）
	const ambientGrad = ctx.createRadialGradient(cx, cy, baseR * 0.55, cx, cy, baseR * 1.52);
	ambientGrad.addColorStop(0, "rgba(22, 82, 255, 0.34)");
	ambientGrad.addColorStop(0.62, "rgba(28, 100, 255, 0.14)");
	ambientGrad.addColorStop(1, "rgba(28, 100, 255, 0)");
	ctx.fillStyle = ambientGrad;
	ctx.beginPath();
	ctx.arc(cx, cy, baseR * 1.52, 0, Math.PI * 2);
	ctx.fill();

	// 2. 收音/播报外扩涟漪环（仅靠动效表达活跃状态，保持同一电光蓝色）
	if (cur.ripple > 0.02) {
		for (let i = 0; i < 2; i += 1) {
			const progress = ((timeSec * 0.72 + i * 0.5) % 1);
			const rippleR = baseR * (1.02 + progress * 0.52);
			const fade = (1 - progress) * (1 - progress) * cur.ripple * 0.48;
			ctx.save();
			ctx.strokeStyle = `rgba(92, 166, 255, ${fade.toFixed(3)})`;
			ctx.lineWidth = 1.4 - progress * 0.6;
			ctx.beginPath();
			ctx.arc(cx, cy, rippleR, 0, Math.PI * 2);
			ctx.stroke();
			ctx.restore();
		}
	}

	// 3. 深邃钴蓝流体核心球体（天禧核心质感：中心暗幽蓝 → 边缘电光蓝）
	const coreGrad = ctx.createRadialGradient(
		cx - baseR * 0.18,
		cy + baseR * 0.16,
		baseR * 0.08,
		cx,
		cy,
		baseR * 1.06,
	);
	coreGrad.addColorStop(0, "#05124a");
	coreGrad.addColorStop(0.54, "#0b2cb3");
	coreGrad.addColorStop(0.84, "#1a5bff");
	coreGrad.addColorStop(1, "rgba(44, 128, 255, 0.92)");
	ctx.fillStyle = coreGrad;
	ctx.beginPath();
	ctx.arc(cx, cy, baseR * 0.97, 0, Math.PI * 2);
	ctx.fill();

	// 4. 球体内流动的深浅光斑（随相位缓移，营造 3D 液体深度感）
	ctx.save();
	ctx.beginPath();
	ctx.arc(cx, cy, baseR * 0.96, 0, Math.PI * 2);
	ctx.clip();

	const swirlX = cx + Math.cos(phase * 0.7) * baseR * 0.34;
	const swirlY = cy + Math.sin(phase * 0.85) * baseR * 0.28;
	const innerGlow = ctx.createRadialGradient(swirlX, swirlY, 1, swirlX, swirlY, baseR * 0.85);
	innerGlow.addColorStop(0, "rgba(78, 160, 255, 0.52)");
	innerGlow.addColorStop(0.55, "rgba(22, 84, 255, 0.22)");
	innerGlow.addColorStop(1, "rgba(5, 16, 68, 0)");
	ctx.fillStyle = innerGlow;
	ctx.fillRect(cx - baseR, cy - baseR, baseR * 2, baseR * 2);

	// 顶部暖琥珀光晕（本地天禧悬浮球最具辨识度的暖橘-金顶光，所有状态恒定不变）
	const crownDriftX = Math.sin(phase * 0.55) * baseR * 0.12;
	const crownX = cx + crownDriftX;
	const crownY = cy - baseR * 0.74;
	const crownGrad = ctx.createRadialGradient(crownX, crownY, 1, crownX, crownY, baseR * 0.78);
	crownGrad.addColorStop(0, "rgba(255, 198, 138, 0.88)");
	crownGrad.addColorStop(0.38, "rgba(255, 132, 66, 0.54)");
	crownGrad.addColorStop(0.75, "rgba(186, 86, 98, 0.16)");
	crownGrad.addColorStop(1, "rgba(20, 62, 210, 0)");
	ctx.fillStyle = crownGrad;
	ctx.fillRect(cx - baseR, cy - baseR, baseR * 2, baseR * 2);
	ctx.restore();

	// 5. 三层交织半透明流体丝带壳层（天禧标志性重叠光膜效果）
	const strokeGrad = ctx.createLinearGradient(cx, cy - baseR * 1.12, cx, cy + baseR * 1.12);
	strokeGrad.addColorStop(0, "rgba(255, 212, 166, 0.92)");
	strokeGrad.addColorStop(0.24, "rgba(164, 212, 255, 0.88)");
	strokeGrad.addColorStop(0.68, "rgba(74, 152, 255, 0.84)");
	strokeGrad.addColorStop(1, "rgba(128, 198, 255, 0.92)");

	ctx.save();
	ctx.globalCompositeOperation = "screen";
	for (let i = 0; i < SHELLS.length; i += 1) {
		const shell = SHELLS[i];
		const r = baseR * shell.radiusRatio;
		traceOrganicShell(ctx, cx, cy, r, cur.amp, phase, shell, speechEnv);

		const fillGrad = ctx.createRadialGradient(
			cx + crownDriftX * 0.5,
			cy - r * 0.55,
			r * 0.1,
			cx,
			cy,
			r * 1.15,
		);
		fillGrad.addColorStop(0, `rgba(255, 168, 108, ${(shell.fillAlpha * 0.55).toFixed(3)})`);
		fillGrad.addColorStop(0.45, `rgba(42, 122, 255, ${shell.fillAlpha.toFixed(3)})`);
		fillGrad.addColorStop(1, `rgba(26, 86, 255, ${(shell.fillAlpha * 0.35).toFixed(3)})`);
		ctx.fillStyle = fillGrad;
		ctx.fill();

		ctx.strokeStyle = strokeGrad;
		ctx.lineWidth = shell.strokeWidth;
		ctx.globalAlpha = Math.max(0.3, cur.alpha * shell.strokeAlpha);
		ctx.stroke();
	}
	ctx.restore();

	// 6. 球体顶部轻盈玻璃高光弧
	ctx.save();
	const specGrad = ctx.createRadialGradient(
		cx + crownDriftX * 0.6,
		cy - baseR * 0.78,
		0.5,
		cx + crownDriftX * 0.6,
		cy - baseR * 0.78,
		baseR * 0.46,
	);
	specGrad.addColorStop(0, "rgba(255, 240, 224, 0.72)");
	specGrad.addColorStop(0.5, "rgba(255, 180, 126, 0.24)");
	specGrad.addColorStop(1, "rgba(255, 180, 126, 0)");
	ctx.fillStyle = specGrad;
	ctx.beginPath();
	ctx.arc(cx + crownDriftX * 0.6, cy - baseR * 0.78, baseR * 0.46, 0, Math.PI * 2);
	ctx.fill();
	ctx.restore();

	// 7. 思考态双轨道流光粒子（纯动态表达思考，沿同一星蓝-暖白光轨旋转）
	if (cur.orbit > 0.02) {
		ctx.save();
		ctx.globalCompositeOperation = "screen";
		for (let k = 0; k < 2; k += 1) {
			const dir = k === 0 ? 1 : -1;
			const angle = timeSec * 3.1 * dir + k * Math.PI;
			const orbitR = baseR * (1.17 + k * 0.08);
			const arcSpan = 0.85;

			// 拖尾光弧
			ctx.strokeStyle = `rgba(170, 218, 255, ${(0.58 * cur.orbit).toFixed(3)})`;
			ctx.lineWidth = 1.6;
			ctx.lineCap = "round";
			ctx.beginPath();
			ctx.arc(cx, cy, orbitR, angle - arcSpan * dir, angle, dir < 0);
			ctx.stroke();

			// 领航光点
			const px = cx + Math.cos(angle) * orbitR;
			const py = cy + Math.sin(angle) * orbitR;
			const dotGrad = ctx.createRadialGradient(px, py, 0.4, px, py, 4.4);
			dotGrad.addColorStop(0, `rgba(255, 246, 234, ${(0.95 * cur.orbit).toFixed(3)})`);
			dotGrad.addColorStop(0.5, `rgba(130, 198, 255, ${(0.55 * cur.orbit).toFixed(3)})`);
			dotGrad.addColorStop(1, "rgba(130, 198, 255, 0)");
			ctx.fillStyle = dotGrad;
			ctx.beginPath();
			ctx.arc(px, py, 4.4, 0, Math.PI * 2);
			ctx.fill();
		}
		ctx.restore();
	}

	ctx.restore();
}

/**
 * 动态天禧悬浮球组件。
 *
 * @param props - `{ status }`，当前语音控制器状态。
 */
export function TianxiOrb({ status }) {
	const canvasRef = React.useRef(null);
	const targetRef = React.useRef(MOTION_PROFILES[status] ?? MOTION_PROFILES[STATES.STANDBY]);

	// 更新目标运动参数（由 rAF 内部平滑插值，避免状态切换时重开动画循环产生跳帧）
	targetRef.current = MOTION_PROFILES[status] ?? MOTION_PROFILES[STATES.STANDBY];

	React.useEffect(() => {
		const canvas = canvasRef.current;
		if (canvas === null || typeof window === "undefined") return undefined;
		const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
		if (ctx === null) return undefined;

		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		canvas.width = Math.round(CANVAS_SIZE * dpr);
		canvas.height = Math.round(CANVAS_SIZE * dpr);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

		const reducedMotion =
			typeof window.matchMedia === "function" &&
			window.matchMedia("(prefers-reduced-motion: reduce)").matches;

		const current = { ...targetRef.current };
		let phase = 0.6;
		let rafId = 0;
		let lastTs = 0;
		let stopped = false;

		const renderOnce = (ts) => {
			const nowSec = ts * 0.001;
			drawTianxiFrame(ctx, CANVAS_SIZE, nowSec, phase, current);
		};

		if (reducedMotion) {
			renderOnce(0);
			return undefined;
		}

		const tick = (ts) => {
			if (stopped) return;
			const dt = lastTs === 0 ? 0.016 : Math.min(0.05, Math.max(0.001, (ts - lastTs) * 0.001));
			lastTs = ts;

			const target = targetRef.current;
			const blend = 1 - Math.exp(-dt * 6.5);
			current.speed = lerp(current.speed, target.speed, blend);
			current.amp = lerp(current.amp, target.amp, blend);
			current.scale = lerp(current.scale, target.scale, blend);
			current.breatheAmp = lerp(current.breatheAmp, target.breatheAmp, blend);
			current.breatheHz = lerp(current.breatheHz, target.breatheHz, blend);
			current.ripple = lerp(current.ripple, target.ripple, blend);
			current.orbit = lerp(current.orbit, target.orbit, blend);
			current.voiceMod = lerp(current.voiceMod, target.voiceMod, blend);
			current.alpha = lerp(current.alpha, target.alpha, blend);

			phase += dt * current.speed;
			renderOnce(ts);

			// `off` 状态收敛后自动停帧省电；切回其它状态时由下方 status effect 或页面可见性重唤醒
			const settledOff =
				target.speed === 0 &&
				current.speed < 0.01 &&
				current.ripple < 0.01 &&
				current.orbit < 0.01 &&
				Math.abs(current.alpha - target.alpha) < 0.01;
			if (!settledOff && (typeof document === "undefined" || !document.hidden)) {
				rafId = window.requestAnimationFrame(tick);
			} else {
				rafId = 0;
			}
		};

		const kick = () => {
			if (stopped || rafId !== 0) return;
			if (typeof document !== "undefined" && document.hidden) return;
			lastTs = 0;
			rafId = window.requestAnimationFrame(tick);
		};

		const onVisibility = () => {
			if (typeof document === "undefined") return;
			if (document.hidden) {
				if (rafId !== 0) {
					window.cancelAnimationFrame(rafId);
					rafId = 0;
				}
			} else {
				kick();
			}
		};

		canvas.__xfvKick = kick;
		if (typeof document !== "undefined") {
			document.addEventListener("visibilitychange", onVisibility);
		}
		kick();

		return () => {
			stopped = true;
			delete canvas.__xfvKick;
			if (rafId !== 0) window.cancelAnimationFrame(rafId);
			if (typeof document !== "undefined") {
				document.removeEventListener("visibilitychange", onVisibility);
			}
		};
	}, []);

	// 状态从 `off`（已停帧）切回活跃态时，唤醒 rAF 循环
	React.useEffect(() => {
		const canvas = canvasRef.current;
		if (canvas && typeof canvas.__xfvKick === "function") {
			canvas.__xfvKick();
		}
	}, [status]);

	return h("canvas", {
		ref: canvasRef,
		className: "xfv-tianxi-canvas",
		width: CANVAS_SIZE,
		height: CANVAS_SIZE,
		"aria-hidden": "true",
	});
}
